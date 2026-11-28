'use strict';

const filesInput = document.querySelector('#files');
const folderInput = document.querySelector('#folder');
const folderButton = document.querySelector('#choose-folder');
const convertButton = document.querySelector('#convert');
const clearButton = document.querySelector('#clear');
const cancelButton = document.querySelector('#cancel');
const results = document.querySelector('#results');
const selection = document.querySelector('#selection');
const status = document.querySelector('#status');
const dropzone = document.querySelector('#dropzone');
const supported = typeof Worker !== 'undefined' && typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
const canChooseFolder = typeof window.showDirectoryPicker === 'function' || 'webkitdirectory' in folderInput;
const human = bytes => (bytes / 1024).toLocaleString('en', { maximumFractionDigits: 1 }) + ' KiB';
const isStructure = entry => entry.file && /\.mcstructure$/i.test(entry.file.name);
let batch = null, urls = [], busy = false, scanning = false, cancelled = false, job = null;

function updateControls() {
  const locked = !supported || busy || scanning;
  filesInput.disabled = locked;
  folderButton.disabled = locked || !canChooseFolder;
  convertButton.disabled = locked || !batch?.queue.length;
  clearButton.disabled = locked || !batch;
  cancelButton.hidden = !busy;
}

function releaseDownloads() {
  urls.forEach(url => URL.revokeObjectURL(url));
  urls = [];
  results.replaceChildren();
}

function choose(entries, archiveName = null) {
  releaseDownloads();
  selection.replaceChildren();
  if (!entries.length && !archiveName) {
    batch = null;
    status.textContent = 'Select files or a folder to get started.';
    updateControls();
    return;
  }

  const structures = entries.filter(isStructure);
  batch = { entries, queue: archiveName ? structures : entries, archiveName };
  const listed = archiveName ? structures : entries;
  const items = document.createDocumentFragment();
  for (const { path, file } of listed) {
    const item = document.createElement('li');
    item.textContent = path + ' · ' + human(file.size);
    items.append(item);
  }
  selection.append(items);
  if (archiveName && !structures.length) {
    status.textContent = 'No .mcstructure files found.';
  } else if (archiveName) {
    const otherFiles = entries.filter(entry => entry.file).length - structures.length;
    status.textContent = structures.length + ' structure(s) found. The ZIP will also include ' + otherFiles + ' other file(s).';
  } else {
    status.textContent = entries.length + ' file(s) selected.';
  }
  updateControls();
}

const asEntries = files => Array.from(files, file => ({ file, path: file.webkitRelativePath || file.name }));

function archiveNameFor(entries) {
  const roots = new Set(entries.map(entry => entry.path.split('/')[0]));
  return (roots.size === 1 ? roots.values().next().value : 'structures') + '-v2.zip';
}

async function scanFolder(readEntries) {
  scanning = true;
  choose([]);
  status.textContent = 'Reading folder contents…';
  try {
    const entries = await readEntries();
    choose(entries, archiveNameFor(entries));
  } catch (error) {
    status.textContent = 'Could not read the folder contents. ' + error.message;
  } finally {
    scanning = false;
    updateControls();
  }
}

async function walkHandle(handle, path, entries) {
  if (handle.kind === 'file') {
    entries.push({ path, file: await handle.getFile() });
    return;
  }
  entries.push({ path });
  for await (const child of handle.values()) {
    await walkHandle(child, path + '/' + child.name, entries);
  }
}

async function walkDropEntry(entry, path, entries) {
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
    entries.push({ path, file });
    return;
  }
  entries.push({ path });
  const reader = entry.createReader();
  while (true) {
    const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!children.length) break;
    for (const child of children) await walkDropEntry(child, path + '/' + child.name, entries);
  }
}

filesInput.onchange = () => {
  choose(asEntries(filesInput.files));
  filesInput.value = '';
};

folderInput.onchange = () => {
  const entries = asEntries(folderInput.files);
  if (entries.length) choose(entries, archiveNameFor(entries));
  folderInput.value = '';
};

folderButton.onclick = async () => {
  if (typeof window.showDirectoryPicker !== 'function') {
    folderInput.click();
    return;
  }
  let handle;
  try {
    handle = await window.showDirectoryPicker({ mode: 'read' });
  } catch (error) {
    if (error.name === 'SecurityError' && 'webkitdirectory' in folderInput) folderInput.click();
    else if (error.name !== 'AbortError') status.textContent = 'Could not open the folder picker. ' + error.message;
    return;
  }
  await scanFolder(async () => {
    const entries = [];
    await walkHandle(handle, handle.name, entries);
    return entries;
  });
};

dropzone.addEventListener('dragover', event => {
  event.preventDefault();
  if (supported && !busy && !scanning) dropzone.classList.add('dragging');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragging'));
dropzone.addEventListener('drop', async event => {
  event.preventDefault();
  dropzone.classList.remove('dragging');
  if (!supported || busy || scanning) return;

  // Capture entries while the drop event still grants access to its data.
  const dropped = Array.from(event.dataTransfer.items)
    .filter(item => item.kind === 'file')
    .map(item => item.getAsEntry?.() ?? item.webkitGetAsEntry?.() ?? item.getAsFile())
    .filter(Boolean);
  if (!dropped.some(entry => entry.isDirectory)) {
    const entries = asEntries(event.dataTransfer.files);
    choose(entries, entries.some(({ file }) => file.webkitRelativePath) ? archiveNameFor(entries) : null);
    return;
  }
  await scanFolder(async () => {
    const entries = [];
    for (const entry of dropped) {
      if (entry.isDirectory || entry.isFile) await walkDropEntry(entry, entry.name, entries);
      else entries.push({ path: entry.name, file: entry });
    }
    return entries;
  });
});

clearButton.onclick = () => choose([]);
cancelButton.onclick = () => {
  cancelled = true;
  if (job) {
    job.worker.terminate();
    job.reject(Error('Conversion cancelled.'));
    job = null;
  }
};

function checkCancelled() {
  if (cancelled) throw Error('Conversion cancelled.');
}

function runWorker(buffer, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker('./worker.js');
    job = { worker, reject };
    const finish = (callback, value) => {
      worker.terminate();
      job = null;
      callback(value);
    };
    worker.onmessage = event => {
      if (event.data.stage) onProgress(event.data.stage);
      else if (event.data.error) finish(reject, Error(event.data.error));
      else finish(resolve, event.data);
    };
    worker.onerror = event => {
      event.preventDefault();
      finish(reject, Error('Could not start the converter. Make sure worker.js and converter.js are published alongside index.html.'));
    };
    worker.onmessageerror = () => finish(reject, Error('Could not receive the conversion result.'));
    worker.postMessage(buffer, [buffer]);
  });
}

function downloadLink(blob, name, label) {
  const url = URL.createObjectURL(blob);
  urls.push(url);
  const link = document.createElement('a');
  link.className = 'download';
  link.href = url;
  link.download = name;
  link.textContent = label;
  return link;
}

convertButton.onclick = async () => {
  if (!supported || busy || scanning || !batch?.queue.length) return;
  const { archiveName, entries, queue } = batch;
  const converted = new Map();
  busy = true;
  cancelled = false;
  releaseDownloads();
  updateControls();

  let ok = 0, processed = 0;
  try {
    for (const entry of queue) {
      if (cancelled) break;
      const { file, path } = entry;
      const item = document.createElement('li');
      const title = document.createElement('strong');
      const detail = document.createElement('small');
      title.textContent = path;
      item.append(title, detail);
      results.append(item);
      const progress = stage => { status.textContent = (processed + 1) + ' of ' + queue.length + ' · ' + stage; };
      try {
        progress('Opening file…');
        if (!isStructure(entry)) throw Error('Select a file with the .mcstructure extension.');
        if (file.size > 128 * 1024 * 1024) throw Error('The file exceeds 128 MiB.');
        const buffer = await file.arrayBuffer();
        checkCancelled();
        const { output, info } = await runWorker(buffer, progress);
        checkCancelled();

        const blob = new Blob([output], { type: 'application/octet-stream' });
        const reduction = Number((100 * (1 - info.after / info.before)).toFixed(1));
        detail.textContent = info.dimensions.join(' × ') + ' blocks · ' + human(info.before) + ' → ' + human(info.after)
          + ' · ' + (reduction < 0 ? 'Increase' : 'Reduction') + ': ' + Math.abs(reduction) + ' % · Integrity verified';
        if (archiveName) converted.set(entry, { path, file: blob, lastModified: file.lastModified });
        else item.append(downloadLink(blob, file.name, 'Download'));
        ok++;
      } catch (error) {
        detail.className = 'error';
        detail.textContent = error.message;
      }
      processed++;
    }

    if (cancelled) {
      status.textContent = 'Cancelled. ' + ok + ' of ' + queue.length + ' files converted.';
    } else if (archiveName && ok === queue.length) {
      status.textContent = 'Creating ZIP…';
      const zip = await makeZip(entries.map(entry => converted.get(entry) ?? entry), checkCancelled);
      checkCancelled();
      const item = document.createElement('li');
      item.append(downloadLink(zip, archiveName, 'Download ZIP'));
      results.prepend(item);
      status.textContent = 'Finished. ' + ok + ' structure(s) converted. Your ZIP is ready.';
    } else if (archiveName) {
      status.textContent = ok + ' of ' + queue.length + ' structures converted. Fix the errors below to create the ZIP.';
    } else {
      status.textContent = 'Finished. ' + ok + ' of ' + processed + ' files converted.';
    }
  } catch (error) {
    status.textContent = cancelled ? 'Cancelled.' : 'Could not create the ZIP. ' + error.message;
  } finally {
    busy = false;
    updateControls();
  }
};

if (!supported) status.textContent = 'Your browser does not support this tool. Update Chrome, Edge, Firefox, or Safari.';
updateControls();
window.addEventListener('beforeunload', event => {
  if (busy) {
    event.preventDefault();
    event.returnValue = '';
  }
});
