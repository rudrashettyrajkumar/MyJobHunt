/**
 * Free, no-API-key job sources (the same public APIs that power the popular
 * open-source job MCP servers — called directly so this runs on Vercel's free
 * tier with zero extra infrastructure).
 *
 *   himalayas  — https://himalayas.app/jobs/api        (credit + link back per their terms)
 *   remotive   — https://remotive.com/api/remote-jobs
 *   remoteok   — https://remoteok.com/api
 *   arbeitnow  — https://www.arbeitnow.com/api/job-board-api
 *   jobicy     — https://jobicy.com/api/v2/remote-jobs
 */
import { findEmails } from './emails.js';

// Honest UA — some boards (e.g. Himalayas) 403 spoofed browser strings from non-browsers.
const UA = 'Mozilla/5.0 (compatible; JobHuntWeb/1.0)';

/** Remove <tag>…</tag> blocks in one pass (a lazy regex is quadratic on hostile pages). */
function dropBlocks(html, tag) {
  const lower = html.toLowerCase();
  let out = '';
  let pos = 0;
  for (;;) {
    const start = lower.indexOf(`<${tag}`, pos);
    if (start === -1) return out + html.slice(pos);
    out += `${html.slice(pos, start)} `;
    const end = lower.indexOf(`</${tag}>`, start);
    if (end === -1) return out;
    pos = end + tag.length + 3;
  }
}

function httpUrl(value) {
  return /^https?:\/\//i.test(value || '') ? value : '';
}

export function stripHtml(html = '') {
  return dropBlocks(dropBlocks(html, 'style'), 'script')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^<>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function getJson(url, timeoutMs = 12000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: ctrl.signal,
      cache: 'no-store',
    });
    if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

function makeJob({ title, company, location, salary, url, description, source, postedAt }) {
  const desc = stripHtml(description || '').slice(0, 12000);
  return {
    id: `${source}:${(company || '').toLowerCase()}:${(title || '').toLowerCase()}`.slice(0, 200),
    title: (title || '').trim(),
    company: (company || '').trim(),
    location: (location || 'Remote').toString().trim(),
    salary: (salary || '').toString().trim(),
    url: httpUrl(url),
    description: desc,
    source,
    postedAt: postedAt || '',
    emails: findEmails(desc),
  };
}

function matchesQuery(job, keywords) {
  if (!keywords.length) return true;
  const hay = `${job.title} ${job.description}`.toLowerCase();
  return keywords.some((k) => hay.includes(k.toLowerCase()));
}

async function himalayas(keywords) {
  // The API has no server-side keyword filter — pull the latest batch, filter locally.
  const data = await getJson('https://himalayas.app/jobs/api?limit=100');
  const list = Array.isArray(data) ? data : data?.jobs || data?.data || [];
  return list
    .map((j) =>
      makeJob({
          title: j.title,
          company: j.companyName,
          location: Array.isArray(j.locationRestrictions)
            ? j.locationRestrictions.join(', ') || 'Worldwide'
            : 'Worldwide',
          salary:
            j.minSalary || j.maxSalary
              ? `${j.currency || ''} ${j.minSalary || '?'}–${j.maxSalary || '?'}`.trim()
              : '',
          url: j.applicationLink || j.guid,
          description: j.description || j.excerpt,
          source: 'himalayas',
          postedAt: j.pubDate ? String(j.pubDate) : '',
        })
    )
    .filter((job) => matchesQuery(job, keywords));
}

async function remotive(keywords) {
  const jobs = [];
  for (const kw of keywords.slice(0, 2)) {
    const data = await getJson(
      `https://remotive.com/api/remote-jobs?search=${encodeURIComponent(kw)}&limit=40`
    ).catch(() => null);
    for (const j of data?.jobs || []) {
      jobs.push(
        makeJob({
          title: j.title,
          company: j.company_name,
          location: j.candidate_required_location,
          salary: j.salary,
          url: j.url,
          description: j.description,
          source: 'remotive',
          postedAt: j.publication_date,
        })
      );
    }
  }
  return jobs;
}

async function remoteok(keywords) {
  const data = await getJson('https://remoteok.com/api').catch(() => null);
  const list = Array.isArray(data) ? data.slice(1) : []; // element 0 is the legal notice
  return list
    .map((j) =>
      makeJob({
        title: j.position,
        company: j.company,
        location: j.location || 'Remote',
        salary:
          j.salary_min || j.salary_max ? `$${j.salary_min || '?'}–$${j.salary_max || '?'}` : '',
        url: j.url,
        description: j.description,
        source: 'remoteok',
        postedAt: j.date,
      })
    )
    .filter((job) => matchesQuery(job, keywords));
}

async function arbeitnow(keywords) {
  const data = await getJson('https://www.arbeitnow.com/api/job-board-api').catch(() => null);
  return (data?.data || [])
    .map((j) =>
      makeJob({
        title: j.title,
        company: j.company_name,
        location: `${j.location || ''}${j.remote ? ' (Remote)' : ''}`.trim() || 'Remote',
        salary: '',
        url: j.url,
        description: j.description,
        source: 'arbeitnow',
        postedAt: j.created_at ? new Date(j.created_at * 1000).toISOString() : '',
      })
    )
    .filter((job) => matchesQuery(job, keywords));
}

async function jobicy(keywords) {
  const jobs = [];
  for (const kw of keywords.slice(0, 2)) {
    const data = await getJson(
      `https://jobicy.com/api/v2/remote-jobs?count=40&tag=${encodeURIComponent(kw)}`
    ).catch(() => null);
    for (const j of data?.jobs || []) {
      jobs.push(
        makeJob({
          title: j.jobTitle,
          company: j.companyName,
          location: j.jobGeo,
          salary:
            j.annualSalaryMin || j.annualSalaryMax
              ? `${j.salaryCurrency || ''} ${j.annualSalaryMin || '?'}–${j.annualSalaryMax || '?'}`.trim()
              : '',
          url: j.url,
          description: j.jobDescription || j.jobExcerpt,
          source: 'jobicy',
          postedAt: j.pubDate,
        })
      );
    }
  }
  return jobs;
}

const SOURCES = { himalayas, remotive, remoteok, arbeitnow, jobicy };
export const SOURCE_NAMES = Object.keys(SOURCES);

/**
 * Fan out to all enabled sources in parallel; tolerate individual failures.
 * Returns { jobs, sourceStats } — jobs deduped by company+title.
 */
export async function searchAllSources(keywords, enabled = SOURCE_NAMES) {
  const kws = (keywords || []).map((k) => k.trim()).filter(Boolean);
  const active = SOURCE_NAMES.filter((n) => enabled.includes(n));
  const settled = await Promise.allSettled(active.map((n) => SOURCES[n](kws)));

  const sourceStats = {};
  const seen = new Set();
  const jobs = [];
  settled.forEach((res, i) => {
    const name = active[i];
    if (res.status === 'fulfilled') {
      sourceStats[name] = { ok: true, count: res.value.length };
      for (const job of res.value) {
        if (!job.title || seen.has(job.id)) continue;
        seen.add(job.id);
        jobs.push(job);
      }
    } else {
      sourceStats[name] = { ok: false, error: String(res.reason?.message || res.reason) };
    }
  });

  // Jobs that already expose an email in the posting float to the top.
  jobs.sort((a, b) => b.emails.length - a.emails.length);
  return { jobs, sourceStats };
}
