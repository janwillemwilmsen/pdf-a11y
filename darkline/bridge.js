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

// Showing a place on a page. Darkline draws on a canvas, but for screen readers it also keeps the visible pages
// as elements, each with its position. Those tell how far to scroll, and the scrolling goes as with a mouse wheel.
const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const numberIn = (text) => Number(/\d+/.exec(text ?? '')?.[0]);
const pagesOnScreen = () => [...document.querySelectorAll('[role="document"] section')]
  .map((node) => ({ page: numberIn(node.getAttribute('aria-label')), rect: node.getBoundingClientRect() })).filter(({ page }) => page);
const pageOnScreen = (page) => pagesOnScreen().find((shown) => shown.page === page);
const viewport = () => document.querySelector('[role="document"] main')?.getBoundingClientRect();

const position = () => JSON.stringify(pagesOnScreen().map(({ page, rect }) => [page, Math.round(rect.top)]));
async function scroll(distance) {
  const before = position();
  const view = viewport();
  document.querySelector('canvas').dispatchEvent(new WheelEvent('wheel', {
    deltaY: distance, deltaMode: 0, clientX: view.left + view.width / 2, clientY: view.top + view.height / 2, bubbles: true, cancelable: true,
  }));
  // The elements follow a little later, and the scrolling can glide: wait until they moved and are still again.
  let last = before, still = 0;
  for (let i = 0; i < 40 && still < 3; i++) {
    await wait(40);
    const now = position();
    still = now === last && (now !== before || i > 12) ? still + 1 : 0;
    last = now;
  }
}

const mark = Object.assign(document.createElement('div'), { hidden: true });
mark.setAttribute('aria-hidden', 'true');
mark.style.cssText = 'position:fixed;z-index:10;pointer-events:none;box-sizing:border-box;border:3px solid #d6006c;border-radius:4px;box-shadow:0 0 0 1px #fff;';
let showing = 0;

// The frame stays on its place while scrolling and zooming, until another place is chosen or the page is edited.
function follow(turn, page, [x, y, width, height]) {
  if (turn !== showing) return;
  const rect = pageOnScreen(page)?.rect, view = viewport();
  mark.hidden = !rect || !view;
  if (!mark.hidden) {
    const [w, h] = [Math.max(width * rect.width + 8, 28), Math.max(height * rect.height + 8, 28)];
    const [left, top] = [rect.left + (x + width / 2) * rect.width - w / 2, rect.top + (y + height / 2) * rect.height - h / 2];
    Object.assign(mark.style, { left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px`,
      clipPath: `inset(${Math.max(view.top - top, -2)}px ${Math.max(left + w - view.right, -2)}px ${Math.max(top + h - view.bottom, -2)}px ${Math.max(view.left - left, -2)}px)` });
  }
  requestAnimationFrame(() => follow(turn, page, [x, y, width, height]));
}

function hideMark() {
  showing++;
  mark.hidden = true;
}

async function show(page, box) {
  hideMark();
  const turn = showing;
  document.body.append(mark);
  // Pages can differ in size, so getting to a far page can take some tries.
  for (let tries = 0; tries < 25 && !pageOnScreen(page); tries++) {
    const near = pagesOnScreen().sort((a, b) => Math.abs(a.page - page) - Math.abs(b.page - page))[0];
    if (!near) break;
    await scroll((page - near.page) * (near.rect.height + 12));
    if (turn !== showing) return;
  }
  if (!pageOnScreen(page)) return tell('shown', { page, found: false });
  for (let tries = 0, last = null, found; tries < 12 && (found = pageOnScreen(page)); tries++) {
    const { rect } = found, view = viewport();
    const [, y, , height] = box ?? [0, 0, 1, 0];
    const top = rect.top + y * rect.height - view.top, size = height * rect.height;
    // In the middle if it fits, and otherwise with its beginning at the top.
    const off = top - (box ? Math.max((view.height - size) / 2, 40) : 12);
    if (Math.abs(off) < 8 || (last !== null && Math.abs(last - off) < 1)) break; // there, or the document ends here
    last = off;
    await scroll(off);
    if (turn !== showing) return;
  }
  if (box) follow(turn, page, box);
  tell('shown', { page, found: true });
}

addEventListener('message', ({ origin, source, data }) => {
  if (origin !== location.origin || source !== parent || source === window || data?.darkline !== 'show') return;
  show(data.page, data.box);
});

globalThis.__readerPwa = {
  state: () => ({ phase: 'idle', version, next: null, error: null }), // updates come with the checker
  listen(fn) { listener = fn; if (launched.length) fn(); },
  start() {},
  check() {},
  apply: () => false,
  setDirty(value) {
    if (dirty === Boolean(value)) return;
    dirty = Boolean(value);
    if (dirty) hideMark(); // things may have moved
    tell('dirty', { dirty });
  },
  takeLaunched: () => launched.splice(0),
};
if (id) open();
