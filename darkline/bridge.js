// Takes the place of Darkline's pwa.js, which opens the files of an installed app. This one opens a file of
// the checker and saves it there as a new version. Darkline itself isn't changed: it asks this bridge for
// files, and saves through the browser's "save file" function, which is answered here for this file.
const id = new URLSearchParams(location.search).get('file');
const session = crypto.randomUUID(); // all saves from this page together make one version
const version = document.querySelector('meta[name="build-version"]')?.content ?? '';
const launched = [];
let listener = null, dirty = false, saving = 0, file = null, base = null;

const tell = (type, data = {}) => { if (parent !== window) parent.postMessage({ darkline: type, ...data }, location.origin); };

async function request(path, options) {
  const response = await fetch(path, options);
  if (response.ok) return response;
  let message = `The server answered ${response.status}.`;
  try { message = (await response.json()).error ?? message; } catch { /* no JSON */ }
  throw new Error(message);
}

async function open() {
  try {
    file = await (await request(`/api/files/${encodeURIComponent(id)}`)).json();
    base = file.scanId;
    const pdf = await (await request(`/api/scans/${base}/pdf`)).arrayBuffer();
    launched.push([file.name, new Uint8Array(pdf)]);
    listener?.();
  } catch (error) {
    tell('failed', { message: `This file couldn’t be opened. ${error.message}` });
  }
}

// One at a time, so an older save never lands after a newer one.
let last = Promise.resolve();
function save(pdf) {
  const run = async () => {
    saving++;
    tell('saving');
    try {
      const scan = await (await request(`/api/files/${id}/pdf?base=${base}&session=${session}`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: pdf })).json();
      base = scan.id;
      tell('saved', { scan });
    } catch (error) {
      tell('failed', { message: `Saving failed. ${error.message}` });
      throw error; // Darkline then keeps the changes as unsaved
    } finally {
      saving--;
    }
  };
  last = last.then(run, run);
  return last;
}

// What the "save file" function gives: something to write to.
function handle(name, done) {
  return {
    kind: 'file',
    name,
    async createWritable() {
      const parts = [];
      return { write: async (data) => { parts.push(data.slice?.() ?? data); }, close: () => done(new Blob(parts, { type: 'application/pdf' })), abort: async () => {} };
    },
  };
}

function download(name, blob) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

const browserPicker = globalThis.showSaveFilePicker?.bind(globalThis);
globalThis.showSaveFilePicker = async (options = {}) => {
  const name = options.suggestedName ?? 'download';
  // The file under its own name goes back to the checker; exports and copies go to the computer.
  if (file && name.toLowerCase() === file.name.toLowerCase()) return handle(file.name, save);
  return browserPicker ? browserPicker(options) : handle(name, async (blob) => download(name, blob));
};

addEventListener('beforeunload', (event) => { if (dirty || saving) event.preventDefault(); });

globalThis.__readerPwa = {
  state: () => ({ phase: 'idle', version, next: null, error: null }), // updates come with the checker
  listen(fn) { listener = fn; if (launched.length) fn(); },
  start() {},
  check() {},
  apply: () => false,
  setDirty(value) {
    if (dirty === Boolean(value)) return;
    dirty = Boolean(value);
    tell('dirty', { dirty });
  },
  takeLaunched: () => launched.splice(0),
};
if (id) open();
