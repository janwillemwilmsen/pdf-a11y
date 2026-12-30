// The home page: the login, the moving background, and three things to try.
import { contrast, formatRatio } from './contrast.js';
import { api, el } from './shared.js';

const $ = (id) => document.getElementById(id);
const calm = matchMedia('(prefers-reduced-motion: reduce)');

// ---- Login ----

// Only pages of this site; an address from elsewhere could send people to a fake one.
function nextPage() {
  const wanted = new URLSearchParams(location.search).get('next');
  try {
    const url = new URL(wanted ?? '/check', location.origin);
    if (url.origin === location.origin) return url.pathname + url.search;
  } catch { /* not an address */ }
  return '/check';
}

function showLogin({ role, logins }) {
  const next = nextPage();
  const asAdmin = /^\/admin(\/|$)/.test(next) && role !== 'admin' && logins.admin;
  const inside = role && !asAdmin;
  $('login-form').hidden = Boolean(inside);
  $('welcome').hidden = !inside;
  $('login-why').hidden = true;
  if (inside) {
    const open = !logins.user && role !== 'admin';
    $('login-title').textContent = open ? 'Start' : 'You’re signed in';
    $('to-login').textContent = open ? 'Start' : 'Your account';
    $('welcome-text').textContent = role === 'admin' ? 'As admin, you can also delete scans.' : 'Go on where you left off.';
    if (open) $('welcome-text').textContent = 'No login is needed on this server.';
    $('sign-out').hidden = open;
    $('to-admin').hidden = role !== 'admin';
  } else if (asAdmin) {
    $('login-why').textContent = 'The admin page needs the admin login.';
    $('login-why').hidden = false;
  } else if (new URLSearchParams(location.search).has('next')) {
    $('login-why').textContent = 'Sign in to open that page.';
    $('login-why').hidden = false;
  }
  if (!inside && location.hash === '#login') $('user').focus();
}

const user = $('user'), password = $('password'), problem = $('login-error');
const mark = (field, wrong) => {
  if (wrong) {
    field.setAttribute('aria-invalid', 'true');
    field.setAttribute('aria-describedby', 'login-error');
  } else {
    field.removeAttribute('aria-invalid');
    field.removeAttribute('aria-describedby');
  }
};

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('submit');
  if (button.getAttribute('aria-disabled') === 'true') return;
  problem.textContent = '';
  mark(user, !user.value.trim());
  mark(password, !password.value);
  const empty = [user, password].find((field) => field.hasAttribute('aria-invalid'));
  if (empty) {
    problem.textContent = empty === user ? 'Enter your user name.' : 'Enter your password.';
    empty.focus();
    return;
  }
  button.setAttribute('aria-disabled', 'true');
  try {
    await api('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: user.value.trim(), password: password.value }) });
    location.href = nextPage();
  } catch (error) {
    problem.textContent = error.message;
    mark(password, true);
    password.select();
    button.removeAttribute('aria-disabled');
  }
});

$('reveal').addEventListener('click', () => {
  const show = password.type === 'password';
  password.type = show ? 'text' : 'password';
  $('reveal').setAttribute('aria-pressed', String(show));
  $('reveal').textContent = show ? 'Hide' : 'Show';
});

$('sign-out').addEventListener('click', async () => {
  await api('/api/logout', { method: 'POST' });
  location.href = '/';
});

$('to-login').addEventListener('click', () => { if (!$('login-form').hidden) setTimeout(() => user.focus({ preventScroll: true })); });

// ---- The moving background: lines of print that turn into a voice ----

const VERTEX = 'attribute vec2 at; void main() { gl_Position = vec4(at, 0., 1.); }';
const FRAGMENT = `
precision highp float;
uniform vec2 size, pointer;
uniform float time, row, inside;
const vec3 HOT = vec3(1., .294, .122), INK = vec3(.043, .043, .051), PAPER = vec3(1.);

float hash(float n) { return fract(sin(n * 127.1) * 43758.5453); }
float noise(float x) { float i = floor(x), f = fract(x); return mix(hash(i), hash(i + 1.), f * f * (3. - 2. * f)); }

void main() {
  vec2 p = vec2(gl_FragCoord.x, size.y - gl_FragCoord.y);
  float line = floor(p.y / row), y = abs(fract(p.y / row) - .5);
  float lines = ceil(size.y / row);

  // Where print becomes voice: a slanted edge that follows the pointer and breathes.
  float edge = pointer.x * size.x + (p.y - size.y * .5) * -.45 + sin(time * .5 + line * 1.9) * row * 1.1;
  float near = clamp((p.x - edge) / (row * 7.), 0., 1.);

  // Print: words of different lengths.
  float letter = floor(p.x / (row * .3));
  float word = step(.2, hash(letter + line * 91.7)) * step(fract(p.x / (row * .3)), mix(1.01, .55, step(.0001, near)));
  float print = word * step(y, .17);

  // Voice: thin bars, as high as the sound is loud.
  float column = row * .2, bar = floor(p.x / column);
  float loud = noise(bar * .11 - time * 1.1 + line * 17.) * noise(bar * .43 + time * .7 + line * 5.);
  float height = mix(.17, .04 + .62 * loud, near);
  float voice = step(fract(p.x / column), .5) * step(y, min(height, .47));

  float on = p.x < edge ? print : voice;

  // The words that are being read right now.
  float reading = mod(time * .32, lines), at = floor(reading);
  float done = step(p.x, fract(reading) * size.x * 1.15) * step(abs(line - at), .1);
  // In the title at the bottom the lines are white, because black ones would break up its letters.
  gl_FragColor = vec4(mix(HOT, mix(INK, PAPER, max(done, inside)), on), 1.);
}`;

let paused = calm.matches || localStorage.getItem('motion') === 'off';
let clock = 14, last; // seconds of animation so far; starting later gives a good first picture
const pointer = { x: .42, to: .42 };

function startShader(canvas) {
  const gl = canvas.getContext('webgl', { antialias: false, powerPreference: 'low-power' });
  if (!gl) return null; // the plain colour stays
  const program = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const corner = gl.getAttribLocation(program, 'at');
  gl.enableVertexAttribArray(corner);
  gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
  const place = Object.fromEntries(['size', 'pointer', 'time', 'row', 'inside'].map((name) => [name, gl.getUniformLocation(program, name)]));
  const view = { visible: false };
  view.draw = () => {
    if (gl.isContextLost()) return;
    const ratio = Math.min(devicePixelRatio, 2);
    const width = Math.round(canvas.clientWidth * ratio), height = Math.round(canvas.clientHeight * ratio);
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    gl.viewport(0, 0, width, height);
    gl.uniform2f(place.size, width, height);
    gl.uniform2f(place.pointer, pointer.x, 0);
    gl.uniform1f(place.time, clock);
    gl.uniform1f(place.inside, canvas.closest('.wordmark') ? 1 : 0);
    gl.uniform1f(place.row, Math.max(height / Math.max(Math.round(canvas.clientHeight / 38), 4), 8));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  };
  new IntersectionObserver(([entry]) => { view.visible = entry.isIntersecting; if (paused) view.draw(); else wake(); }).observe(canvas);
  new ResizeObserver(() => view.draw()).observe(canvas);
  return view;
}

let frame = 0;
function tick(now) {
  frame = 0;
  clock += Math.min((now - (last ?? now)) / 1000, .1);
  last = now;
  pointer.x += (pointer.to - pointer.x) * .06;
  const shown = views.filter((view) => view.visible);
  for (const view of shown) view.draw();
  if (!paused && shown.length) frame = requestAnimationFrame(tick);
}
function wake() {
  if (paused || frame) return;
  last = undefined;
  frame = requestAnimationFrame(tick);
}
const views = [...document.querySelectorAll('canvas.voice')].map(startShader).filter(Boolean);

function setMotion() {
  document.documentElement.classList.toggle('moving', !paused);
  $('motion').textContent = paused ? 'Play animation' : 'Pause animation';
  if (!paused) wake();
}
$('motion').removeAttribute('aria-pressed'); // the text already says what it does
$('motion').hidden = !views.length;
$('motion').addEventListener('click', () => {
  paused = !paused;
  localStorage.setItem('motion', paused ? 'off' : 'on');
  setMotion();
});
calm.addEventListener('change', () => { paused = calm.matches; setMotion(); });
addEventListener('pointermove', (event) => { if (event.pointerType === 'mouse') pointer.to = Math.min(Math.max(event.clientX / innerWidth, .08), .85); }, { passive: true });
setMotion();

// ---- Hear the difference ----

const FILES = {
  untagged: [['Image. Unlabelled.', 'image'], ['Museum guide', 'title'], ['Open close', 'open close'], ['Saturday Sunday', 'sat sun'],
    ['10 12', 'sat-open sun-open'], ['17 16', 'sat-close sun-close'], ['Entry is free for anyone under 18.', 'text']],
  tagged: [['Heading level 1. Museum guide.', 'title'], ['Image. The museum on a hill, under a square sun.', 'image'], ['Entry is free for anyone under 18.', 'text'],
    ['Table with 3 rows and 3 columns.', 'open close'], ['Saturday. Open: 10 o’clock.', 'sat sat-open'], ['Close: 17 o’clock.', 'sat-close'], ['Sunday. Open: 12 o’clock.', 'sun sun-open'], ['Close: 16 o’clock.', 'sun-close']],
};
let file = 'untagged', reading = 0; // `reading` changes when another reading starts or this one stops

function point(index) {
  [...$('lines').children].forEach((line, i) => line.classList.toggle('now', i === index));
  const parts = FILES[file][index]?.[1].split(' ') ?? [];
  for (const node of $('paper').querySelectorAll('[data-part]')) node.classList.toggle('now', parts.includes(node.dataset.part));
}

function stopReading() {
  reading++;
  window.speechSynthesis?.cancel();
  $('listen').textContent = 'Listen';
  point(-1);
}

// Says one line. Without a voice on this computer, the line is only shown for as long as reading takes.
function speak(text) {
  return new Promise((resolve) => {
    const wait = setTimeout(resolve, 900 + text.length * 65);
    if (!window.speechSynthesis?.getVoices().length) return;
    const words = new SpeechSynthesisUtterance(text);
    words.lang = 'en-GB';
    words.voice = speechSynthesis.getVoices().find((voice) => /^en\b/i.test(voice.lang) && voice.localService) ?? speechSynthesis.getVoices().find((voice) => /^en\b/i.test(voice.lang)) ?? null;
    let started = false; // a voice that the browser refuses gives an error at once; then the timer goes on
    words.onstart = () => { started = true; clearTimeout(wait); };
    words.onend = words.onerror = () => { if (started) resolve(); };
    speechSynthesis.speak(words);
  });
}
window.speechSynthesis?.getVoices(); // Chrome loads the voices only after the first question

function choose(name) {
  stopReading();
  file = name;
  for (const button of document.querySelectorAll('[data-file]')) button.setAttribute('aria-pressed', String(button.dataset.file === name));
  $('lines').replaceChildren(...FILES[name].map(([text]) => el('li', { textContent: text })));
}
for (const button of document.querySelectorAll('[data-file]')) button.addEventListener('click', () => choose(button.dataset.file));

$('listen').addEventListener('click', async () => {
  if ($('listen').textContent === 'Stop') return stopReading();
  stopReading();
  const mine = reading;
  $('listen').textContent = 'Stop';
  for (const [i, [text]] of FILES[file].entries()) {
    point(i);
    await speak(text);
    if (mine !== reading) return;
  }
  stopReading();
});
addEventListener('pagehide', stopReading);
choose('untagged');

// ---- Contrast ----

$('shade').addEventListener('input', showShade);
function showShade() {
  const level = Math.round(225 - $('shade').value * 2.1).toString(16).padStart(2, '0');
  const colour = `#${level.repeat(3)}`, value = contrast(colour, '#ffffff');
  const verdict = value >= 4.5 ? 'enough for all text' : value >= 3 ? 'only enough for large text' : 'too low';
  $('specimen').style.color = colour;
  $('ratio').textContent = `${formatRatio(value)}: ${verdict}`;
  $('shade').setAttribute('aria-valuetext', $('ratio').textContent);
}
showShade();

// ---- Reading order ----

const STOPS = [[28, 18], [28, 78], [28, 158], [198, 78], [198, 158]]; // title, left column, right column
const WRONG = [1, 3, 0, 2, 4], RIGHT = [0, 1, 2, 3, 4]; // which block is read first, second…
let places = WRONG.map((block) => STOPS[block]), running = 0;

function drawRoute(points, right) {
  const SVG = 'http://www.w3.org/2000/svg';
  $('path').setAttribute('points', points.map((p) => p.join()).join(' '));
  $('stops').setAttribute('class', right ? 'right' : '');
  $('stops').replaceChildren(...points.map(([x, y], i) => {
    const group = document.createElementNS(SVG, 'g'), box = document.createElementNS(SVG, 'rect'), text = document.createElementNS(SVG, 'text');
    for (const [key, value] of Object.entries({ x: x - 15, y: y - 15, width: 30, height: 30 })) box.setAttribute(key, value);
    text.setAttribute('x', x);
    text.setAttribute('y', y + 6);
    text.textContent = i + 1;
    group.append(box, text);
    return group;
  }));
}

function route(order, right) {
  const from = places, to = order.map((block) => STOPS[block]), started = performance.now(), mine = ++running;
  const step = (now) => {
    if (mine !== running) return;
    const part = calm.matches || paused ? 1 : Math.min(Math.max((now - started) / 700, 0), 1), eased = 1 - (1 - part) ** 4;
    places = to.map(([x, y], i) => [from[i][0] + (x - from[i][0]) * eased, from[i][1] + (y - from[i][1]) * eased]);
    drawRoute(places, right);
    if (part < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

let sorted = false;
$('sort').addEventListener('click', () => {
  sorted = !sorted;
  route(sorted ? RIGHT : WRONG, sorted);
  $('sort').textContent = sorted ? 'Mix it up again' : 'Fix the order';
  $('route-text').textContent = `A page with a title and two columns, read in the ${sorted ? 'right' : 'wrong'} order.`;
  $('order-status').textContent = sorted ? 'Now the title comes first, then the left column, then the right one.' : 'The title is now read third, in the middle of the columns.';
});
drawRoute(places, false);

try { showLogin(await api('/api/session')); } catch (error) { problem.textContent = error.message; }
