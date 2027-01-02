// Takes the place of Darkline's pwa.js, which opens the files of an installed app. This one opens a file of
// the checker and saves it there as a new version. Darkline itself isn't changed: it asks this bridge for
// files, and saves through the browser's "save file" function, which is answered here for this file.
const id = new URLSearchParams(location.search).get('file');
// All saves of one visit together make one version. The page around Darkline keeps the visit when it opens the file again.
const session = new URLSearchParams(location.search).get('session') ?? crypto.randomUUID();
// An older version of the file, or nothing for the current one.
const wanted = new URLSearchParams(location.search).get('version');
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
    base = wanted ?? file.scanId;
    const pdf = await (await request(`/api/scans/${base}/pdf`)).arrayBuffer();
    launched.push([file.name, new Uint8Array(pdf)]);
    listener?.();
    await until(() => pagesOnScreen().length, 15_000);
    tell('ready');
    setInterval(reportPage, 300);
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
async function until(find, ms) {
  for (const end = performance.now() + ms; performance.now() < end; await wait(50)) if (find()) return;
}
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

// What is drawn over Darkline's pages: a frame around one place, and names at tags. Each page has a sheet that
// moves along with it while scrolling and zooming, so everything on it can be placed in percentages.
const layer = document.createElement('div');
layer.setAttribute('aria-hidden', 'true'); // everything here is also in the panel next to Darkline
layer.style.cssText = 'position:fixed;z-index:10;overflow:hidden;pointer-events:none;';
layer.addEventListener('wheel', (event) => {
  event.preventDefault();
  document.querySelector('canvas').dispatchEvent(new WheelEvent('wheel', event));
}, { passive: false });
const sheets = new Map(); // 'preview', 'mark' and 'names'
const px = (node, values) => { for (const [key, value] of Object.entries(values)) node.style[key] = `${value}px`; };

function follow() {
  if (!sheets.size) return layer.remove();
  const view = viewport(), pages = pagesOnScreen();
  if (view) px(layer, { left: view.left, top: view.top, width: view.width, height: view.height });
  for (const { page, node } of sheets.values()) {
    const rect = view && pages.find((shown) => shown.page === page)?.rect;
    node.hidden = !rect;
    if (rect) px(node, { left: rect.left - view.left, top: rect.top - view.top, width: rect.width, height: rect.height });
  }
  requestAnimationFrame(follow);
}

function setSheet(name, page, nodes) {
  sheets.get(name)?.node.remove();
  sheets.delete(name);
  if (!nodes.length) return;
  const node = document.createElement('div');
  node.style.position = 'absolute';
  node.append(...nodes);
  if (name === 'preview') layer.prepend(node); // under the frames and names
  else layer.append(node);
  sheets.set(name, { page, node });
  if (!layer.isConnected) {
    document.body.append(layer);
    follow();
  }
}

const percent = (value) => `${value * 100}%`;
function frame([x, y, width, height], style) {
  const node = document.createElement('div');
  node.style.cssText = `position:absolute;box-sizing:border-box;border-radius:4px;${style}`;
  Object.assign(node.style, { left: percent(x + width / 2), top: percent(y + height / 2), width: `calc(${percent(width)} + 8px)`, height: `calc(${percent(height)} + 8px)`, transform: 'translate(-50%, -50%)' });
  return node;
}
const setMark = (page, boxes = []) => setSheet('mark', page, boxes.map((box) => frame(box, 'min-width:28px;min-height:28px;border:3px solid #d6006c;box-shadow:0 0 0 1px #fff;')));

// A picture of the page with new colours, over the page itself.
function setPreview(page, picture) {
  const image = new Image();
  image.src = picture ?? '';
  image.style.cssText = 'display:block;width:100%;height:100%;';
  setSheet('preview', page, picture ? [image] : []);
}

// Only what veraPDF reports is red. Ordinary tags are grey, untagged content is brown, and choices not applied yet are green.
const COLOURS = { tagged: '#4a5568', loose: '#854d00', changed: '#17663a', issue: '#b3261e' };
function setNames(page, names) {
  setSheet('names', page, names.flatMap(({ key, name, box, state, right, shift = 0 }) => {
    const badge = document.createElement('button');
    Object.assign(badge, { type: 'button', tabIndex: -1, textContent: name, title: state === 'issue' ? 'Show this issue' : 'Choose this' });
    const width = 12 + 7 * name.length;
    badge.style.cssText = `position:absolute;box-sizing:border-box;width:${width}px;height:20px;padding:0;overflow:hidden;font:600 11px/18px system-ui,sans-serif;color:#fff;background:${COLOURS[state]};border:1px solid #fff;border-radius:4px;cursor:pointer;pointer-events:auto;`;
    // Tags get their name on the left, and untagged content on the right, so that they don't cover each other.
    Object.assign(badge.style, { top: percent(box[1]), left: right ? `min(calc(100% - ${width}px), calc(${percent(box[0] + box[2])} + 5px))` : `max(0px, calc(${percent(box[0])} - ${width + 5 + shift}px))` });
    badge.addEventListener('click', () => tell('picked', { key }));
    return [frame(box, `border:1px ${state === 'loose' ? 'dashed' : 'solid'} ${COLOURS[state]};`), badge];
  }));
}

// The page that takes up most of the view, told when a person scrolls to another.
function mainPage() {
  const view = viewport();
  if (!view) return null;
  const visible = ({ rect }) => Math.min(rect.bottom, view.bottom) - Math.max(rect.top, view.top);
  return pagesOnScreen().sort((a, b) => visible(b) - visible(a))[0]?.page ?? null;
}
let told = 1, seen = 1, moving = false;
function reportPage() {
  const page = mainPage();
  if (!moving && page && page !== told && page === seen) {
    told = page;
    tell('page', { page });
  }
  seen = page;
}

let turn = 0;
async function show(page, boxes) {
  const edges = (boxes ?? []).map(([x, y, width, height]) => [x, y, x + width, y + height]);
  const [left, top, right, bottom] = [0, 1, 2, 3].map((i) => Math[i < 2 ? 'min' : 'max'](...edges.map((edge) => edge[i])));
  const box = edges.length ? [left, top, right - left, bottom - top] : null; // around all of them
  const mine = ++turn;
  setMark();
  moving = true;
  const found = await goTo(page, box, () => mine !== turn);
  if (mine !== turn) return;
  moving = false;
  told = mainPage();
  if (found && box) setMark(page, boxes);
  tell('shown', { page, found });
}

async function goTo(page, box, stopped) {
  // Pages can differ in size, so getting to a far page can take some tries.
  for (let tries = 0; tries < 25 && !pageOnScreen(page); tries++) {
    const near = pagesOnScreen().sort((a, b) => Math.abs(a.page - page) - Math.abs(b.page - page))[0];
    if (!near) return false;
    await scroll((page - near.page) * (near.rect.height + 12));
    if (stopped()) return false;
  }
  for (let tries = 0, last = null; tries < 12; tries++) {
    const found = pageOnScreen(page), view = viewport();
    if (!found || !view) return false;
    const [, y, , height] = box ?? [0, 0, 1, 0];
    const top = found.rect.top + y * found.rect.height - view.top, size = height * found.rect.height;
    if (box && top > 20 && top + size < view.height - 20) break; // already in view
    // In the middle if it fits, and otherwise with its beginning at the top.
    const off = top - (box ? Math.max((view.height - size) / 2, 40) : 12);
    if (Math.abs(off) < 8 || (last !== null && Math.abs(last - off) < 1)) break; // there, or the document ends here
    last = off;
    await scroll(off);
    if (stopped()) return false;
  }
  return true;
}

// Darkline has no other way to ask it to save.
function pressSave() {
  const target = document.activeElement && document.activeElement !== document.body ? document.activeElement : document.querySelector('canvas');
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  for (const type of ['keydown', 'keyup']) target.dispatchEvent(new KeyboardEvent(type, { key: 's', code: 'KeyS', keyCode: 83, ctrlKey: !mac, metaKey: mac, bubbles: true, cancelable: true }));
}

addEventListener('message', ({ origin, source, data }) => {
  if (origin !== location.origin || source !== parent || source === window) return;
  if (data?.darkline === 'show') show(data.page, data.boxes);
  if (data?.darkline === 'preview') setPreview(data.page, data.picture);
  if (data?.darkline === 'names') setNames(data.page, data.names);
  if (data?.darkline === 'save') pressSave();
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
    if (dirty) { setMark(); setPreview(); setNames(1, []); } // things may have moved
    tell('dirty', { dirty });
  },
  takeLaunched: () => launched.splice(0),
};
if (id) open();
