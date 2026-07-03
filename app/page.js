'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SUGGESTED_MODELS, DEFAULT_FREE_MODEL } from '../lib/llm';

/* ── constants ─────────────────────────────────────────────────────────── */

const SOURCES = [
  { id: 'himalayas', label: 'Himalayas' },
  { id: 'remotive', label: 'Remotive' },
  { id: 'remoteok', label: 'RemoteOK' },
  { id: 'arbeitnow', label: 'Arbeitnow' },
  { id: 'jobicy', label: 'Jobicy' },
];

const STEPS = ['Setup', 'Resume', 'Preferences', 'Hunt', 'Results'];
const LS = {
  settings: 'jobhunt.settings.v1',
  prefs: 'jobhunt.prefs.v1',
  resumeMeta: 'jobhunt.resume.meta.v1',
  resumeCachePrefix: 'jobhunt.resume.cache.',
};

/* ── small helpers ─────────────────────────────────────────────────────── */

async function sha256Hex(buf) {
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function loadLs(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveLs(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function csvEscape(v = '') {
  const s = String(v).replace(/"/g, '""');
  return /[",\n]/.test(s) ? `"${s}"` : s;
}

/* ── page ──────────────────────────────────────────────────────────────── */

export default function Page() {
  const [step, setStep] = useState(0);
  const [hydrated, setHydrated] = useState(false);

  // Setup
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState(DEFAULT_FREE_MODEL);
  const [customModel, setCustomModel] = useState('');
  const [dbUrl, setDbUrl] = useState('');
  const [dbStatus, setDbStatus] = useState(null); // {ok, msg}
  const [dbTesting, setDbTesting] = useState(false);
  const [gmail, setGmail] = useState({ address: '', clientId: '', clientSecret: '', refreshToken: '' });

  // Resume
  const [resume, setResume] = useState(null); // {hash, fileName, text, profile, structured, fromCache}
  const [parsing, setParsing] = useState(false);
  const [parseError, setParseError] = useState('');
  const [drag, setDrag] = useState(false);
  const fileRef = useRef(null);

  // Preferences (the "form")
  const [profile, setProfile] = useState({ name: '', email: '', phone: '', title: '', years: 0, skills: [], summary: '', links: [] });
  const [keywords, setKeywords] = useState(['AI engineer']);
  const [kwInput, setKwInput] = useState('');
  const [enabledSources, setEnabledSources] = useState(SOURCES.map((s) => s.id));

  // Hunt
  const [hunting, setHunting] = useState(false);
  const [huntPhase, setHuntPhase] = useState('');
  const [huntProgress, setHuntProgress] = useState(0);
  const [huntError, setHuntError] = useState('');
  const [sourceStats, setSourceStats] = useState(null);
  const [llmNotice, setLlmNotice] = useState('');
  const stopRef = useRef(false);

  // Results
  const [jobs, setJobs] = useState([]);
  const [leads, setLeads] = useState([]); // jobs with a confirmed contact
  const [saveStatus, setSaveStatus] = useState(null);
  const [saving, setSaving] = useState(false);
  const [draftModal, setDraftModal] = useState(null); // {lead, loading, subject, body, composeUrl, gmailDraftId, error}
  const [copied, setCopied] = useState('');

  const effectiveModel = customModel.trim() || model;

  /* hydrate persisted state */
  useEffect(() => {
    const s = loadLs(LS.settings, {});
    if (s.apiKey) setApiKey(s.apiKey);
    if (s.model) setModel(s.model);
    if (s.customModel) setCustomModel(s.customModel);
    if (s.dbUrl) setDbUrl(s.dbUrl);
    if (s.gmail) setGmail((g) => ({ ...g, ...s.gmail }));
    const p = loadLs(LS.prefs, {});
    if (p.profile) setProfile((pr) => ({ ...pr, ...p.profile }));
    if (p.keywords?.length) setKeywords(p.keywords);
    if (p.enabledSources?.length) setEnabledSources(p.enabledSources);
    const meta = loadLs(LS.resumeMeta, null);
    if (meta?.hash) {
      const cached = loadLs(LS.resumeCachePrefix + meta.hash, null);
      if (cached) setResume({ ...cached, fromCache: true });
    }
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    saveLs(LS.settings, { apiKey, model, customModel, dbUrl, gmail });
  }, [hydrated, apiKey, model, customModel, dbUrl, gmail]);

  useEffect(() => {
    if (!hydrated) return;
    saveLs(LS.prefs, { profile, keywords, enabledSources });
  }, [hydrated, profile, keywords, enabledSources]);

  /* ── resume upload + hash cache ── */
  const handleFile = useCallback(
    async (file) => {
      if (!file) return;
      setParseError('');
      setParsing(true);
      try {
        const buf = await file.arrayBuffer();
        const hash = await sha256Hex(buf);

        const cached = loadLs(LS.resumeCachePrefix + hash, null);
        if (cached) {
          setResume({ ...cached, fromCache: true });
          saveLs(LS.resumeMeta, { hash, fileName: file.name });
          if (cached.profile) setProfile((p) => ({ ...p, ...cached.profile }));
          setParsing(false);
          return;
        }

        const fd = new FormData();
        fd.append('file', file);
        if (apiKey) {
          fd.append('apiKey', apiKey);
          fd.append('model', effectiveModel);
        }
        const r = await fetch('/api/parse-resume', { method: 'POST', body: fd });
        const data = await r.json();
        if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);

        const entry = {
          hash,
          fileName: file.name,
          text: data.text,
          profile: data.profile,
          structured: data.structured,
          parsedAt: new Date().toISOString(),
        };
        saveLs(LS.resumeCachePrefix + hash, entry);
        saveLs(LS.resumeMeta, { hash, fileName: file.name });
        setResume({
          ...entry,
          fromCache: false,
          llmError: data.llmError,
          llmFallbackNotice: data.llmFallbackNotice,
        });
        if (data.profile) setProfile((p) => ({ ...p, ...data.profile }));
      } catch (err) {
        setParseError(String(err.message || err));
      } finally {
        setParsing(false);
      }
    },
    [apiKey, effectiveModel]
  );

  /* ── the hunt ── */
  const startHunt = useCallback(async () => {
    setHunting(true);
    setHuntError('');
    setLlmNotice('');
    setSourceStats(null);
    setJobs([]);
    setLeads([]);
    setSaveStatus(null);
    setHuntProgress(0);
    stopRef.current = false;
    setStep(3);

    try {
      /* 1 — search all free job boards */
      setHuntPhase('Searching 5 free job boards…');
      const kws = keywords.length ? keywords : [profile.title || 'software engineer'];
      const r = await fetch('/api/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keywords: kws, sources: enabledSources }),
      });
      const data = await r.json();
      if (!r.ok) throw new Error(data.error || `Search failed (HTTP ${r.status})`);
      setSourceStats(data.sourceStats);
      const found = data.jobs || [];
      setJobs(found);
      if (!found.length) {
        setHuntPhase('');
        setHuntError('No jobs matched your keywords. Try broader keywords or more sources.');
        return;
      }

      /* 2 — extract emails in small streamed batches */
      const withEmail = found.filter((j) => j.emails?.length);
      const withoutEmail = found.filter((j) => !j.emails?.length).slice(0, 60); // page-fetch cap
      const queue = [...withEmail, ...withoutEmail];
      const BATCH = 6;
      let done = 0;
      const collected = [];

      for (let i = 0; i < queue.length; i += BATCH) {
        if (stopRef.current) break;
        const batch = queue.slice(i, i + BATCH);
        setHuntPhase(
          `Extracting recruiter emails… ${Math.min(i + BATCH, queue.length)}/${queue.length} postings scanned · ${collected.length} found`
        );
        try {
          const er = await fetch('/api/extract', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jobs: batch.map((j) => ({
                id: j.id, title: j.title, company: j.company, url: j.url,
                description: j.description, emails: j.emails,
              })),
              apiKey: apiKey || undefined,
              model: apiKey ? effectiveModel : undefined,
            }),
          });
          const ed = await er.json();
          if (ed.llmError) setLlmNotice(`LLM issue (fell back to smart heuristics): ${ed.llmError}`);
          else if (ed.llmFallbackNotice) setLlmNotice(ed.llmFallbackNotice);
          for (const res of ed.results || []) {
            if (!res.contact?.email) continue;
            const job = batch.find((j) => j.id === res.id);
            if (!job) continue;
            collected.push({ ...job, contact: res.contact });
          }
          setLeads([...collected]);
        } catch {
          /* one bad batch never kills the hunt */
        }
        done = Math.min(i + BATCH, queue.length);
        setHuntProgress(Math.round((done / queue.length) * 100));
      }

      setHuntPhase('');
      setStep(4);
    } catch (err) {
      setHuntError(String(err.message || err));
      setHuntPhase('');
      if (jobs.length || leads.length) setStep(4);
    } finally {
      setHunting(false);
    }
  }, [keywords, profile.title, enabledSources, apiKey, effectiveModel]); // eslint-disable-line

  /* ── db save ── */
  const testDb = useCallback(async () => {
    setDbTesting(true);
    setDbStatus(null);
    try {
      const r = await fetch('/api/db', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dbUrl, action: 'test' }),
      });
      const d = await r.json();
      setDbStatus(r.ok ? { ok: true, msg: `Connected — table "${d.table}" is ready.` } : { ok: false, msg: d.error });
    } catch (err) {
      setDbStatus({ ok: false, msg: String(err.message || err) });
    } finally {
      setDbTesting(false);
    }
  }, [dbUrl]);

  const saveToDb = useCallback(async () => {
    setSaving(true);
    setSaveStatus(null);
    try {
      const r = await fetch('/api/db', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dbUrl,
          action: 'save',
          leads: leads.map((l) => ({
            email: l.contact.email,
            recruiter: l.contact.owner || null,
            role: l.title,
            company: l.company,
            location: l.location,
            salary: l.salary,
            source: l.source,
            sourceUrl: l.url,
            confidence: l.contact.confidence,
            description: l.description?.slice(0, 5000),
          })),
        }),
      });
      const d = await r.json();
      setSaveStatus(
        r.ok
          ? { ok: true, msg: `Saved ${d.saved} new lead(s) to "${d.table}" (${d.total - d.saved} were already there).` }
          : { ok: false, msg: d.error }
      );
    } catch (err) {
      setSaveStatus({ ok: false, msg: String(err.message || err) });
    } finally {
      setSaving(false);
    }
  }, [dbUrl, leads]);

  /* ── drafting ── */
  const generateDraft = useCallback(
    async (lead) => {
      setDraftModal({ lead, loading: true });
      try {
        const r = await fetch('/api/draft', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contact: {
              email: lead.contact.email,
              company: lead.company,
              role: lead.title,
              recruiter: lead.contact.owner,
              description: lead.description,
            },
            profile,
            apiKey,
            model: effectiveModel,
            gmail: gmail.clientId && gmail.refreshToken ? gmail : undefined,
          }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        setDraftModal({ lead, loading: false, ...d });
      } catch (err) {
        setDraftModal({ lead, loading: false, error: String(err.message || err) });
      }
    },
    [profile, apiKey, effectiveModel, gmail]
  );

  /* ── misc ── */
  const copy = useCallback((text, tag) => {
    navigator.clipboard?.writeText(text).then(() => {
      setCopied(tag);
      setTimeout(() => setCopied(''), 1500);
    });
  }, []);

  const exportCsv = useCallback(() => {
    const header = 'email,recruiter,role,company,location,salary,source,confidence,url\n';
    const rows = leads
      .map((l) =>
        [
          l.contact.email, l.contact.owner || '', l.title, l.company, l.location,
          l.salary, l.source, l.contact.confidence, l.url,
        ].map(csvEscape).join(',')
      )
      .join('\n');
    const blob = new Blob([header + rows], { type: 'text/csv' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `jobhunt-leads-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [leads]);

  const addKeyword = () => {
    const k = kwInput.trim();
    if (k && !keywords.includes(k) && keywords.length < 5) setKeywords([...keywords, k]);
    setKwInput('');
  };

  const highCount = useMemo(() => leads.filter((l) => l.contact.confidence === 'high').length, [leads]);

  const stepDone = [
    Boolean(apiKey),
    Boolean(resume),
    keywords.length > 0 && Boolean(profile.name || profile.title),
    leads.length > 0 || jobs.length > 0,
    leads.length > 0,
  ];

  /* ── render ── */
  return (
    <div className="wrap">
      <header className="hero">
        <h1>JobHunt</h1>
        <p>
          Search free job boards → extract <b>publicly-posted recruiter emails</b> → apply.
          100% free stack · your keys stay in your browser · drafts are never auto-sent.
        </p>
      </header>

      <nav className="steps">
        {STEPS.map((s, i) => (
          <button key={s} className={`step ${step === i ? 'active' : ''} ${stepDone[i] ? 'done' : ''}`} onClick={() => setStep(i)}>
            <span className="n">{stepDone[i] ? '✓' : i + 1}</span> {s}
          </button>
        ))}
      </nav>

      {/* ── STEP 0 · SETUP ── */}
      {step === 0 && (
        <section className="card">
          <h2>1 · Setup — bring your own (free) AI key</h2>
          <p className="sub">Everything below stays in your browser's localStorage. Nothing is stored on any server.</p>

          <div className="info">
            <b>How the AI part works:</b> this app uses <b>OpenRouter</b> (openrouter.ai) — one key for hundreds of
            models. Create a free account, generate a key, and use any model ending in <code>:free</code> at zero cost
            (rate-limited to roughly 20 requests/min). If you've added credits to OpenRouter, you can pick paid models
            like <b>GPT-4o mini</b> for sharper extraction and drafting. <b>No key at all?</b> The hunt still works —
            emails are then extracted with strict pattern-matching heuristics only (no AI classification, no drafts).
            Free model ids get retired without notice — if your chosen one is unavailable, the app automatically
            retries with another live free model and tells you which one it used.
          </div>

          <label className="field">
            OpenRouter API key <span className="req">(recommended)</span>
            <input type="password" placeholder="sk-or-v1-…" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          </label>

          <div className="row">
            <label className="field">
              Model
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                <optgroup label="Free models (need key, cost nothing)">
                  {SUGGESTED_MODELS.filter((m) => m.free).map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </optgroup>
                <optgroup label="Paid models (need OpenRouter credits)">
                  {SUGGESTED_MODELS.filter((m) => !m.free).map((m) => (
                    <option key={m.id} value={m.id}>{m.label}</option>
                  ))}
                </optgroup>
              </select>
            </label>
            <label className="field">
              …or any custom OpenRouter model id (free ids rotate — check openrouter.ai/models)
              <input type="text" placeholder="e.g. moonshotai/kimi-k2:free" value={customModel} onChange={(e) => setCustomModel(e.target.value)} />
            </label>
          </div>

          <details className="adv">
            <summary>Optional · Save leads to your own Postgres database</summary>
            <div className="info" style={{ marginTop: 10 }}>
              Paste any Postgres URL (free options: Neon, Supabase). The table <code>jobhunt_leads</code> and its
              columns are created automatically — nothing else is touched.
            </div>
            <label className="field">
              Database URL
              <input type="password" placeholder="postgresql://user:pass@host/db" value={dbUrl} onChange={(e) => setDbUrl(e.target.value)} />
            </label>
            <button className="btn ghost small" disabled={!dbUrl || dbTesting} onClick={testDb}>
              {dbTesting ? <span className="spin" /> : 'Test connection'}
            </button>
            {dbStatus && <div className={`info ${dbStatus.ok ? 'ok' : 'err'}`} style={{ marginTop: 10 }}>{dbStatus.msg}</div>}
          </details>

          <details className="adv">
            <summary>Optional · Gmail draft credentials (only if you want real Gmail drafts)</summary>
            <div className="info" style={{ marginTop: 10 }}>
              <b>Not required.</b> Without this you still get a one-click "Open in Gmail" compose link for every
              draft. To save drafts directly into your Gmail account, provide your own Google OAuth app credentials
              (Google Cloud Console → OAuth client → gmail.compose scope → refresh token). Drafts only — nothing is ever sent.
            </div>
            <div className="row">
              <label className="field">Gmail address<input type="email" placeholder="you@gmail.com" value={gmail.address} onChange={(e) => setGmail({ ...gmail, address: e.target.value })} /></label>
              <label className="field">OAuth Client ID<input type="password" value={gmail.clientId} onChange={(e) => setGmail({ ...gmail, clientId: e.target.value })} /></label>
              <label className="field">OAuth Client Secret<input type="password" value={gmail.clientSecret} onChange={(e) => setGmail({ ...gmail, clientSecret: e.target.value })} /></label>
              <label className="field">Refresh Token<input type="password" value={gmail.refreshToken} onChange={(e) => setGmail({ ...gmail, refreshToken: e.target.value })} /></label>
            </div>
          </details>

          <div style={{ marginTop: 18 }}>
            <button className="btn" onClick={() => setStep(1)}>Continue → Resume</button>
          </div>
        </section>
      )}

      {/* ── STEP 1 · RESUME ── */}
      {step === 1 && (
        <section className="card">
          <h2>2 · Upload your resume</h2>
          <p className="sub">
            PDF, DOCX, TXT or MD. Parsed <b>once</b> — the result is cached against the file's fingerprint (SHA-256),
            so re-uploading the same file costs nothing and never re-runs extraction.
          </p>

          <div
            className={`dropzone ${drag ? 'drag' : ''}`}
            onClick={() => fileRef.current?.click()}
            onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
            onDragLeave={() => setDrag(false)}
            onDrop={(e) => { e.preventDefault(); setDrag(false); handleFile(e.dataTransfer.files?.[0]); }}
          >
            {parsing ? (
              <><span className="spin" /> Parsing resume…</>
            ) : resume ? (
              <>
                <div className="big">📄</div>
                <b>{resume.fileName}</b>
                <div style={{ marginTop: 6 }}>
                  {resume.fromCache ? (
                    <span className="chip high">⚡ loaded from cache — not re-parsed</span>
                  ) : resume.structured ? (
                    <span className="chip high">parsed + AI-structured</span>
                  ) : (
                    <span className="chip medium">parsed (heuristics — add an API key for AI structuring)</span>
                  )}
                </div>
                <p style={{ marginTop: 8, fontSize: '0.82rem' }}>Click or drop to replace</p>
              </>
            ) : (
              <>
                <div className="big">📎</div>
                <b>Drop your resume here</b> or click to browse
              </>
            )}
          </div>
          <input ref={fileRef} type="file" accept=".pdf,.docx,.txt,.md" hidden onChange={(e) => handleFile(e.target.files?.[0])} />

          {parseError && <div className="info err" style={{ marginTop: 12 }}>{parseError}</div>}
          {resume?.llmError && <div className="info warn" style={{ marginTop: 12 }}>AI structuring failed ({resume.llmError}) — used heuristic extraction instead.</div>}
          {resume?.llmFallbackNotice && <div className="info" style={{ marginTop: 12 }}>{resume.llmFallbackNotice}</div>}

          <div style={{ marginTop: 18, display: 'flex', gap: 10 }}>
            <button className="btn ghost" onClick={() => setStep(0)}>← Back</button>
            <button className="btn" onClick={() => setStep(2)}>{resume ? 'Continue → Preferences' : 'Skip (no resume)'}</button>
          </div>
        </section>
      )}

      {/* ── STEP 2 · PREFERENCES ── */}
      {step === 2 && (
        <section className="card">
          <h2>3 · Your details & what to hunt for</h2>
          <p className="sub">Pre-filled from your resume where possible — fix anything that's off. This feeds search + email drafts.</p>

          <div className="row">
            <label className="field">Full name<input type="text" value={profile.name} onChange={(e) => setProfile({ ...profile, name: e.target.value })} /></label>
            <label className="field">Your email<input type="email" value={profile.email} onChange={(e) => setProfile({ ...profile, email: e.target.value })} /></label>
            <label className="field">Current / target title<input type="text" placeholder="e.g. AI Engineer" value={profile.title} onChange={(e) => setProfile({ ...profile, title: e.target.value })} /></label>
            <label className="field">Years of experience<input type="text" value={profile.years || ''} onChange={(e) => setProfile({ ...profile, years: Number(e.target.value) || 0 })} /></label>
          </div>
          <label className="field">Top skills (comma-separated)
            <input type="text" value={(profile.skills || []).join(', ')} onChange={(e) => setProfile({ ...profile, skills: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) })} />
          </label>
          <label className="field">Two-line pitch (used in drafts)
            <textarea rows={2} value={profile.summary} onChange={(e) => setProfile({ ...profile, summary: e.target.value })} />
          </label>

          <label className="field">Search keywords / roles (max 5) — press Enter to add
            <input
              type="text" value={kwInput} placeholder="e.g. RAG, GenAI, machine learning"
              onChange={(e) => setKwInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addKeyword(); } }}
            />
          </label>
          <div className="kwchips">
            {keywords.map((k) => (
              <span className="kw" key={k}>{k}<button onClick={() => setKeywords(keywords.filter((x) => x !== k))}>×</button></span>
            ))}
          </div>

          <label className="field" style={{ marginTop: 16 }}>Job sources (all free, no signup)</label>
          <div className="srcgrid">
            {SOURCES.map((s) => (
              <label key={s.id} className="srcopt">
                <input
                  type="checkbox"
                  checked={enabledSources.includes(s.id)}
                  onChange={(e) =>
                    setEnabledSources(e.target.checked ? [...enabledSources, s.id] : enabledSources.filter((x) => x !== s.id))
                  }
                />
                {s.label}
              </label>
            ))}
          </div>

          <div style={{ marginTop: 20, display: 'flex', gap: 10 }}>
            <button className="btn ghost" onClick={() => setStep(1)}>← Back</button>
            <button className="btn" disabled={!keywords.length || !enabledSources.length} onClick={startHunt}>
              🚀 Start the hunt
            </button>
          </div>
        </section>
      )}

      {/* ── STEP 3 · HUNT (progress) ── */}
      {step === 3 && (
        <section className="card">
          <h2>4 · Hunting…</h2>
          <p className="sub">Searching boards, then scanning each posting (and its application page) for publicly-listed recruiter emails.</p>

          {huntPhase && <div className="info"><span className="spin" style={{ marginRight: 8 }} />{huntPhase}</div>}
          <div className="progress"><div style={{ width: `${huntProgress}%` }} /></div>

          {sourceStats && (
            <div className="kwchips" style={{ marginBottom: 12 }}>
              {Object.entries(sourceStats).map(([name, st]) => (
                <span key={name} className={`chip ${st.ok ? 'src' : 'low'}`}>
                  {name}: {st.ok ? `${st.count} jobs` : 'failed'}
                </span>
              ))}
            </div>
          )}

          <div className="statbar">
            <div className="stat"><div className="v">{jobs.length}</div><div className="k">jobs found</div></div>
            <div className="stat"><div className="v" style={{ color: 'var(--green)' }}>{leads.length}</div><div className="k">emails extracted</div></div>
          </div>

          {llmNotice && <div className="info warn">{llmNotice}</div>}
          {huntError && <div className="info err">{huntError}</div>}

          <div style={{ display: 'flex', gap: 10 }}>
            {hunting ? (
              <button className="btn ghost" onClick={() => { stopRef.current = true; }}>Stop & show results</button>
            ) : (
              <>
                <button className="btn ghost" onClick={() => setStep(2)}>← Adjust search</button>
                <button className="btn" onClick={() => setStep(4)}>See results →</button>
              </>
            )}
          </div>
        </section>
      )}

      {/* ── STEP 4 · RESULTS ── */}
      {step === 4 && (
        <section>
          <div className="statbar">
            <div className="stat"><div className="v">{jobs.length}</div><div className="k">jobs scanned</div></div>
            <div className="stat"><div className="v" style={{ color: 'var(--green)' }}>{leads.length}</div><div className="k">recruiter emails</div></div>
            <div className="stat"><div className="v" style={{ color: 'var(--accent)' }}>{highCount}</div><div className="k">high confidence</div></div>
          </div>

          {llmNotice && <div className="info warn">{llmNotice}</div>}
          {huntError && <div className="info err">{huntError}</div>}

          <div className="card">
            <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
              <div>
                <h2>Extracted recruiter emails</h2>
                <p className="sub" style={{ marginBottom: 0 }}>
                  Only addresses <b>publicly printed in the posting</b> — never guessed. Freemail = low confidence by design.
                </p>
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button className="btn ghost small" disabled={!leads.length} onClick={() => copy(leads.map((l) => l.contact.email).join('\n'), 'all')}>
                  {copied === 'all' ? '✓ copied' : 'Copy all emails'}
                </button>
                <button className="btn ghost small" disabled={!leads.length} onClick={exportCsv}>Export CSV</button>
                <button className="btn small" disabled={!leads.length || !dbUrl || saving} onClick={saveToDb} title={dbUrl ? '' : 'Add a database URL in Setup first'}>
                  {saving ? <span className="spin" /> : 'Save to my DB'}
                </button>
              </div>
            </div>

            {saveStatus && <div className={`info ${saveStatus.ok ? 'ok' : 'err'}`}>{saveStatus.msg}</div>}

            {!leads.length && (
              <div className="info warn">
                No publicly-posted emails found in this run. That's normal — most boards hide contacts. Try more
                keywords, enable all sources, or add an OpenRouter key so application pages get AI-classified too.
                {jobs.length > 0 && ' The jobs list below still shows everything found — apply via the links.'}
              </div>
            )}

            {leads.map((l) => (
              <article className="lead" key={l.id}>
                <div className="top">
                  <div>
                    <h3>{l.title}</h3>
                    <div className="company">{l.company} · {l.location}{l.salary ? ` · ${l.salary}` : ''}</div>
                  </div>
                  <span className={`chip ${l.contact.confidence}`}>{l.contact.confidence}</span>
                </div>
                <div className="meta">
                  <span className="email">{l.contact.email}</span>
                  {l.contact.owner && <span className="chip src">👤 {l.contact.owner}</span>}
                  <span className="chip src">{l.source}</span>
                  <span className="chip src">{l.contact.via === 'llm' ? 'AI-verified' : 'pattern-matched'}</span>
                </div>
                {l.contact.reason && <p style={{ fontSize: '0.8rem', color: 'var(--muted)', marginTop: 6 }}>{l.contact.reason}</p>}
                <div className="actions">
                  <button className="btn ghost small" onClick={() => copy(l.contact.email, l.id)}>
                    {copied === l.id ? '✓ copied' : 'Copy email'}
                  </button>
                  {l.url && <a className="btn ghost small" href={l.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>View posting ↗</a>}
                  <button className="btn small" disabled={!apiKey} title={apiKey ? '' : 'Add an OpenRouter key in Setup to draft'} onClick={() => generateDraft(l)}>
                    ✍️ Draft email
                  </button>
                </div>
                {l.description && (
                  <details><summary>Job description</summary><p>{l.description.slice(0, 3000)}</p></details>
                )}
              </article>
            ))}
          </div>

          {jobs.length > leads.length && (
            <div className="card">
              <h2>All jobs found ({jobs.length}) — apply directly</h2>
              <p className="sub">Postings without a public email. Still great leads — apply via the source link.</p>
              {jobs.filter((j) => !leads.some((l) => l.id === j.id)).slice(0, 60).map((j) => (
                <article className="lead" key={j.id}>
                  <div className="top">
                    <div>
                      <h3>{j.title}</h3>
                      <div className="company">{j.company} · {j.location}{j.salary ? ` · ${j.salary}` : ''}</div>
                    </div>
                    <span className="chip src">{j.source}</span>
                  </div>
                  <div className="actions">
                    {j.url && <a className="btn ghost small" href={j.url} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>Apply / view ↗</a>}
                  </div>
                  {j.description && <details><summary>Job description</summary><p>{j.description.slice(0, 3000)}</p></details>}
                </article>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn ghost" onClick={() => setStep(2)}>← New search</button>
          </div>
        </section>
      )}

      {/* ── draft modal ── */}
      {draftModal && (
        <div className="modal-bg" onClick={() => setDraftModal(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>✍️ Draft → {draftModal.lead.contact.email}</h3>
            {draftModal.loading ? (
              <p><span className="spin" style={{ marginRight: 8 }} />Writing a tailored draft…</p>
            ) : draftModal.error ? (
              <div className="info err">{draftModal.error}</div>
            ) : (
              <>
                <p className="sub">Subject</p>
                <pre>{draftModal.subject}</pre>
                <p className="sub">Body</p>
                <pre>{draftModal.body}</pre>
                {draftModal.llmFallbackNotice && <div className="info">{draftModal.llmFallbackNotice}</div>}
                {draftModal.gmailDraftId && <div className="info ok">Saved as a real draft in your Gmail (id {draftModal.gmailDraftId}). Nothing was sent.</div>}
                {draftModal.gmailError && <div className="info warn">Gmail draft failed: {draftModal.gmailError} — use the compose link below instead.</div>}
                <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                  <a className="btn small" href={draftModal.composeUrl} target="_blank" rel="noreferrer" style={{ textDecoration: 'none' }}>Open in Gmail ↗</a>
                  <button className="btn ghost small" onClick={() => copy(`${draftModal.subject}\n\n${draftModal.body}`, 'draft')}>
                    {copied === 'draft' ? '✓ copied' : 'Copy draft'}
                  </button>
                  <button className="btn ghost small" onClick={() => setDraftModal(null)}>Close</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <footer>
        Job data: <a href="https://himalayas.app" target="_blank" rel="noreferrer">Himalayas</a> ·{' '}
        <a href="https://remotive.com" target="_blank" rel="noreferrer">Remotive</a> ·{' '}
        <a href="https://remoteok.com" target="_blank" rel="noreferrer">RemoteOK</a> ·{' '}
        <a href="https://arbeitnow.com" target="_blank" rel="noreferrer">Arbeitnow</a> ·{' '}
        <a href="https://jobicy.com" target="_blank" rel="noreferrer">Jobicy</a> — free public APIs.
        Emails are only collected when recruiters post them publicly.
      </footer>
    </div>
  );
}
