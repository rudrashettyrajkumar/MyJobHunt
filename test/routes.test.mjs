/** Runs the built app and calls its routes. Needs `next build` first; no internet. */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';

let app, base, inside, insidePort;
let insideHits = 0;
const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

before(async () => {
  inside = http.createServer((req, res) => {
    insideHits += 1;
    res.end(`contact careers@inside-firm.com ${'x'.repeat(200)}`);
  });
  await new Promise((r) => inside.listen(0, '127.0.0.1', r));
  insidePort = inside.address().port;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  app = spawn(process.execPath, ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)], { stdio: 'ignore' });
  for (let i = 0; i < 100; i += 1) {
    if (await fetch(base).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('app did not start');
});
after(() => {
  app?.kill();
  inside?.close();
});

const post = (path, body, ip = '9.9.9.9') =>
  fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-forwarded-for': ip },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('the database route is gone', async () => {
  const r = await post('/api/db', { dbUrl: `postgres://a:b@127.0.0.1:${insidePort}/x`, action: 'test' });
  assert.equal(r.status, 404);
  assert.equal(insideHits, 0);
});

test('extract does not fetch internal addresses', async () => {
  const urls = [
    `http://127.0.0.1:${insidePort}/`, `http://localhost:${insidePort}/`, 'http://localhost/',
    'http://169.254.169.254/latest/meta-data/', 'http://[::1]/', 'file:///etc/passwd',
  ];
  const r = await post('/api/extract', { jobs: urls.map((url, i) => ({ id: String(i), url })) });
  assert.equal(r.status, 200);
  const { results } = await r.json();
  assert.equal(results.length, urls.length);
  for (const x of results) assert.equal(x.contact, null);
  assert.equal(insideHits, 0);
});

test('extract still finds a printed address and survives malformed jobs', async () => {
  const r = await post('/api/extract', {
    jobs: [{ id: 'a', company: 'Brightlab', description: 'Write to careers@brightlab.io' }, null, 5, { emails: 'x', description: {} }],
  });
  const { results } = await r.json();
  assert.equal(results[0].contact.email, 'careers@brightlab.io');
  assert.equal(results[0].contact.confidence, 'high');
});

test('resume upload works and refuses large files', async () => {
  const send = (content) => {
    const fd = new FormData();
    fd.append('file', new File([content], 'cv.txt', { type: 'text/plain' }));
    return fetch(`${base}/api/parse-resume`, { method: 'POST', body: fd });
  };
  const ok = await send('Asha Rao\nasha@example.org\nPython engineer with six years of experience.');
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).profile.name, 'Asha Rao');
  assert.equal((await send('x'.repeat(5 * 1024 * 1024))).status, 413);
});

test('PDF resumes are read', async () => {
  const stream = 'BT /F1 12 Tf 72 700 Td (Asha Rao asha@example.org Python engineer with six years) Tj ET';
  const pdf = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length ${stream.length}>>stream
${stream}
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF`;
  const fd = new FormData();
  fd.append('file', new File([pdf], 'cv.pdf', { type: 'application/pdf' }));
  const r = await fetch(`${base}/api/parse-resume`, { method: 'POST', body: fd });
  const body = await r.json();
  assert.equal(r.status, 200, body.error);
  assert.equal(body.profile.email, 'asha@example.org');
});

test('bad and oversized JSON is refused', async () => {
  assert.equal((await post('/api/search', '{')).status, 400);
  assert.equal((await post('/api/draft', 'null')).status, 400);
  assert.equal((await post('/api/search', { keywords: [1, {}] })).status, 400);
  assert.equal((await post('/api/extract', { jobs: [], pad: 'x'.repeat(1_100_000) })).status, 413);
});

test('too many calls from one visitor get 429', async () => {
  const codes = [];
  for (let i = 0; i < 11; i += 1) codes.push((await post('/api/search', '{', '7.7.7.7')).status);
  assert.deepEqual(codes, [...Array(10).fill(400), 429]);
});

test('security headers are set', async () => {
  const { headers } = await fetch(base);
  assert.match(headers.get('content-security-policy'), /connect-src 'self';/);
  assert.equal(headers.get('x-frame-options'), 'DENY');
  assert.equal(headers.get('x-powered-by'), null);
});
