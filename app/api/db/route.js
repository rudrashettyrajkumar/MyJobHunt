import { NextResponse } from 'next/server';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const TABLE = 'jobhunt_leads';

const CREATE_SQL = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  id            SERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  recruiter     TEXT,
  role          TEXT,
  company       TEXT,
  location      TEXT,
  salary        TEXT,
  source        TEXT,
  source_url    TEXT,
  confidence    TEXT,
  description   TEXT,
  extracted_at  TIMESTAMPTZ DEFAULT now(),
  UNIQUE (email, company, role)
);`;

async function connect(dbUrl) {
  const { Client } = await import('pg');
  const needsSsl = !/localhost|127\.0\.0\.1/.test(dbUrl);
  const client = new Client({
    connectionString: dbUrl,
    ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
    connectionTimeoutMillis: 8000,
  });
  await client.connect();
  return client;
}

/**
 * POST /api/db
 *   { dbUrl, action: "test" }              → connectivity check + table create
 *   { dbUrl, action: "save", leads: [...] } → upsert extracted contacts
 *
 * The URL is used for this one request and never stored. Table + columns are
 * created automatically (jobhunt_leads).
 */
export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }
  const { dbUrl, action, leads } = body;
  if (!dbUrl || !/^postgres(ql)?:\/\//i.test(dbUrl)) {
    return NextResponse.json(
      { error: 'Provide a postgres:// or postgresql:// connection URL' },
      { status: 400 }
    );
  }

  let client;
  try {
    client = await connect(dbUrl);
    await client.query(CREATE_SQL);

    if (action === 'test') {
      return NextResponse.json({ ok: true, table: TABLE });
    }

    if (action === 'save') {
      const rows = Array.isArray(leads) ? leads.slice(0, 500) : [];
      if (!rows.length) return NextResponse.json({ error: 'No leads to save' }, { status: 400 });
      let saved = 0;
      for (const l of rows) {
        if (!l.email) continue;
        const res = await client.query(
          `INSERT INTO ${TABLE}
             (email, recruiter, role, company, location, salary, source, source_url, confidence, description)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
           ON CONFLICT (email, company, role) DO NOTHING`,
          [
            String(l.email).slice(0, 320),
            l.recruiter || null,
            (l.role || '').slice(0, 300),
            (l.company || '').slice(0, 300),
            (l.location || '').slice(0, 300),
            (l.salary || '').slice(0, 120),
            (l.source || '').slice(0, 60),
            (l.sourceUrl || '').slice(0, 1000),
            (l.confidence || '').slice(0, 20),
            (l.description || '').slice(0, 5000),
          ]
        );
        saved += res.rowCount;
      }
      return NextResponse.json({ ok: true, saved, total: rows.length, table: TABLE });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    return NextResponse.json({ error: String(err.message || err) }, { status: 500 });
  } finally {
    if (client) await client.end().catch(() => {});
  }
}
