export const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB
export const MAX_JSON_BYTES = 1024 * 1024; // 1 MB
export const TTS_MAX_CHUNK_CHARS = 1800; // Deepgram /v1/speak limit is 2000 chars
export const UPSTREAM_TIMEOUT_MS = 45000;

export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, concise voice assistant. Respond in natural, clear spoken language without markdown formatting, bullet symbols, or code blocks unless explicitly requested. Keep answers brief and conversational.';

/**
 * Splits text into chunks <= maxLength without breaking words unless necessary.
 * @param {string} text
 * @param {number} maxLength
 * @returns {string[]}
 */
export function splitTextForTTS(text, maxLength = TTS_MAX_CHUNK_CHARS) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLength) return [cleaned];

  const chunks = [];
  let remaining = cleaned;

  while (remaining.length > maxLength) {
    const slice = remaining.slice(0, maxLength);
    let splitIdx = Math.max(
      slice.lastIndexOf('\n\n'),
      slice.lastIndexOf('. '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('? ')
    );

    if (splitIdx > Math.floor(maxLength * 0.35)) {
      splitIdx += 1;
    } else {
      const wordBreak = slice.lastIndexOf(' ');
      splitIdx = wordBreak > Math.floor(maxLength * 0.35) ? wordBreak : maxLength;
    }

    const part = remaining.slice(0, splitIdx).trim();
    if (part) chunks.push(part);
    remaining = remaining.slice(splitIdx).trim();
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Normalizes upstream Deepgram / OpenAI error payloads into a consistent structure.
 * Never includes API keys.
 * @param {'deepgram-stt' | 'openai' | 'deepgram-tts'} service
 * @param {number} status
 * @param {string} rawBody
 */
export function classifyUpstreamError(service, status, rawBody) {
  let parsed = null;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    parsed = null;
  }

  const upstreamMessage =
    parsed?.error?.message ||
    parsed?.err_msg ||
    parsed?.message ||
    (typeof rawBody === 'string' && rawBody.trim() ? rawBody.trim().slice(0, 300) : '');

  const serviceLabel =
    service === 'deepgram-stt'
      ? 'Deepgram Speech-to-Text'
      : service === 'deepgram-tts'
        ? 'Deepgram Text-to-Speech'
        : 'OpenAI';

  let message;
  let code = 'UPSTREAM_ERROR';

  if (status === 401 || status === 403) {
    code = 'INVALID_API_KEY';
    message = `${serviceLabel} rejected your API key (HTTP ${status}). Verify the key is active and has the required permissions.`;
  } else if (status === 402) {
    code = 'INSUFFICIENT_CREDITS';
    message = `${serviceLabel} reported insufficient account credits (HTTP 402).`;
  } else if (status === 429) {
    const upstreamCode = parsed?.error?.code || '';
    const isQuota =
      upstreamCode === 'insufficient_quota' || /quota|billing|credit/i.test(upstreamMessage);
    if (isQuota) {
      code = 'INSUFFICIENT_QUOTA';
      message = `${serviceLabel} quota exceeded (HTTP 429): ${upstreamMessage || 'Check your plan and billing details.'}`;
    } else {
      code = 'RATE_LIMITED';
      message = `${serviceLabel} rate limit exceeded (HTTP 429): ${upstreamMessage || 'Please wait a moment and try again.'}`;
    }
  } else if (status === 400 || status === 404 || status === 422) {
    code = 'BAD_REQUEST';
    message = `${serviceLabel} request error (HTTP ${status}): ${upstreamMessage || 'Check the selected model or input parameters.'}`;
  } else if (status >= 500) {
    code = 'UPSTREAM_UNAVAILABLE';
    message = `${serviceLabel} is temporarily unavailable (HTTP ${status}). Please try again shortly.`;
  } else {
    message = `${serviceLabel} failed (HTTP ${status})${upstreamMessage ? `: ${upstreamMessage}` : '.'}`;
  }

  return {
    status: status >= 400 && status < 600 ? status : 502,
    error: {
      code,
      service,
      status,
      message,
      detail: upstreamMessage || undefined,
    },
  };
}

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

function sanitizeHeaderKey(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function sanitizeQueryParam(value, fallback, pattern = /^[a-zA-Z0-9._-]+$/) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || !pattern.test(trimmed)) return fallback;
  return trimmed;
}

async function readBoundedBytes(request, maxBytes) {
  const contentLength = Number(request.headers.get('content-length') || '0');
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const err = new Error(`Payload exceeds ${maxBytes} bytes limit.`);
    err.statusCode = 413;
    err.code = 'PAYLOAD_TOO_LARGE';
    throw err;
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error(`Payload exceeds ${maxBytes} bytes limit.`);
        err.statusCode = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        throw err;
      }
      chunks.push(value);
    }
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function readJsonBody(request) {
  const bytes = await readBoundedBytes(request, MAX_JSON_BYTES);
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text);
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Upstream request timed out')), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function concatUint8Arrays(arrays) {
  const totalLength = arrays.reduce((sum, arr) => sum + arr.byteLength, 0);
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out;
}

function logEvent(level, event, details = {}) {
  const entry = {
    level,
    event,
    timestamp: new Date().toISOString(),
    ...details,
  };
  if (level === 'error') {
    console.error(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}

async function handleStt(request, urlObj, fetchImpl) {
  const deepgramKey = sanitizeHeaderKey(request.headers.get('x-deepgram-key'));
  if (!deepgramKey) {
    return jsonResponse(400, {
      error: {
        code: 'MISSING_API_KEY',
        service: 'deepgram-stt',
        message: 'Deepgram API key is required. Enter your Deepgram API key in the API Keys panel.',
      },
    });
  }

  let audioBytes;
  try {
    audioBytes = await readBoundedBytes(request, MAX_AUDIO_BYTES);
  } catch (err) {
    return jsonResponse(err.statusCode || 400, {
      error: {
        code: err.code || 'BODY_READ_ERROR',
        service: 'deepgram-stt',
        message: err.message || 'Failed to read audio upload.',
      },
    });
  }

  if (!audioBytes || audioBytes.byteLength < 64) {
    return jsonResponse(400, {
      error: {
        code: 'EMPTY_AUDIO',
        service: 'deepgram-stt',
        message: 'Recorded audio was empty or too short. Hold the push-to-talk button while speaking.',
      },
    });
  }

  const model = sanitizeQueryParam(urlObj.searchParams.get('model'), 'nova-3');
  const language = sanitizeQueryParam(urlObj.searchParams.get('language'), 'en');
  const reqType = request.headers.get('content-type') || '';
  const contentType = reqType.startsWith('audio/') ? reqType : 'audio/webm';

  const dgUrl = new URL('https://api.deepgram.com/v1/listen');
  dgUrl.searchParams.set('model', model);
  dgUrl.searchParams.set('smart_format', 'true');
  if (language && language !== 'auto') {
    dgUrl.searchParams.set('language', language);
  } else {
    dgUrl.searchParams.set('detect_language', 'true');
  }

  let upstream;
  try {
    upstream = await fetchWithTimeout(fetchImpl, dgUrl.toString(), {
      method: 'POST',
      headers: {
        Authorization: `Token ${deepgramKey}`,
        'Content-Type': contentType,
      },
      body: audioBytes,
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || /timed out/i.test(err?.message || '');
    logEvent('error', 'stt_upstream_network_error', { isTimeout });
    return jsonResponse(isTimeout ? 504 : 502, {
      error: {
        code: isTimeout ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR',
        service: 'deepgram-stt',
        message: isTimeout
          ? 'Deepgram Speech-to-Text timed out. Please try a shorter recording.'
          : 'Could not reach Deepgram Speech-to-Text. Check your internet connection.',
      },
    });
  }

  const rawText = await upstream.text();
  if (!upstream.ok) {
    const errInfo = classifyUpstreamError('deepgram-stt', upstream.status, rawText);
    logEvent('error', 'stt_upstream_http_error', { status: upstream.status, code: errInfo.error.code });
    return jsonResponse(errInfo.status, { error: errInfo.error });
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    return jsonResponse(502, {
      error: {
        code: 'INVALID_UPSTREAM_JSON',
        service: 'deepgram-stt',
        message: 'Deepgram returned an unreadable response.',
      },
    });
  }

  const alternative = data?.results?.channels?.[0]?.alternatives?.[0];
  const transcript = typeof alternative?.transcript === 'string' ? alternative.transcript.trim() : '';
  const confidence = typeof alternative?.confidence === 'number' ? alternative.confidence : null;
  const duration = typeof data?.metadata?.duration === 'number' ? data.metadata.duration : null;

  logEvent('info', 'stt_completed', { model, bytes: audioBytes.byteLength, hasTranscript: Boolean(transcript) });

  return jsonResponse(200, {
    transcript,
    confidence,
    duration,
    model,
  });
}

async function handleChat(request, fetchImpl) {
  const openaiKey = sanitizeHeaderKey(request.headers.get('x-openai-key'));
  if (!openaiKey) {
    return jsonResponse(400, {
      error: {
        code: 'MISSING_API_KEY',
        service: 'openai',
        message: 'OpenAI API key is required. Enter your OpenAI API key in the API Keys panel.',
      },
    });
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (err) {
    return jsonResponse(err.statusCode || 400, {
      error: {
        code: err.code || 'INVALID_JSON',
        service: 'openai',
        message: err.statusCode === 413 ? err.message : 'Invalid JSON request body.',
      },
    });
  }

  const rawMessages = Array.isArray(body?.messages) ? body.messages : [];
  const cleanMessages = rawMessages
    .filter(
      (m) =>
        m &&
        (m.role === 'user' || m.role === 'assistant') &&
        typeof m.content === 'string' &&
        m.content.trim().length > 0
    )
    .slice(-20)
    .map((m) => ({ role: m.role, content: m.content.trim() }));

  if (cleanMessages.length === 0) {
    return jsonResponse(400, {
      error: {
        code: 'EMPTY_MESSAGES',
        service: 'openai',
        message: 'At least one user message is required.',
      },
    });
  }

  const model =
    typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : 'gpt-4o-mini';
  const systemPrompt =
    typeof body?.systemPrompt === 'string' && body.systemPrompt.trim()
      ? body.systemPrompt.trim()
      : DEFAULT_SYSTEM_PROMPT;

  const payload = {
    model,
    messages: [{ role: 'system', content: systemPrompt }, ...cleanMessages],
    temperature: 0.7,
    max_tokens: 450,
  };

  let upstream;
  try {
    upstream = await fetchWithTimeout(fetchImpl, 'https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${openaiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || /timed out/i.test(err?.message || '');
    logEvent('error', 'chat_upstream_network_error', { isTimeout });
    return jsonResponse(isTimeout ? 504 : 502, {
      error: {
        code: isTimeout ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR',
        service: 'openai',
        message: isTimeout
          ? 'OpenAI request timed out. Please try again.'
          : 'Could not reach OpenAI API. Check your internet connection.',
      },
    });
  }

  const rawText = await upstream.text();
  if (!upstream.ok) {
    const errInfo = classifyUpstreamError('openai', upstream.status, rawText);
    logEvent('error', 'chat_upstream_http_error', { status: upstream.status, code: errInfo.error.code });
    return jsonResponse(errInfo.status, { error: errInfo.error });
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    return jsonResponse(502, {
      error: {
        code: 'INVALID_UPSTREAM_JSON',
        service: 'openai',
        message: 'OpenAI returned an unreadable response.',
      },
    });
  }

  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) {
    return jsonResponse(502, {
      error: {
        code: 'EMPTY_COMPLETION',
        service: 'openai',
        message: 'OpenAI returned an empty response.',
      },
    });
  }

  logEvent('info', 'chat_completed', { model: data.model || model, messageCount: cleanMessages.length });

  return jsonResponse(200, {
    reply,
    model: data.model || model,
    usage: data.usage || null,
  });
}

async function handleTts(request, fetchImpl) {
  const deepgramKey = sanitizeHeaderKey(request.headers.get('x-deepgram-key'));
  if (!deepgramKey) {
    return jsonResponse(400, {
      error: {
        code: 'MISSING_API_KEY',
        service: 'deepgram-tts',
        message: 'Deepgram API key is required. Enter your Deepgram API key in the API Keys panel.',
      },
    });
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (err) {
    return jsonResponse(err.statusCode || 400, {
      error: {
        code: err.code || 'INVALID_JSON',
        service: 'deepgram-tts',
        message: err.statusCode === 413 ? err.message : 'Invalid JSON request body.',
      },
    });
  }

  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text) {
    return jsonResponse(400, {
      error: {
        code: 'EMPTY_TEXT',
        service: 'deepgram-tts',
        message: 'Text for speech synthesis cannot be empty.',
      },
    });
  }

  const voice = sanitizeQueryParam(body?.voice, 'aura-2-thalia-en');
  const chunks = splitTextForTTS(text, TTS_MAX_CHUNK_CHARS);
  const audioParts = [];

  for (const chunk of chunks) {
    const dgUrl = new URL('https://api.deepgram.com/v1/speak');
    dgUrl.searchParams.set('model', voice);
    dgUrl.searchParams.set('encoding', 'mp3');

    let upstream;
    try {
      upstream = await fetchWithTimeout(fetchImpl, dgUrl.toString(), {
        method: 'POST',
        headers: {
          Authorization: `Token ${deepgramKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ text: chunk }),
      });
    } catch (err) {
      const isTimeout = err?.name === 'AbortError' || /timed out/i.test(err?.message || '');
      logEvent('error', 'tts_upstream_network_error', { isTimeout });
      return jsonResponse(isTimeout ? 504 : 502, {
        error: {
          code: isTimeout ? 'UPSTREAM_TIMEOUT' : 'NETWORK_ERROR',
          service: 'deepgram-tts',
          message: isTimeout
            ? 'Deepgram Text-to-Speech timed out.'
            : 'Could not reach Deepgram Text-to-Speech. Check your internet connection.',
        },
      });
    }

    if (!upstream.ok) {
      const rawErr = await upstream.text();
      const errInfo = classifyUpstreamError('deepgram-tts', upstream.status, rawErr);
      logEvent('error', 'tts_upstream_http_error', { status: upstream.status, code: errInfo.error.code });
      return jsonResponse(errInfo.status, { error: errInfo.error });
    }

    const arrayBuf = await upstream.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength === 0) {
      return jsonResponse(502, {
        error: {
          code: 'EMPTY_AUDIO_RESPONSE',
          service: 'deepgram-tts',
          message: 'Deepgram Text-to-Speech returned empty audio.',
        },
      });
    }
    audioParts.push(new Uint8Array(arrayBuf));
  }

  const combined = concatUint8Arrays(audioParts);
  logEvent('info', 'tts_completed', { voice, chunks: chunks.length, bytes: combined.byteLength });

  return new Response(combined, {
    status: 200,
    headers: {
      'Content-Type': 'audio/mpeg',
      'Content-Length': String(combined.byteLength),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * Handles /api/* requests using Web-standard Request/Response.
 * Shared across Cloudflare Workers and the local Node.js server.
 */
export async function handleApiRequest(
  request,
  env = {},
  { fetchImpl = fetch, runtime = 'cloudflare-worker' } = {}
) {
  const urlObj = new URL(request.url);
  const pathname = urlObj.pathname;

  if (request.method === 'GET' && pathname === '/api/health') {
    return jsonResponse(200, {
      ok: true,
      runtime,
      timestamp: new Date().toISOString(),
    });
  }

  if (request.method === 'GET' && pathname === '/api/config') {
    return jsonResponse(200, {
      supabaseUrl: env.SUPABASE_URL || '',
      supabasePublishableKey: env.SUPABASE_PUBLISHABLE_KEY || '',
    });
  }

  if (request.method === 'POST' && pathname === '/api/stt') {
    return handleStt(request, urlObj, fetchImpl);
  }

  if (request.method === 'POST' && pathname === '/api/chat') {
    return handleChat(request, fetchImpl);
  }

  if (request.method === 'POST' && pathname === '/api/tts') {
    return handleTts(request, fetchImpl);
  }

  if (pathname.startsWith('/api/')) {
    return jsonResponse(405, {
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: `Method ${request.method} is not allowed on ${pathname}.`,
      },
    });
  }

  return null;
}
