import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

// Shown to the user as is.
export class DownloadError extends Error {}

const blocked = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(net, prefix, 'ipv4');
// Within the public IPv6 range: ranges that are reserved or that wrap IPv4 addresses.
for (const [net, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked.addSubnet(net, prefix, 'ipv6');
const publicV6 = new BlockList();
publicV6.addSubnet('2000::', 3, 'ipv6');

// The server can reach machines its users can't (veraPDF, Coolify, the local network), so only public addresses are allowed.
export function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  return family === 6 && publicV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}

const PRIVATE = 'This address isn’t on the public internet, so it can’t be checked by URL. Download the file and upload it instead.';

export function parseUrl(text) {
  let url;
  try { url = new URL(text); } catch { throw new DownloadError('This isn’t a valid web address.'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new DownloadError('Use an address that starts with http:// or https://.');
  if (url.username || url.password) throw new DownloadError('Addresses with a user name or password aren’t supported.');
  return url;
}

function request(url, { signal, allowAddress, anyPort }) {
  // URL has already removed default ports, so any port left is an unusual one.
  if (url.port && !anyPort) throw new DownloadError('Only addresses on the standard web ports are supported.');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !allowAddress(host)) throw new DownloadError(PRIVATE);

  // Checked while connecting, so the name can't resolve to something else after the check.
  const lookup = (name, options, callback) => dns.lookup(name, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.every(({ address }) => allowAddress(address))) return callback(new DownloadError(PRIVATE));
    return options.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);
  });
  return new Promise((resolve, reject) => {
    (url.protocol === 'https:' ? https : http).get(url, {
      agent: false,
      lookup,
      signal,
      headers: { Accept: 'application/pdf,*/*;q=0.8', 'Accept-Encoding': 'identity', 'User-Agent': 'Mozilla/5.0 (compatible; pdf-a11y-checker)' },
    }, resolve).on('error', reject);
  });
}

function nameOf(url) {
  const last = url.pathname.split('/').filter(Boolean).at(-1) ?? url.hostname;
  try { return decodeURIComponent(last); } catch { return last; }
}

// `allowAddress` and `anyPort` exist for the tests, which run on localhost.
export async function downloadPdf(text, { maxBytes, signal, timeoutMs = 60_000, allowAddress = isPublicAddress, anyPort = false }) {
  const start = parseUrl(text);
  const timeout = AbortSignal.timeout(timeoutMs);
  const options = { signal: AbortSignal.any([signal, timeout].filter(Boolean)), allowAddress, anyPort };
  const tooLarge = () => new DownloadError(`This file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`);
  try {
    let url = start;
    let response = await request(url, options);
    for (let hops = 0; [301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location; hops++) {
      response.destroy();
      if (hops === 5) throw new DownloadError('This address redirects too many times.');
      url = parseUrl(new URL(response.headers.location, url).href);
      response = await request(url, options);
    }
    try {
      if (response.statusCode !== 200) {
        throw new DownloadError([401, 403].includes(response.statusCode)
          ? `The website refused the download (HTTP ${response.statusCode}). Download the file yourself and upload it instead.`
          : `The website didn’t return the file (HTTP ${response.statusCode}).`);
      }
      if (Number(response.headers['content-length']) > maxBytes) throw tooLarge();
      const chunks = [];
      let size = 0;
      let checked = false;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > maxBytes) throw tooLarge();
        chunks.push(chunk);
        // Stops early on web pages and other files, instead of downloading them completely.
        if (!checked && size >= 1024) {
          checked = true;
          if (!Buffer.concat(chunks).subarray(0, 1024).includes('%PDF-')) break;
        }
      }
      const pdf = Buffer.concat(chunks);
      if (!pdf.subarray(0, 1024).includes('%PDF-')) throw new DownloadError('This address doesn’t lead to a PDF file. Use the link to the file itself, not to the page it’s on.');
      // Query strings can hold access tokens, and everyone can see the history, so they aren't kept.
      return { pdf, name: nameOf(start), sourceUrl: start.origin + start.pathname };
    } finally {
      response.destroy();
    }
  } catch (error) {
    if (error instanceof DownloadError || signal?.aborted) throw error;
    if (timeout.aborted) throw new DownloadError('Downloading the file took too long.');
    if (['ENOTFOUND', 'EAI_AGAIN', 'ENODATA'].includes(error.code)) throw new DownloadError('This website can’t be found. Check the address.');
    console.error('Download failed:', error.code ?? error.message);
    throw new DownloadError('The file couldn’t be downloaded from this website.');
  }
}
