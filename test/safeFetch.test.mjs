import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { assertPublicUrl, isBlockedAddress, safeFetchText } from '../lib/safeFetch.js';

test('private, loopback, link-local, metadata and embedded addresses are blocked', () => {
  for (const ip of [
    '127.0.0.1', '127.9.9.9', '0.0.0.0', '10.1.2.3', '172.16.0.1', '172.31.255.255',
    '192.168.1.1', '169.254.169.254', '100.100.100.200', '224.0.0.1', '255.255.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', '2002:7f00:1::', '2001::1', 'not-an-ip',
  ]) assert.equal(isBlockedAddress(ip), true, ip);
  for (const ip of ['1.1.1.1', '8.8.8.8', '172.32.0.1', '100.63.0.1', '2606:4700:4700::1111']) {
    assert.equal(isBlockedAddress(ip), false, ip);
  }
});

test('unsafe URLs are refused, including unusual spellings of loopback', async () => {
  for (const url of [
    'file:///etc/passwd', 'ftp://example.com/', 'gopher://example.com/', 'nonsense',
    'http://user:pw@example.com/', 'http://example.com:6379/', 'https://example.com:8443/',
    'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://0177.0.0.1/',
    'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/latest/meta-data/',
  ]) await assert.rejects(safeFetchText(url), undefined, url);
});

test('a name is refused if any of its addresses is private', async () => {
  const resolve = async () => [
    { address: '1.1.1.1', family: 4 },
    { address: '10.0.0.5', family: 4 },
  ];
  await assert.rejects(assertPublicUrl('http://mixed.test/', { resolve }), /not allowed/);
  await assert.rejects(safeFetchText('http://mixed.test/', { resolve }), /not allowed/);
});

// The next tests need a page to fetch, so 127.0.0.1 plays "the public internet"
// and every other address keeps the real rules.
async function withServer(handler, run) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const options = {
    resolve: async () => [{ address: '127.0.0.1', family: 4 }],
    isBlocked: (a) => a !== '127.0.0.1' && isBlockedAddress(a),
    allowPort: (p) => p === String(port),
  };
  try {
    await run({ port, options, seen });
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}
const text = (res, body, headers = {}) => {
  res.writeHead(200, { 'content-type': 'text/html', ...headers });
  res.end(body);
};

test('an ordinary page and a safe redirect work, with and without compression', () =>
  withServer(
    (req, res) => {
      if (req.url === '/go') return res.writeHead(302, { location: '/gz' }).end();
      if (req.url === '/gz') return text(res, zlib.gzipSync('hello gzip'), { 'content-encoding': 'gzip' });
      return text(res, 'hello');
    },
    async ({ port, options }) => {
      assert.equal(await safeFetchText(`http://ok.test:${port}/`, options), 'hello');
      assert.equal(await safeFetchText(`http://ok.test:${port}/go`, options), 'hello gzip');
    }
  ));

test('a redirect to a private address is not followed', () =>
  withServer(
    (req, res) => {
      const to = { '/ip': 'http://127.0.0.2', '/meta': 'http://169.254.169.254', '/name': 'http://inside.test' };
      if (to[req.url]) {
        return res.writeHead(302, { location: `${to[req.url]}:${req.socket.localPort}/secret` }).end();
      }
      return text(res, 'secret');
    },
    async ({ port, options, seen }) => {
      const resolve = async (host) => [
        { address: host === 'inside.test' ? '192.168.1.1' : '127.0.0.1', family: 4 },
      ];
      for (const path of ['/ip', '/meta', '/name']) {
        await assert.rejects(safeFetchText(`http://ok.test:${port}${path}`, { ...options, resolve }), /not allowed/);
      }
      assert.deepEqual(seen, ['/ip', '/meta', '/name']);
    }
  ));

test('DNS rebinding: a safe first answer does not cover a later private one', () =>
  withServer(
    (req, res) => text(res, 'secret'),
    async ({ port, options, seen }) => {
      let calls = 0;
      const resolve = async () => {
        calls += 1;
        return [{ address: calls === 1 ? '127.0.0.1' : '127.0.0.2', family: 4 }];
      };
      const url = `http://rebind.test:${port}/`;
      await assertPublicUrl(url, { ...options, resolve });
      await assert.rejects(safeFetchText(url, { ...options, resolve }), /not allowed/);
      assert.equal(calls, 2); // checked once, inside the connection itself
      assert.deepEqual(seen, []);
    }
  ));

test('size limit applies after decompression; loops, slow and binary pages stop', () =>
  withServer(
    (req, res) => {
      if (req.url === '/bomb') return text(res, zlib.gzipSync(Buffer.alloc(5_000_000)), { 'content-encoding': 'gzip' });
      if (req.url === '/loop') return res.writeHead(302, { location: '/loop' }).end();
      if (req.url === '/bin') return text(res, 'x', { 'content-type': 'image/png' });
      if (req.url === '/drip') {
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.write('partial');
      }
      return undefined; // never answers
    },
    async ({ port, options }) => {
      const at = (path, extra) => safeFetchText(`http://ok.test:${port}${path}`, { ...options, ...extra });
      await assert.rejects(at('/bomb', { maxBytes: 100_000 }), /too large/);
      await assert.rejects(at('/loop'), /Too many redirects/);
      await assert.rejects(at('/bin'), /Not a text page/);
      await assert.rejects(at('/drip', { timeoutMs: 300 }));
      await assert.rejects(at('/hang', { timeoutMs: 300 }));
    }
  ));
