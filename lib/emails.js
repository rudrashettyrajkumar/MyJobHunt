/**
 * Strict email harvesting + validation.
 *
 * Philosophy: only surface addresses that are ALREADY publicly printed in a job
 * posting. Never guess or pattern-build. Aggressively drop machine/asset/fake
 * addresses so the user's outreach list stays clean.
 */

// Strict RFC-ish regex: local part can't start/end with punctuation, domain
// labels can't start/end with "-", TLD must be 2-24 alphabetic chars.
const EMAIL_RE =
  /\b[A-Za-z0-9](?:[A-Za-z0-9._%+-]{0,62}[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,24}\b/g;

// Local parts that are never a hiring contact.
const BAD_LOCALS = new Set([
  'noreply', 'no-reply', 'no_reply', 'donotreply', 'do-not-reply', 'do_not_reply',
  'notreply', 'reply', 'unsubscribe', 'mailer-daemon', 'postmaster', 'bounce',
  'bounces', 'abuse', 'spam', 'privacy', 'legal', 'dmca', 'security', 'webmaster',
  'notifications', 'notification', 'alert', 'alerts', 'newsletter', 'news',
  'marketing', 'sales', 'billing', 'accounts', 'invoice', 'root', 'admin@localhost',
  'example', 'test', 'user', 'username', 'email', 'yourname', 'name', 'someone',
  'firstname.lastname', 'john.doe', 'jane.doe', 'you', 'me', 'myemail',
]);

// Placeholder / infrastructure / tracker domains that never belong to a recruiter.
const BAD_DOMAINS = [
  'example.com', 'example.org', 'example.net', 'example.co', 'email.com',
  'test.com', 'testing.com', 'domain.com', 'yourdomain.com', 'yourcompany.com',
  'company.com', 'mycompany.com', 'acme.com', 'website.com', 'mysite.com',
  'site.com', 'sample.com', 'mail.com', 'change.me', 'localhost',
  'sentry.io', 'sentry-next.wixpress.com', 'wixpress.com', 'sentry.wixpress.com',
  'godaddy.com', 'cloudflare.com', 'amazonses.com', 'sendgrid.net', 'mailgun.org',
  'mandrillapp.com', 'sparkpostmail.com', 'mailchimp.com', 'hubspot.com',
  'greenhouse-mail.io', 'us.greenhouse-mail.io',
  '2x.png', 'w3.org', 'schema.org', 'placeholder.com',
];

// Asset-looking "emails" (image names caught by loose regexes, e.g. logo@2x.png).
const ASSET_EXT = /\.(png|jpe?g|gif|svg|webp|ico|css|js|mjs|json|pdf|woff2?)$/i;

// Free-mail providers: allowed (recruiters do use them) but always low confidence.
const FREEMAIL = new Set([
  'gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com',
  'yahoo.com', 'ymail.com', 'icloud.com', 'me.com', 'aol.com', 'proton.me',
  'protonmail.com', 'gmx.com', 'gmx.de', 'web.de', 'mail.ru', 'zoho.com',
]);

// Locals that strongly signal a hiring inbox.
const HIRING_LOCALS =
  /^(careers?|jobs?|hiring|talent|recruit(ing|ment|er)?|hr|people(ops)?|apply|applications?|joinus|join|work|cv|resumes?|vacancy|vacancies|staffing)/i;

function looksLikeHash(local) {
  // 20+ chars of hex / base64-ish with no separators => tracker id, not a person
  return /^[a-f0-9]{20,}$/i.test(local) || /^[A-Za-z0-9+/=]{28,}$/.test(local);
}

/** Extract every plausible, non-fake email from a blob of text. */
export function findEmails(text) {
  if (!text) return [];
  const out = new Set();
  const matches = text.match(EMAIL_RE) || [];
  for (const raw of matches) {
    const email = raw.toLowerCase();
    const [local, domain] = email.split('@');
    if (!local || !domain) continue;
    if (ASSET_EXT.test(email)) continue;
    if (BAD_LOCALS.has(local)) continue;
    if (local.startsWith('noreply') || local.startsWith('no-reply') || local.startsWith('donotreply')) continue;
    if (BAD_DOMAINS.some((d) => domain === d || domain.endsWith('.' + d))) continue;
    if (looksLikeHash(local)) continue;
    if (/^\d+$/.test(local)) continue;              // purely numeric local
    if (/^v?\d+(\.\d+)+$/.test(local)) continue;    // version strings like 1.2.3@...
    if (domain.split('.').length > 5) continue;     // absurdly deep subdomain = tracker
    out.add(email);
  }
  return [...out];
}

/** Heuristic confidence + ranking, independent of any LLM. */
export function scoreEmail(email, company = '') {
  const [local, domain] = email.split('@');
  const companySlug = (company || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const domainRoot = domain.split('.').slice(0, -1).join('').replace(/[^a-z0-9]/g, '');
  const onCompanyDomain =
    companySlug.length >= 3 &&
    (domainRoot.includes(companySlug) || companySlug.includes(domainRoot));

  // Free-mail is always low confidence, even with a hiring-style local part —
  // anyone can register recruiter.jane@gmail.com.
  if (FREEMAIL.has(domain)) return { confidence: 'low', score: 30 };
  if (HIRING_LOCALS.test(local) && onCompanyDomain) return { confidence: 'high', score: 100 };
  if (HIRING_LOCALS.test(local)) return { confidence: 'high', score: 90 };
  if (onCompanyDomain) return { confidence: 'medium', score: 70 };
  return { confidence: 'medium', score: 50 };
}

/** Rank a candidate list best-first. */
export function rankEmails(emails, company = '') {
  return [...emails]
    .map((e) => ({ email: e, ...scoreEmail(e, company) }))
    .sort((a, b) => b.score - a.score);
}

/**
 * System prompt for the LLM pass. The model may ONLY pick from the harvested
 * list — inventing an address is impossible by construction, and we re-verify
 * its answer against the list afterwards anyway.
 */
export const EXTRACT_SYSTEM_PROMPT = `You classify recruiter contact emails found in job postings.
You are given a job posting and a list of email addresses that were literally present in it.
Rules:
1. Pick the single BEST address for applying, ONLY from the provided list. Never invent, complete, or "fix" an address.
2. high confidence = a named recruiter, or careers@/jobs@/hiring@/talent@/hr@ style inbox at the hiring company's own domain, clearly presented as the application channel.
3. medium = plausible company inbox but ambiguous purpose.
4. low = free-mail (gmail/outlook/yahoo) or unclear ownership.
5. If EVERY listed address is junk (support desk, unsubscribe, unrelated third party, tracking artifact), return an empty email.
Respond with STRICT JSON only, no markdown fences:
{"email": "<one from the list or empty string>", "confidence": "high|medium|low", "owner": "<recruiter name or team, or empty>", "reason": "<max 15 words>"}`;

/** Parse the (hopefully) strict-JSON LLM reply defensively. */
export function parseLlmJson(text) {
  if (!text) return {};
  let t = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch {}
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { return JSON.parse(m[0]); } catch {} }
  return {};
}
