// MAZ CREATIVE HUB — /api/generate (Vercel serverless function).
// The ONLY place that talks to Google Gemini. The browser never calls
// Google directly and never holds an API key.
//
// - Reads GEMINI_API_KEY from the environment (Vercel dashboard, never in
//   code, never in logs, never in responses). No key -> 503 not_configured.
// - Accepts POST { action, prompt, image? } only for the 4 Batch 5 AI
//   actions; validates + caps everything before calling upstream.
// - Model: gemini-3.5-flash-lite (verified working 2026-12-07 with a real
//   Arabic caption call on this account). Do NOT use gemini-2.5-flash,
//   gemini-2.5-flash-lite, or the -latest aliases: Google returns 404 "no
//   longer available to new users" for the 2.5 models on this account.
//   gemini-3.5-flash is the bigger sibling if a tool needs more capability.
//   Endpoint: POST /v1beta/models/<model>:generateContent, auth via
//   x-goog-api-key header. generateContent is labelled legacy by Google
//   but remains fully supported; we use it deliberately because it is
//   stateless (the newer Interactions API stores state server-side by
//   default — worse for our privacy promise).
// - generationConfig sends maxOutputTokens only.
// - CORS: only the two production origins (+ localhost for local dev).
// - Logs carry action + status + sizes only — never the key, never the
//   user's prompt or image.

const MODEL = 'gemini-3.5-flash-lite';
const GEMINI_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

const ALLOWED_ORIGINS = new Set([
  'https://maz-creative-hub.vercel.app',
  'https://lemonstore2026-maker.github.io',
]);

const ACTIONS = {
  'social-caption': { maxOutputTokens: 2048, image: false },
  'script': { maxOutputTokens: 2048, image: false },
  'storyboard': { maxOutputTokens: 2048, image: false },
  'image-prompt': { maxOutputTokens: 1024, image: true },
};

const MAX_PROMPT_CHARS = 4000;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024; // 4 MB decoded
const IMAGE_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const UPSTREAM_TIMEOUT_MS = 55000;

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  // Local development only (vite preview / probe server).
  return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function corsHeaders(req) {
  const origin = req.headers?.origin;
  const headers = { 'Content-Type': 'application/json', 'Vary': 'Origin' };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type';
    headers['Access-Control-Max-Age'] = '86400';
  }
  return headers;
}

function send(res, status, headers, body) {
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

/** Validate the client payload. Returns { ok, error? } — never echoes input. */
function validateBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'invalid' };
  }
  const { action, prompt, image } = body;
  const spec = ACTIONS[action];
  if (!spec) return { ok: false, error: 'invalid' };
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
    return { ok: false, error: 'invalid' };
  }
  if (spec.image) {
    if (!image || typeof image !== 'object') return { ok: false, error: 'invalid' };
    if (!IMAGE_MIME_TYPES.has(image.mimeType)) return { ok: false, error: 'invalid' };
    if (typeof image.data !== 'string' || !image.data) return { ok: false, error: 'invalid' };
    // Base64 inflates ~4/3; decoded size estimate without decoding.
    const decoded = Math.floor((image.data.length * 3) / 4);
    if (decoded > MAX_IMAGE_BYTES) return { ok: false, error: 'invalid' };
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)) return { ok: false, error: 'invalid' };
  } else if (image !== undefined) {
    return { ok: false, error: 'invalid' };
  }
  return { ok: true };
}

function extractText(data) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
  const parts = candidates[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => typeof p?.text === 'string')
    .map((p) => p.text)
    .join('')
    .trim();
}

export default async function handler(req, res) {
  const headers = corsHeaders(req);

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    res.end();
    return;
  }
  if (req.method !== 'POST') {
    send(res, 405, headers, { error: 'invalid' });
    return;
  }

  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    // No key configured yet — the tools surface this honestly in AR+EN.
    console.log(JSON.stringify({ api: 'generate', status: 'not_configured' }));
    send(res, 503, headers, { error: 'not_configured' });
    return;
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = null; }
  }
  const validation = validateBody(body);
  if (!validation.ok) {
    send(res, 400, headers, { error: 'invalid' });
    return;
  }

  const { action, prompt, image } = body;
  const spec = ACTIONS[action];
  const parts = [{ text: prompt }];
  if (image) parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
  let upstream;
  try {
    upstream = await fetch(GEMINI_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { maxOutputTokens: spec.maxOutputTokens },
      }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    console.log(JSON.stringify({ api: 'generate', action, status: 'upstream_error', kind: err?.name || 'fetch' }));
    send(res, 502, headers, { error: 'upstream' });
    return;
  }
  clearTimeout(timer);

  if (upstream.status === 429) {
    console.log(JSON.stringify({ api: 'generate', action, status: 'rate_limited' }));
    send(res, 429, headers, { error: 'rate_limited' });
    return;
  }
  if (upstream.status === 400) {
    console.log(JSON.stringify({ api: 'generate', action, status: 'invalid_upstream' }));
    send(res, 400, headers, { error: 'invalid' });
    return;
  }
  if (!upstream.ok) {
    console.log(JSON.stringify({ api: 'generate', action, status: 'upstream_error', http: upstream.status }));
    send(res, 502, headers, { error: 'upstream' });
    return;
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    send(res, 502, headers, { error: 'upstream' });
    return;
  }
  const text = extractText(data);
  if (!text) {
    console.log(JSON.stringify({ api: 'generate', action, status: 'empty_upstream' }));
    send(res, 502, headers, { error: 'upstream' });
    return;
  }
  console.log(JSON.stringify({ api: 'generate', action, status: 'ok', promptChars: prompt.length, outChars: text.length }));
  send(res, 200, headers, { text });
}
