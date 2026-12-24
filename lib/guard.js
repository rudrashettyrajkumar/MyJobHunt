/** Request limits shared by every API route. */

const WINDOW_MS = 60000;
const MAX_TRACKED = 5000;
const hits = new Map(); // "route|ip" -> { count, resetAt }

/**
 * Basic per-visitor limit. It is kept in memory, so each server instance counts
 * separately: it slows abuse down but is not a hard global quota.
 *
 * Vercel overwrites x-forwarded-for with the real client address. On another
 * host, make sure the proxy does the same or a caller can choose their own key.
 */
export function rateLimit(req, route, perMinute, now = Date.now()) {
  const ip = (req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim().slice(0, 64);
  const key = `${route}|${ip}`;
  let entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    if (hits.size >= MAX_TRACKED) {
      for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
      if (hits.size >= MAX_TRACKED) hits.delete(hits.keys().next().value);
    }
    entry = { count: 0, resetAt: now + WINDOW_MS };
    hits.set(key, entry);
  }
  entry.count += 1;
  if (entry.count <= perMinute) return null;
  return Response.json(
    { error: 'Too many requests. Please wait a minute and try again.' },
    { status: 429, headers: { 'Retry-After': String(Math.ceil((entry.resetAt - now) / 1000)) } }
  );
}

/** Read a request body, stopping as soon as it passes maxBytes. Null = too large. */
export async function readBody(req, maxBytes) {
  if (Number(req.headers.get('content-length')) > maxBytes) return null;
  const chunks = [];
  let size = 0;
  if (req.body) {
    for await (const chunk of req.body) {
      size += chunk.length;
      if (size > maxBytes) return null;
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks);
}

export function tooLarge() {
  return Response.json({ error: 'Request too large' }, { status: 413 });
}

/** Rate limit + size limit + parse. Returns { body } or { response } to send back. */
export async function readJson(req, { route, perMinute, maxBytes = 1024 * 1024 }) {
  const limited = rateLimit(req, route, perMinute);
  if (limited) return { response: limited };
  const raw = await readBody(req, maxBytes);
  if (!raw) return { response: tooLarge() };
  try {
    const body = JSON.parse(raw.toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return { body };
  } catch {
    /* handled below */
  }
  return { response: Response.json({ error: 'Invalid JSON body' }, { status: 400 }) };
}
