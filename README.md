# JobHunt Web 🎯 — free recruiter-email finder

A single Next.js app (free to run, free to deploy) that:

1. **Searches 5 free job boards** — Himalayas, Remotive, RemoteOK, Arbeitnow, Jobicy — via their
   free public JSON APIs (the same data behind the popular open-source job MCP servers; called
   directly so no extra server processes are needed on Vercel's free tier).
2. **Extracts publicly-posted recruiter emails** with a strict regex + junk blocklist
   (no-reply/tracker/asset/placeholder addresses are dropped) and — if you add an OpenRouter
   key — an LLM classification pass that may only *pick from* addresses already present in the
   posting. **Addresses are never guessed or pattern-built.**
3. **Parses your resume once** (PDF/DOCX/TXT/MD). The result is cached in your browser against
   the file's SHA-256 fingerprint, so re-uploading the same file never re-parses or re-bills.
4. Shows a clean results UI (email · confidence · role · company · description · source link)
   that keeps working even when the LLM or drafting steps fail.
5. **Exports leads to CSV** in the browser, ready for a spreadsheet or your own database.
6. Optionally **drafts outreach emails** (needs your OpenRouter key). Every draft gets a
   zero-setup "Open in Gmail" compose link; with your own Google OAuth credentials it can also
   save a real Gmail draft. **Drafts only — nothing is ever auto-sent.**

## Bring your own key (BYOK)

- The AI features run on **OpenRouter** (openrouter.ai) — create a free account, make an API key.
- Models ending in `:free` cost **nothing** (rate-limited ≈ 20 req/min; the free lineup rotates,
  check openrouter.ai/models). If your OpenRouter account has credits you can pick paid models
  (GPT-4o mini, Claude Haiku, Gemini Flash) for sharper extraction/drafting.
- **No key at all?** Search + regex email extraction still work — only AI classification,
  AI resume structuring, and drafting are disabled.
- Keys and Gmail credentials are saved **only in your browser's localStorage**. They pass through
  the server on the requests that need them, on the way to OpenRouter or Google; the server
  stores nothing.

## Run locally

```bash
cd jobhunt-web
npm install
npm run dev        # http://localhost:3000
```

> WSL2 note: if the project lives under `/mnt/*`, the dev server won't hot-reload file changes
> (drvfs limitation) — restart `npm run dev` after edits, or move the folder into the Linux FS.

## Deploy free on Vercel

```bash
npm i -g vercel
vercel             # from jobhunt-web/ — accept defaults, done
```

or push `jobhunt-web/` to GitHub and "Import Project" at vercel.com. No environment variables
are needed — users bring their own keys through the UI.

## Gmail draft credentials (optional, power users)

1. Google Cloud Console → create project → enable **Gmail API**.
2. OAuth consent screen (External, add yourself as test user) → scope `gmail.compose`.
3. Create an **OAuth Client ID** (Desktop app) → note client id + secret.
4. Get a refresh token once via OAuth playground (developers.google.com/oauthplayground —
   gear icon → "Use your own OAuth credentials").
5. Paste address, client id, secret, and refresh token in Setup → Gmail drafts.

Skip all of this if the "Open in Gmail" compose link is enough (it usually is).

## Architecture

```
app/page.js            wizard UI (Setup → Resume → Preferences → Hunt → Results)
app/api/search         fan-out to 5 free job APIs, dedupe, per-source status
app/api/extract        regex harvest → junk blocklist → heuristic ranking → optional LLM pick
                       (page fetch via free Jina Reader when the posting hides the email)
app/api/parse-resume   PDF (unpdf) / DOCX (mammoth) / TXT → heuristic or LLM-structured profile
app/api/draft          LLM outreach draft + Gmail compose link (+ real Gmail draft with OAuth)
lib/emails.js          strict email regex, blocklists, scoring, LLM prompts
lib/safeFetch.js       fetches visitor-supplied URLs safely (see Security)
lib/guard.js           rate limit and request size limits for every route
lib/csv.js             CSV escaping
lib/sources.js         the 5 job-board API clients
lib/llm.js             minimal OpenRouter client + suggested model list
```

## Security

- **Job pages** (`/api/extract`): only public addresses on ports 80/443. Loopback, private,
  link-local and cloud-metadata addresses are refused, on every redirect and at connection time
  (so DNS rebinding does not help). 10 s and 1 MB limits per page.
- **Every route** has a request size limit and a per-IP limit per minute (search 10, extract 120,
  resume 10, draft 20). Counts are held in memory per server instance, so this slows abuse down
  but is not a hard global quota. It trusts `x-forwarded-for`, which Vercel sets itself.
- The app never connects to a database. An earlier version did, using an address supplied by the
  visitor; that route was removed.

## Tests

```bash
npm test           # builds the app, then runs unit and route tests (no internet needed)
```

## Ethics / scope

Emails are only collected when a recruiter **publicly posts them in the job listing or its
application page**. Freemail addresses are always marked low-confidence. Job data credit:
Himalayas, Remotive, RemoteOK, Arbeitnow, Jobicy (free public APIs — link back when you can).
