import test from 'node:test';
import assert from 'node:assert/strict';
import { rateLimit, readBody } from '../lib/guard.js';
import { csvEscape } from '../lib/csv.js';
import { stripHtml } from '../lib/sources.js';

const from = (ip) => new Request('http://x/', { headers: { 'x-forwarded-for': ip } });

test('rate limit is per visitor and per route, and resets', () => {
  assert.equal(rateLimit(from('1.1.1.1'), 'a', 2, 0), null);
  assert.equal(rateLimit(from('1.1.1.1'), 'a', 2, 1), null);
  const blocked = rateLimit(from('1.1.1.1'), 'a', 2, 2);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.headers.get('retry-after'), '60');
  assert.equal(rateLimit(from('2.2.2.2'), 'a', 2, 2), null);
  assert.equal(rateLimit(from('1.1.1.1'), 'b', 2, 2), null);
  assert.equal(rateLimit(from('1.1.1.1'), 'a', 2, 60000), null);
});

test('body limit counts real bytes when no length is declared', async () => {
  const body = new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(1000)); },
  });
  assert.equal(await readBody(new Request('http://x/', { method: 'POST', body, duplex: 'half' }), 5000), null);
});

test('CSV cells are quoted and cannot start a formula', () => {
  assert.equal(csvEscape('a "b", c'), '"a ""b"", c"');
  assert.equal(csvEscape('=HYPERLINK("http://x")'), '"\'=HYPERLINK(""http://x"")"');
  assert.equal(csvEscape('@cmd'), "'@cmd");
  assert.equal(csvEscape(undefined), '');
  assert.equal(csvEscape('jobs@firm.com'), 'jobs@firm.com');
});

test('stripHtml removes scripts and stays fast on hostile input', () => {
  assert.equal(stripHtml('<p>Hi</p><SCRIPT>x()</SCRIPT><style>a{}</style><b>you</b>').replace(/\s+/g, ' '), 'Hi you');
  const start = performance.now();
  stripHtml('<'.repeat(1_000_000));
  stripHtml('<style'.repeat(150_000));
  assert.ok(performance.now() - start < 2000);
});
