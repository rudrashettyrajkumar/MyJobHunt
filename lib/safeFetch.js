/**
 * Fetch a page whose URL came from a visitor, without letting that visitor
 * reach anything private (SSRF protection).
 *
 *  - http/https on the default ports only, no credentials in the URL
 *  - the address is checked inside the connection's own DNS lookup, so the
 *    address that was checked is the one connected to (no DNS rebinding)
 *  - redirects are followed by hand and every hop gets the same checks
 *  - one deadline and one size limit (after decompression) cover the whole job
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';

const blockedV4 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blockedV4.addSubnet(address, prefix, 'ipv4');

// IPv6: only global unicast is allowed, minus ranges that are reserved or can
// carry an embedded IPv4 address.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const blockedV6 = new net.BlockList();
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) blockedV6.addSubnet(address, prefix, 'ipv6');

/** True unless the address is a normal public internet address. */
export function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return blockedV4.check(address, 'ipv4');
  if (family === 6) return !globalV6.check(address, 'ipv6') || blockedV6.check(address, 'ipv6');
  return true;
}

const DEFAULTS = {
  timeoutMs: 10000,
  maxBytes: 1024 * 1024,
  maxRedirects: 3,
  headers: {},
  // Overridden only by the tests.
  resolve: (host) => dns.promises.lookup(host, { all: true }),
  isBlocked: isBlockedAddress,
  allowPort: (port) => port === '', // URL drops the port when it is the default
};

function checkUrl(input, o) {
  const url = new URL(input);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http(s) URLs are allowed');
  if (url.username || url.password) throw new Error('URLs with credentials are not allowed');
  if (!o.allowPort(url.port)) throw new Error('Port not allowed');
  // An IP literal never goes through the DNS lookup, so check it here.
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && o.isBlocked(host)) throw new Error('Address not allowed');
  return url;
}

async function resolvePublic(host, o) {
  const addresses = await o.resolve(host);
  if (!addresses.length || addresses.some((a) => o.isBlocked(a.address))) {
    throw new Error('Address not allowed');
  }
  return addresses;
}

/** Validate a URL and its current DNS answer without connecting to it. */
export async function assertPublicUrl(input, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const url = checkUrl(input, o);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host)) await resolvePublic(host, o);
  return url;
}

function open(url, o, signal) {
  const lookup = (host, lookupOptions, callback) => {
    resolvePublic(host, o).then(
      (addresses) =>
        lookupOptions.all
          ? callback(null, addresses)
          : callback(null, addresses[0].address, addresses[0].family),
      (err) => callback(err)
    );
  };
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const headers = { 'Accept-Encoding': 'gzip, deflate, br', ...o.headers };
    client
      .request(url, { agent: false, lookup, signal, headers }, resolve)
      .on('error', reject)
      .end();
  });
}

async function readText(res, maxBytes) {
  const type = (res.headers['content-type'] || '').toLowerCase();
  if (type && !/^(text\/|application\/(xhtml\+xml|json|ld\+json|xml))/.test(type)) {
    throw new Error('Not a text page');
  }
  const encoding = (res.headers['content-encoding'] || 'identity').toLowerCase();
  let body = res;
  if (encoding !== 'identity') {
    const decoder = {
      gzip: zlib.createGunzip,
      deflate: zlib.createInflate,
      br: zlib.createBrotliDecompress,
    }[encoding];
    if (!decoder) throw new Error('Unsupported encoding');
    body = decoder();
    res.on('error', (err) => body.destroy(err));
    res.pipe(body);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('Page too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** GET a public page as text. Throws on anything unsafe, too big or too slow. */
export async function safeFetchText(input, options = {}) {
  const o = { ...DEFAULTS, ...options };
  const signal = AbortSignal.timeout(o.timeoutMs);
  let url = checkUrl(input, o);
  for (let hop = 0; hop <= o.maxRedirects; hop += 1) {
    const res = await open(url, o, signal);
    try {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        url = checkUrl(new URL(res.headers.location, url), o);
        continue;
      }
      if (res.statusCode < 200 || res.statusCode > 299) throw new Error(`HTTP ${res.statusCode}`);
      return await readText(res, o.maxBytes);
    } finally {
      res.on('error', () => {}); // destroying mid-body must not surface later
      res.destroy();
    }
  }
  throw new Error('Too many redirects');
}
