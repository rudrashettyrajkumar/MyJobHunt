/**
 * Minimal OpenRouter chat client (OpenAI-compatible). The user always supplies
 * their own key — this app ships no key and stores nothing server-side.
 * Works with any OpenRouter model id; ":free" variants cost nothing but are
 * rate-limited (~20 req/min), paid ids (e.g. openai/gpt-4o-mini) need credits.
 */

export class LlmError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

export async function chat({ apiKey, model, system, user, maxTokens = 400, temperature = 0 }) {
  if (!apiKey) throw new LlmError('No OpenRouter API key provided', 401);
  const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://github.com/jobhunt-web',
      'X-Title': 'JobHunt Web',
    },
    body: JSON.stringify({
      model,
      temperature,
      max_tokens: maxTokens,
      // Many free models (Nemotron, gpt-oss, Qwen3 "thinking" variants…) are
      // reasoning models by default and burn the whole max_tokens budget on
      // chain-of-thought before ever emitting the answer, truncating strict-JSON
      // replies mid-object. Capping reasoning effort keeps room for the actual
      // output. Models that don't support reasoning ignore this field.
      reasoning: { effort: 'low' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = data?.error?.message || `OpenRouter HTTP ${r.status}`;
    throw new LlmError(msg, r.status);
  }
  return data?.choices?.[0]?.message?.content || '';
}

/**
 * Curated model choices surfaced in the UI. Free ids rotate on OpenRouter — this
 * list was verified live against https://openrouter.ai/api/v1/models. The UI also
 * lets the user type any model id manually, and chatWithFallback() below protects
 * against a chosen id going stale between verifications.
 */
export const SUGGESTED_MODELS = [
  { id: 'nvidia/nemotron-3-super-120b-a12b:free', label: 'NVIDIA Nemotron 3 Super 120B (free)', free: true },
  { id: 'meta-llama/llama-3.3-70b-instruct:free', label: 'Llama 3.3 70B (free)', free: true },
  { id: 'qwen/qwen3-next-80b-a3b-instruct:free', label: 'Qwen3 Next 80B (free)', free: true },
  { id: 'openai/gpt-oss-120b:free', label: 'OpenAI gpt-oss 120B (free)', free: true },
  { id: 'google/gemma-4-31b-it:free', label: 'Gemma 4 31B (free)', free: true },
  { id: 'nvidia/nemotron-3-nano-30b-a3b:free', label: 'NVIDIA Nemotron 3 Nano 30B (free, faster)', free: true },
  { id: 'openai/gpt-4o-mini', label: 'GPT-4o mini (paid — needs credits)', free: false },
  { id: 'anthropic/claude-haiku-4.5', label: 'Claude Haiku 4.5 (paid — needs credits)', free: false },
  { id: 'google/gemini-2.5-flash', label: 'Gemini 2.5 Flash (paid — needs credits)', free: false },
];

/** Used whenever the user hasn't picked a model yet, and as the first fallback. */
export const DEFAULT_FREE_MODEL = 'nvidia/nemotron-3-super-120b-a12b:free';

/**
 * Tried in order if the user's chosen model errors out (deprecated, retired,
 * temporarily out of capacity, etc). Deliberately spans three different
 * providers so one vendor's outage/retirement can't take down every request.
 */
const FALLBACK_CHAIN = [
  DEFAULT_FREE_MODEL,
  'meta-llama/llama-3.3-70b-instruct:free',
  'qwen/qwen3-next-80b-a3b-instruct:free',
  'openai/gpt-oss-120b:free',
];

/** A bad/missing key or exhausted quota won't be fixed by trying another model. */
function isRetryableWithFallback(err) {
  return err.status !== 401 && err.status !== 402;
}

/**
 * Same signature as chat(), but if the requested model errors (commonly: a
 * ":free" id was deprecated/retired since the UI list was last updated), it
 * automatically retries against a small chain of currently-live free models.
 * Returns { content, modelUsed, fallbackFrom } — fallbackFrom is set only when
 * a substitution actually happened, so callers can surface it to the user.
 */
export async function chatWithFallback({ apiKey, model, ...rest }) {
  try {
    const content = await chat({ apiKey, model, ...rest });
    return { content, modelUsed: model, fallbackFrom: null };
  } catch (err) {
    if (!isRetryableWithFallback(err)) throw err;
    const chain = FALLBACK_CHAIN.filter((m) => m !== model);
    let lastErr = err;
    for (const fallbackModel of chain) {
      try {
        const content = await chat({ apiKey, model: fallbackModel, ...rest });
        return { content, modelUsed: fallbackModel, fallbackFrom: model };
      } catch (e2) {
        lastErr = e2;
        if (!isRetryableWithFallback(e2)) throw e2;
      }
    }
    throw lastErr;
  }
}
