'use strict';

// Classic ZIP with stored entries. Blob parts avoid copying all file data into one buffer.
const zipNameEncoder = new TextEncoder();
const zipCrcTable = Uint32Array.from({ length: 256 }, (_, byte) => {
  for (let bit = 0; bit < 8; bit++) {
    byte = (byte >>> 1) ^ ((byte & 1) ? 0xedb88320 : 0);
  }
  return byte;
});

async function zipCrc32(blob, checkCancelled) {
  let crc = 0xffffffff;
  const reader = blob.stream().getReader();
  try {
    while (true) {
      checkCancelled();
      const { done, value } = await reader.read();
      if (done) return (crc ^ 0xffffffff) >>> 0;
      for (let i = 0; i < value.length; i++) {
        crc = (crc >>> 8) ^ zipCrcTable[(crc ^ value[i]) & 0xff];
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function zipRecord(size, signature, writeFields) {
  const view = new DataView(new ArrayBuffer(size));
  const u16 = (offset, value) => view.setUint16(offset, value, true);
  const u32 = (offset, value) => view.setUint32(offset, value, true);
  u32(0, signature);
  writeFields(u16, u32);
  return view.buffer;
}

async function makeZip(entries, checkCancelled) {
  const limitError = 'The ZIP exceeds the limit of 65,534 entries or 4 GiB.';
  if (entries.length >= 0xffff) throw Error(limitError);

  const localParts = [], centralParts = [];
  const paths = new Set();
  let offset = 0, centralSize = 0;
  for (const { path, file, lastModified } of entries) {
    checkCancelled();
    if (/[:\\\0]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
      throw Error('An archive entry has an invalid path.');
    }
    if (paths.has(path)) throw Error('Multiple entries have the same path: ' + path);
    paths.add(path);

    const name = zipNameEncoder.encode(file ? path : path + '/');
    if (name.length > 0xffff) throw Error('An archive path is too long.');

    const size = file?.size ?? 0;
    const nextOffset = offset + 30 + name.length + size;
    centralSize += 46 + name.length;
    if (nextOffset + centralSize + 22 >= 0xffffffff) throw Error(limitError);

    const crc = file ? await zipCrc32(file, checkCancelled) : 0;
    const date = new Date(lastModified ?? file?.lastModified ?? 0);
    const year = date.getFullYear();
    const dosDate = year >= 1980 && year <= 2107
      ? ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
      : 0x21; // January 1, 1980
    const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
    const writeEntry = (u16, u32, start) => {
      u16(start, 20); // Version needed
      u16(start + 2, 0x0800); // UTF-8 names
      u16(start + 6, dosTime);
      u16(start + 8, dosDate);
      u32(start + 10, crc);
      u32(start + 14, size);
      u32(start + 18, size);
      u16(start + 22, name.length);
    };

    localParts.push(zipRecord(30, 0x04034b50, (u16, u32) => writeEntry(u16, u32, 4)), name);
    if (file) localParts.push(file);
    centralParts.push(zipRecord(46, 0x02014b50, (u16, u32) => {
      u16(4, 20); // Version made by, MS-DOS attributes
      writeEntry(u16, u32, 6);
      u32(38, file ? 0 : 0x10);
      u32(42, offset);
    }), name);
    offset = nextOffset;
  }

  const end = zipRecord(22, 0x06054b50, (u16, u32) => {
    u16(8, entries.length);
    u16(10, entries.length);
    u32(12, centralSize);
    u32(16, offset);
  });
  return new Blob([...localParts, ...centralParts, end], { type: 'application/zip' });
}
