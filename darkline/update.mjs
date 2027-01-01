// Fetches Darkline's ready-made browser version into darkline/web, compressed. Only needed for another version:
//   node darkline/update.mjs 1.10.7
// The makers only keep their newest version online, so the copy here is the one that was tested.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const BASE = 'https://anoma.ly/darkline/app/';
const LICENSES = 'https://raw.githubusercontent.com/anomalyco/darkline/';
const LEFT_OUT = /^(drive\.js|pwa\.js|manifest\.webmanifest)$/; // Google Drive and installing; bridge.js replaces pwa.js
const out = fileURLToPath(new URL('./web', import.meta.url));
const wanted = process.argv[2];

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

const page = String(await get(BASE));
const build = /name="build-version" content="([^"]+)"/.exec(page)?.[1] ?? '';
if (!wanted || build.split('+')[0] !== wanted) throw new Error(`Online is version ${build}. Name the version you want, and read its changes first.`);
// The service worker lists every file with its checksum.
const list = JSON.parse(/\[\s*\{\s*"path"[\s\S]*?\}\s*\]/.exec(String(await get(`${BASE}sw.js`)))[0]);
const files = [];
for (const { path, sha256 } of list) {
  if (path !== './' && (!/^\w[\w./@-]*$/.test(path) || path.includes('..'))) throw new Error(`Unexpected path: ${path}`);
  if (LEFT_OUT.test(path)) continue;
  const data = await get(BASE + (path === './' ? '' : path));
  if (createHash('sha256').update(data).digest('hex') !== sha256) throw new Error(`Wrong checksum: ${path}`);
  files.push([path === './' ? 'index.html' : path, data]);
}
for (const name of ['LICENSE-MIT', 'LICENSE-APACHE']) files.push([`${name}.txt`, await get(`${LICENSES}v${wanted}/${name}`)]);

rmSync(out, { recursive: true, force: true });
for (const [path, data] of files) {
  const file = join(out, `${path}.gz`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, gzipSync(data, { level: 9 }));
}
writeFileSync(join(out, 'VERSION'), `${build}\n`);
console.log(`Darkline ${build}: ${files.length} files`);
