const DEFAULT_MODELS = {
  gemini: 'gemini-2.5-flash',
  openai: 'gpt-4o-mini',
};

const DEFAULT_BASE_URLS = {
  gemini: 'https://generativelanguage.googleapis.com',
  openai: 'https://api.openai.com/v1',
};

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isPlaceholderKey(key) {
  if (key === undefined || key === null) return false;
  const trimmed = String(key).trim();
  if (!trimmed) return true;
  const low = trimmed.toLowerCase();
  return low === 'mock-key' || low.startsWith('your_') || low.startsWith('sk-placeholder');
}

function stripTrailingSlash(url) {
  return String(url).replace(/\/+$/, '');
}

function resolveLlmConfig(opts = {}, env = process.env) {
  const rawProvider = opts.provider ? String(opts.provider).trim().toLowerCase() : undefined;
  if (rawProvider !== undefined && rawProvider !== 'gemini' && rawProvider !== 'openai') {
    throw new ConfigError(`Unsupported --provider "${opts.provider}". Expected "gemini" or "openai".`);
  }

  if (opts.apiKey !== undefined && isPlaceholderKey(opts.apiKey)) {
    throw new ConfigError('--key must be a real API key (empty or placeholder keys are rejected).');
  }

  const rawBaseUrl = opts.baseUrl ?? env.OPENAI_BASE_URL;
  const baseUrlArg = opts.baseUrl !== undefined ? String(opts.baseUrl).trim() : undefined;
  if (opts.baseUrl !== undefined && !baseUrlArg) {
    throw new ConfigError('--base-url must be a non-empty URL.');
  }

  let provider = rawProvider;
  if (!provider) {
    if (baseUrlArg) {
      provider = 'openai';
    } else if (opts.apiKey) {
      provider = String(opts.apiKey).trim().startsWith('AIza') ? 'gemini' : 'openai';
    } else if (env.GEMINI_API_KEY && !isPlaceholderKey(env.GEMINI_API_KEY)) {
      provider = 'gemini';
    } else if (env.GOOGLE_API_KEY && !isPlaceholderKey(env.GOOGLE_API_KEY)) {
      provider = 'gemini';
    } else if (env.OPENAI_API_KEY && !isPlaceholderKey(env.OPENAI_API_KEY)) {
      provider = 'openai';
    } else if (env.OPENAI_BASE_URL && env.OPENAI_BASE_URL.trim()) {
      provider = 'openai';
    } else {
      throw new ConfigError(
        'No active LLM provider/API key found. Pass --provider + --key, or set GEMINI_API_KEY / OPENAI_API_KEY / OPENAI_BASE_URL.'
      );
    }
  }

  let apiKey = opts.apiKey !== undefined ? String(opts.apiKey).trim() : undefined;
  if (apiKey === undefined) {
    const envCandidate =
      provider === 'gemini'
        ? env.GEMINI_API_KEY || env.GOOGLE_API_KEY
        : env.OPENAI_API_KEY;
    if (envCandidate !== undefined && envCandidate !== '') {
      if (isPlaceholderKey(envCandidate)) {
        throw new ConfigError(`Environment API key for "${provider}" is a placeholder.`);
      }
      apiKey = envCandidate.trim();
    }
  }

  const effectiveBaseUrl = stripTrailingSlash(
    baseUrlArg ||
      (provider === 'openai' && rawBaseUrl && rawBaseUrl.trim() ? rawBaseUrl.trim() : DEFAULT_BASE_URLS[provider])
  );

  if (provider === 'gemini' && !apiKey) {
    throw new ConfigError('Gemini requires --key or GEMINI_API_KEY / GOOGLE_API_KEY.');
  }
  const hasCustomOpenAiBase =
    provider === 'openai' && Boolean(baseUrlArg || (env.OPENAI_BASE_URL && env.OPENAI_BASE_URL.trim()));
  if (provider === 'openai' && !apiKey && !hasCustomOpenAiBase) {
    throw new ConfigError('OpenAI requires --key, OPENAI_API_KEY, or an explicit --base-url / OPENAI_BASE_URL.');
  }

  const model =
    (opts.model && String(opts.model).trim()) ||
    (provider === 'gemini' ? env.GEMINI_MODEL : env.OPENAI_MODEL) ||
    DEFAULT_MODELS[provider];

  return {
    provider,
    model,
    apiKey: apiKey || null,
    baseUrl: effectiveBaseUrl,
  };
}

async function fetchWithTimeout(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini(config, { systemPrompt, userPrompt, timeoutMs }) {
  const url = `${config.baseUrl}/v1beta/models/${encodeURIComponent(config.model)}:generateContent`;
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': config.apiKey,
        Connection: 'close',
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        generationConfig: { temperature: 0 },
      }),
    },
    timeoutMs
  );

  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Gemini HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
  }

  const data = JSON.parse(bodyText);
  const candidate = data.candidates && data.candidates[0];
  const parts = candidate && candidate.content && candidate.content.parts;
  const text = Array.isArray(parts)
    ? parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('')
    : '';
  if (!text.trim()) {
    const reason = candidate && candidate.finishReason ? ` (finishReason: ${candidate.finishReason})` : '';
    throw new Error(`Gemini returned empty output${reason}`);
  }
  return text;
}

async function callOpenAiCompatible(config, { systemPrompt, userPrompt, timeoutMs }) {
  const url = `${config.baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', Connection: 'close' };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }

  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
    },
    timeoutMs
  );

  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`OpenAI-compatible HTTP ${res.status}: ${bodyText.slice(0, 300)}`);
  }

  const data = JSON.parse(bodyText);
  const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('OpenAI-compatible endpoint returned empty message content');
  }
  return content;
}

async function callLlm(config, { systemPrompt, userPrompt, timeoutMs = 120000 }) {
  if (config.provider === 'gemini') {
    return callGemini(config, { systemPrompt, userPrompt, timeoutMs });
  }
  return callOpenAiCompatible(config, { systemPrompt, userPrompt, timeoutMs });
}

module.exports = {
  ConfigError,
  DEFAULT_MODELS,
  DEFAULT_BASE_URLS,
  isPlaceholderKey,
  resolveLlmConfig,
  callLlm,
};
