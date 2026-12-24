import { NextResponse } from 'next/server';
import { readJson } from '../../../lib/guard';
import { assertPublicUrl, safeFetchText } from '../../../lib/safeFetch';
import {
  findEmails,
  rankEmails,
  scoreEmail,
  EXTRACT_SYSTEM_PROMPT,
  parseLlmJson,
} from '../../../lib/emails';
import { stripHtml } from '../../../lib/sources';
import { chatWithFallback } from '../../../lib/llm';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/** Free reader-mode extraction (Jina Reader) first, direct fetch as fallback. */
async function fetchJobPage(input) {
  let url;
  try {
    url = (await assertPublicUrl(input)).href;
  } catch {
    return ''; // private, malformed or unresolvable: ask nobody to fetch it
  }
  for (const target of [`https://r.jina.ai/${url}`, url]) {
    try {
      const text = await safeFetchText(target, { headers: { 'User-Agent': UA } });
      if (text.length > 100) return stripHtml(text).slice(0, 20000);
    } catch {
      /* try next */
    }
  }
  return '';
}

/** Jobs come from the browser: keep only the expected fields, typed and capped. */
function cleanJob(job) {
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  return {
    id: str(job?.id, 300),
    title: str(job?.title, 300),
    company: str(job?.company, 300),
    url: str(job?.url, 2000),
    description: str(job?.description, 12000),
    emails: findEmails(
      (Array.isArray(job?.emails) ? job.emails.slice(0, 20) : []).map((e) => str(e, 254)).join('\n')
    ),
  };
}

async function llmPick({ apiKey, model, job, candidates }) {
  const context = `ROLE: ${job.title}\nCOMPANY: ${job.company}\nEMAILS FOUND IN POSTING: ${JSON.stringify(
    candidates
  )}\n\nPOSTING:\n${(job.description || '').slice(0, 3500)}`;
  const { content: reply, modelUsed, fallbackFrom } = await chatWithFallback({
    apiKey,
    model,
    system: EXTRACT_SYSTEM_PROMPT,
    user: context,
    maxTokens: 300,
  });
  const picked = parseLlmJson(reply);
  const email = (picked.email || '').trim().toLowerCase();
  // The model may only choose from the harvested list — anything else is discarded.
  if (!email || !candidates.map((c) => c.toLowerCase()).includes(email)) {
    return { rejected: true, modelUsed, fallbackFrom };
  }
  return {
    email,
    confidence: ['high', 'medium', 'low'].includes(picked.confidence)
      ? picked.confidence
      : scoreEmail(email, job.company).confidence,
    owner: (picked.owner || '').slice(0, 120),
    reason: (picked.reason || '').slice(0, 200),
    via: 'llm',
    modelUsed,
    fallbackFrom,
  };
}

/**
 * POST /api/extract
 * { jobs: [{id,title,company,url,description,emails}], apiKey?, model?, fetchPages? }
 *
 * Regex-first pipeline; the LLM (if a key is given) only *classifies* addresses
 * that are already in the text. Send jobs in small batches — the client streams
 * batches so nothing hits the serverless time limit.
 */
export async function POST(req) {
  const { body, response } = await readJson(req, { route: 'extract', perMinute: 120 });
  if (response) return response;

  const jobs = Array.isArray(body.jobs) ? body.jobs.slice(0, 8).map(cleanJob) : [];
  const { apiKey, model, fetchPages = true } = body;
  let llmDisabled = !apiKey || !model;
  let llmError = '';
  let llmFallbackNotice = '';

  const results = await Promise.all(
    jobs.map(async (job) => {
      let candidates = job.emails?.length ? job.emails : findEmails(job.description);
      let pageFetched = false;

      if (!candidates.length && fetchPages && job.url) {
        const pageText = await fetchJobPage(job.url);
        pageFetched = true;
        if (pageText) {
          candidates = findEmails(pageText);
          job.description = `${job.description || ''}\n${pageText}`.slice(0, 12000);
        }
      }

      if (!candidates.length) {
        return { id: job.id, contact: null, pageFetched };
      }

      const ranked = rankEmails(candidates, job.company);

      // LLM classification pass (optional, never trusted blindly).
      if (!llmDisabled) {
        try {
          const picked = await llmPick({ apiKey, model, job, candidates });
          if (picked.fallbackFrom) {
            llmFallbackNotice = `"${picked.fallbackFrom}" is unavailable right now — used "${picked.modelUsed}" instead.`;
          }
          if (!picked.rejected) {
            const { rejected, modelUsed, fallbackFrom, ...contact } = picked;
            return { id: job.id, contact: { ...contact, allFound: ranked }, pageFetched };
          }
          // LLM says every candidate is junk → trust it, but still expose what was found.
          return {
            id: job.id,
            contact: null,
            rejectedByLlm: true,
            allFound: ranked,
            pageFetched,
          };
        } catch (err) {
          // Bad key/no credits/every fallback model also failed: use heuristics for the rest.
          if (err.status === 401 || err.status === 402 || err.status === 429) llmDisabled = true;
          llmError = String(err.message || err);
        }
      }

      const best = ranked[0];
      return {
        id: job.id,
        contact: {
          email: best.email,
          confidence: best.confidence,
          owner: '',
          reason: 'heuristic ranking (no LLM)',
          via: 'regex',
          allFound: ranked,
        },
        pageFetched,
      };
    })
  );

  return NextResponse.json({
    results,
    llmError: llmError || undefined,
    llmFallbackNotice: llmFallbackNotice || undefined,
  });
}
