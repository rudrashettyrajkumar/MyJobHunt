import { NextResponse } from 'next/server';
import { searchAllSources, SOURCE_NAMES } from '../../../lib/sources';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

/**
 * POST /api/search  { keywords: string[], sources?: string[] }
 * Fans out to the free job APIs. Never throws for a single bad source —
 * per-source status comes back in sourceStats so the UI can show it.
 */
export async function POST(req) {
  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const keywords = Array.isArray(body.keywords) ? body.keywords.slice(0, 5) : [];
  if (!keywords.length) {
    return NextResponse.json({ error: 'Provide at least one keyword or role' }, { status: 400 });
  }
  const sources =
    Array.isArray(body.sources) && body.sources.length ? body.sources : SOURCE_NAMES;

  try {
    const { jobs, sourceStats } = await searchAllSources(keywords, sources);
    return NextResponse.json({ jobs: jobs.slice(0, 300), sourceStats });
  } catch (err) {
    return NextResponse.json({ error: String(err.message || err) }, { status: 500 });
  }
}
