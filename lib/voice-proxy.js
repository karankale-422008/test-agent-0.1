'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_AUDIO_BYTES = 25 * 1024 * 1024; // 25 MB
const MAX_JSON_BYTES = 1024 * 1024; // 1 MB
const TTS_MAX_CHUNK_CHARS = 1800; // Deepgram /v1/speak limit is 2000 chars
const UPSTREAM_TIMEOUT_MS = 45000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, concise voice assistant. Respond in natural, clear spoken language without markdown formatting, bullet symbols, or code blocks unless explicitly requested. Keep answers brief and conversational.';

/**
 * Splits text into chunks <= maxLength without breaking words unless necessary.
 * @param {string} text
 * @param {number} maxLength
 * @returns {string[]}
 */
function splitTextForTTS(text, maxLength = TTS_MAX_CHUNK_CHARS) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];
  if (cleaned.length <= maxLength) return [cleaned];

  const chunks = [];
  let remaining = cleaned;

  while (remaining.length > maxLength) {
    const slice = remaining.slice(0, maxLength);
    // Prefer paragraph break, then sentence end, then comma/space.
    let splitIdx = Math.max(
      slice.lastIndexOf('\n\n'),
      slice.lastIndexOf('. '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('? ')
    );

    if (splitIdx > Math.floor(maxLength * 0.35)) {
      splitIdx += 1; // Keep punctuation with the current chunk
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
function classifyUpstreamError(service, status, rawBody) {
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
    code = 'RATE_LIMITED';
    message = `${serviceLabel} rate limit or quota exceeded (HTTP 429). Please wait a moment and try again.`;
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readBodyBuffer(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        const err = new Error(`Payload exceeds ${maxBytes} bytes limit.`);
        err.statusCode = 413;
        err.code = 'PAYLOAD_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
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

async function handleStt(req, res, urlObj, fetchImpl) {
  const deepgramKey = sanitizeHeaderKey(req.headers['x-deepgram-key']);
  if (!deepgramKey) {
    return sendJson(res, 400, {
      error: {
        code: 'MISSING_API_KEY',
        service: 'deepgram-stt',
        message: 'Deepgram API key is required. Enter your Deepgram API key in the API Keys panel.',
      },
    });
  }

  let audioBuffer;
  try {
    audioBuffer = await readBodyBuffer(req, MAX_AUDIO_BYTES);
  } catch (err) {
    return sendJson(res, err.statusCode || 400, {
      error: {
        code: err.code || 'BODY_READ_ERROR',
        service: 'deepgram-stt',
        message: err.message || 'Failed to read audio upload.',
      },
    });
  }

  if (!audioBuffer || audioBuffer.length < 64) {
    return sendJson(res, 400, {
      error: {
        code: 'EMPTY_AUDIO',
        service: 'deepgram-stt',
        message: 'Recorded audio was empty or too short. Hold the push-to-talk button while speaking.',
      },
    });
  }

  const model = sanitizeQueryParam(urlObj.searchParams.get('model'), 'nova-3');
  const language = sanitizeQueryParam(urlObj.searchParams.get('language'), 'en');
  const contentType =
    typeof req.headers['content-type'] === 'string' && req.headers['content-type'].startsWith('audio/')
      ? req.headers['content-type']
      : 'audio/webm';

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
      body: audioBuffer,
    });
  } catch (err) {
    const isTimeout = err?.name === 'AbortError' || /timed out/i.test(err?.message || '');
    return sendJson(res, isTimeout ? 504 : 502, {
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
    return sendJson(res, errInfo.status, { error: errInfo.error });
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    return sendJson(res, 502, {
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

  return sendJson(res, 200, {
    transcript,
    confidence,
    duration,
    model,
  });
}

async function handleChat(req, res, fetchImpl) {
  const openaiKey = sanitizeHeaderKey(req.headers['x-openai-key']);
  if (!openaiKey) {
    return sendJson(res, 400, {
      error: {
        code: 'MISSING_API_KEY',
        service: 'openai',
        message: 'OpenAI API key is required. Enter your OpenAI API key in the API Keys panel.',
      },
    });
  }

  let body;
  try {
    const buf = await readBodyBuffer(req, MAX_JSON_BYTES);
    body = JSON.parse(buf.toString('utf-8'));
  } catch (err) {
    return sendJson(res, err.statusCode || 400, {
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
    return sendJson(res, 400, {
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
    return sendJson(res, isTimeout ? 504 : 502, {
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
    return sendJson(res, errInfo.status, { error: errInfo.error });
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    return sendJson(res, 502, {
      error: {
        code: 'INVALID_UPSTREAM_JSON',
        service: 'openai',
        message: 'OpenAI returned an unreadable response.',
      },
    });
  }

  const reply = data?.choices?.[0]?.message?.content?.trim();
  if (!reply) {
    return sendJson(res, 502, {
      error: {
        code: 'EMPTY_COMPLETION',
        service: 'openai',
        message: 'OpenAI returned an empty response.',
      },
    });
  }

  return sendJson(res, 200, {
    reply,
    model: data.model || model,
    usage: data.usage || null,
  });
}

async function handleTts(req, res, fetchImpl) {
  const deepgramKey = sanitizeHeaderKey(req.headers['x-deepgram-key']);
  if (!deepgramKey) {
    return sendJson(res, 400, {
      error: {
        code: 'MISSING_API_KEY',
        service: 'deepgram-tts',
        message: 'Deepgram API key is required. Enter your Deepgram API key in the API Keys panel.',
      },
    });
  }

  let body;
  try {
    const buf = await readBodyBuffer(req, MAX_JSON_BYTES);
    body = JSON.parse(buf.toString('utf-8'));
  } catch (err) {
    return sendJson(res, err.statusCode || 400, {
      error: {
        code: err.code || 'INVALID_JSON',
        service: 'deepgram-tts',
        message: err.statusCode === 413 ? err.message : 'Invalid JSON request body.',
      },
    });
  }

  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  if (!text) {
    return sendJson(res, 400, {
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
      return sendJson(res, isTimeout ? 504 : 502, {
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
      return sendJson(res, errInfo.status, { error: errInfo.error });
    }

    const arrayBuf = await upstream.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength === 0) {
      return sendJson(res, 502, {
        error: {
          code: 'EMPTY_AUDIO_RESPONSE',
          service: 'deepgram-tts',
          message: 'Deepgram Text-to-Speech returned empty audio.',
        },
      });
    }
    audioParts.push(Buffer.from(arrayBuf));
  }

  const combined = Buffer.concat(audioParts);
  res.writeHead(200, {
    'Content-Type': 'audio/mpeg',
    'Content-Length': String(combined.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(combined);
}

function serveStatic(req, res, urlPath, publicDir) {
  const safePath = urlPath === '/' ? '/index.html' : urlPath;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(safePath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  const resolvedRoot = path.resolve(publicDir);
  const resolvedTarget = path.resolve(resolvedRoot, '.' + decodedPath);

  if (!resolvedTarget.startsWith(resolvedRoot + path.sep) && resolvedTarget !== resolvedRoot) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(resolvedTarget, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolvedTarget).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(resolvedTarget).pipe(res);
  });
}

function createRequestHandler({ fetchImpl = fetch, publicDir = path.join(__dirname, '..', 'public') } = {}) {
  return async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, timestamp: new Date().toISOString() });
    }

    if (req.method === 'POST' && pathname === '/api/stt') {
      return handleStt(req, res, urlObj, fetchImpl);
    }

    if (req.method === 'POST' && pathname === '/api/chat') {
      return handleChat(req, res, fetchImpl);
    }

    if (req.method === 'POST' && pathname === '/api/tts') {
      return handleTts(req, res, fetchImpl);
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(req, res, pathname, publicDir);
    }

    return sendJson(res, 405, {
      error: {
        code: 'METHOD_NOT_ALLOWED',
        message: `Method ${req.method} is not allowed on ${pathname}.`,
      },
    });
  };
}

module.exports = {
  createRequestHandler,
  splitTextForTTS,
  classifyUpstreamError,
  DEFAULT_SYSTEM_PROMPT,
};
