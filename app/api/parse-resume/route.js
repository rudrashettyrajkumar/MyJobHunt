import { NextResponse } from 'next/server';
import { chatWithFallback } from '../../../lib/llm';
import { parseLlmJson } from '../../../lib/emails';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const PROFILE_PROMPT = `You turn raw resume text into a compact JSON profile for job applications.
Respond with STRICT JSON only (no markdown): {"name":"","email":"","phone":"","title":"<current/target role>","years":<number or 0>,"skills":["max 12, most marketable first"],"summary":"<2 sentences, third person>","links":["urls found"]}.
Use only facts present in the text. Empty string/array/0 when unknown.`;

function fallbackProfile(text) {
  const email = (text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [''])[0];
  const phone = (text.match(/\+?\d[\d\s().-]{8,16}\d/) || [''])[0];
  const links = [...new Set(text.match(/https?:\/\/[^\s)>\]]+/g) || [])].slice(0, 5);
  const firstLine = text.split('\n').map((l) => l.trim()).filter(Boolean)[0] || '';
  // Resumes usually open with the name; if the first line merged everything
  // together, take the leading alphabetic words (stop at digits/symbols).
  let name = firstLine.length < 60 ? firstLine : '';
  if (!name) {
    const words = firstLine.split(/\s+/);
    const lead = [];
    for (const w of words) {
      if (!/^[A-Za-z.'-]+$/.test(w) || lead.length >= 4) break;
      lead.push(w);
    }
    if (lead.length >= 2) name = lead.join(' ');
  }
  return {
    name,
    email,
    phone: phone.trim(),
    title: '',
    years: 0,
    skills: [],
    summary: '',
    links,
  };
}

/**
 * POST /api/parse-resume — multipart form: file, apiKey?, model?
 * Returns { text, profile, structured } — the client caches this against the
 * file's SHA-256 hash so the same resume is never re-parsed (or re-billed).
 */
export async function POST(req) {
  let form;
  try {
    form = await req.formData();
  } catch {
    return NextResponse.json({ error: 'Expected multipart form data' }, { status: 400 });
  }
  const file = form.get('file');
  if (!file || typeof file.arrayBuffer !== 'function') {
    return NextResponse.json({ error: 'No file uploaded' }, { status: 400 });
  }
  if (file.size > 8 * 1024 * 1024) {
    return NextResponse.json({ error: 'File too large (max 8 MB)' }, { status: 400 });
  }

  const name = (file.name || '').toLowerCase();
  const buf = Buffer.from(await file.arrayBuffer());
  let text = '';
  try {
    if (name.endsWith('.pdf') || file.type === 'application/pdf') {
      const { extractText } = await import('unpdf');
      const res = await extractText(new Uint8Array(buf), { mergePages: true });
      text = typeof res.text === 'string' ? res.text : (res.text || []).join('\n');
    } else if (name.endsWith('.docx')) {
      const mammoth = (await import('mammoth')).default;
      const res = await mammoth.extractRawText({ buffer: buf });
      text = res.value || '';
    } else if (name.endsWith('.txt') || name.endsWith('.md') || file.type.startsWith('text/')) {
      text = buf.toString('utf8');
    } else {
      return NextResponse.json(
        { error: 'Unsupported file type — upload PDF, DOCX, TXT or MD' },
        { status: 400 }
      );
    }
  } catch (err) {
    return NextResponse.json(
      { error: `Could not read the file: ${String(err.message || err)}` },
      { status: 422 }
    );
  }

  text = text.replace(/\u0000/g, '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  // PDF text layers often break emails with stray spaces ("name@gm ail.com") — rejoin them.
  text = text
    .replace(/([A-Za-z0-9._%+-])\s+@\s*/g, '$1@')
    .replace(/@\s+([A-Za-z0-9])/g, '@$1')
    .replace(/@([A-Za-z0-9-]+)\s+([A-Za-z0-9-]+\.[A-Za-z]{2,})/g, '@$1$2')
    .replace(/@([A-Za-z0-9.-]+)\s+\.([A-Za-z]{2,})/g, '@$1.$2');
  if (text.length < 40) {
    return NextResponse.json(
      { error: 'The file produced almost no text — is it a scanned image PDF?' },
      { status: 422 }
    );
  }

  const apiKey = form.get('apiKey');
  const model = form.get('model');
  let profile = fallbackProfile(text);
  let structured = false;
  let llmError;
  let llmFallbackNotice;
  if (apiKey && model) {
    try {
      const { content: reply, modelUsed, fallbackFrom } = await chatWithFallback({
        apiKey,
        model,
        system: PROFILE_PROMPT,
        user: text.slice(0, 9000),
        maxTokens: 500,
      });
      if (fallbackFrom) {
        llmFallbackNotice = `"${fallbackFrom}" is unavailable right now — used "${modelUsed}" instead.`;
      }
      const parsed = parseLlmJson(reply);
      if (parsed && (parsed.name || parsed.skills?.length || parsed.summary)) {
        profile = { ...profile, ...parsed };
        structured = true;
      }
    } catch (err) {
      llmError = String(err.message || err); // fall back to heuristic profile
    }
  }

  return NextResponse.json({
    text: text.slice(0, 15000),
    profile,
    structured,
    llmError,
    llmFallbackNotice,
  });
}
