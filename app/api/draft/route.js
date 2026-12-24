import { NextResponse } from 'next/server';
import { readJson } from '../../../lib/guard';
import { chatWithFallback } from '../../../lib/llm';
import { parseLlmJson } from '../../../lib/emails';

export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const DRAFT_PROMPT = `You write short, sincere cold emails to recruiters for a job application.
Rules: 120-170 words. No buzzword soup, no "I hope this finds you well", no fake claims —
use only facts from the candidate profile. Reference the specific role and company.
End with a simple call to action and the candidate's name.
Respond with STRICT JSON only: {"subject":"<max 70 chars>","body":"<plain text, \\n for newlines>"}`;

function b64url(str) {
  return Buffer.from(str).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Job text reaches the model, so its reply must not be able to add mail headers. */
function headerValue(value) {
  return String(value).replace(/[\r\n]+/g, ' ').trim();
}

/** Create a real Gmail draft using the user's own OAuth app credentials. */
async function createGmailDraft({ clientId, clientSecret, refreshToken }, to, subject, body, from) {
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const token = await tokenRes.json();
  if (!tokenRes.ok || !token.access_token) {
    throw new Error(token.error_description || token.error || 'Google OAuth token exchange failed');
  }

  const mime = [
    `From: ${headerValue(from)}`,
    `To: ${headerValue(to)}`,
    `Subject: ${headerValue(subject)}`,
    'Content-Type: text/plain; charset="UTF-8"',
    '',
    body,
  ].join('\r\n');

  const draftRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/drafts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ message: { raw: b64url(mime) } }),
  });
  const draft = await draftRes.json();
  if (!draftRes.ok) throw new Error(draft?.error?.message || 'Gmail draft creation failed');
  return draft.id;
}

/**
 * POST /api/draft
 * { contact: {email, company, role}, profile, apiKey, model, gmail?: {address, clientId, clientSecret, refreshToken} }
 *
 * Always returns the generated text + a zero-setup Gmail compose link.
 * If full Gmail OAuth credentials are supplied, also saves a real draft.
 * Drafts are never sent automatically.
 */
export async function POST(req) {
  const { body, response } = await readJson(req, { route: 'draft', perMinute: 20 });
  if (response) return response;
  const { profile, apiKey, model, gmail } = body;
  const contact = Object.fromEntries(
    ['email', 'company', 'role', 'recruiter', 'description'].map((k) => [
      k,
      typeof body.contact?.[k] === 'string' ? body.contact[k] : '',
    ])
  );
  if (!contact.email) return NextResponse.json({ error: 'No contact email' }, { status: 400 });
  if (!apiKey || !model) {
    return NextResponse.json(
      { error: 'Drafting needs an OpenRouter API key and model (set them in Setup)' },
      { status: 400 }
    );
  }

  const user = `CANDIDATE PROFILE:\n${JSON.stringify(profile || {}, null, 2).slice(0, 6000)}\n\nTARGET:\nrole: ${
    contact.role || 'the open role'
  }\ncompany: ${contact.company || ''}\nrecruiter: ${contact.recruiter || 'Hiring team'}\n\nJOB POSTING EXCERPT:\n${(
    contact.description || ''
  ).slice(0, 2500)}`;

  let subject, text, llmFallbackNotice;
  try {
    const { content: reply, modelUsed, fallbackFrom } = await chatWithFallback({
      apiKey, model, system: DRAFT_PROMPT, user, maxTokens: 500, temperature: 0.4,
    });
    if (fallbackFrom) {
      llmFallbackNotice = `"${fallbackFrom}" is unavailable right now — used "${modelUsed}" instead.`;
    }
    const parsed = parseLlmJson(reply);
    subject = String(parsed.subject || `Application: ${contact.role || 'open role'}`).slice(0, 120);
    text = String(parsed.body || reply);
  } catch (err) {
    return NextResponse.json({ error: `LLM draft failed: ${String(err.message || err)}` }, { status: 502 });
  }

  const composeUrl =
    'https://mail.google.com/mail/?view=cm&fs=1' +
    `&to=${encodeURIComponent(contact.email)}` +
    `&su=${encodeURIComponent(subject)}` +
    `&body=${encodeURIComponent(text)}`;

  let gmailDraftId = null;
  let gmailError;
  if (gmail?.clientId && gmail?.clientSecret && gmail?.refreshToken && gmail?.address) {
    try {
      gmailDraftId = await createGmailDraft(gmail, contact.email, subject, text, gmail.address);
    } catch (err) {
      gmailError = String(err.message || err); // compose link still works
    }
  }

  return NextResponse.json({ subject, body: text, composeUrl, gmailDraftId, gmailError, llmFallbackNotice });
}
