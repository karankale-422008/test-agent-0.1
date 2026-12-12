export class ApiError extends Error {
  constructor({ message, code = 'API_ERROR', service = 'unknown', status = 0 }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.service = service;
    this.status = status;
  }
}

async function parseErrorResponse(res, fallbackService) {
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }

  const errObj = payload?.error;
  if (errObj && errObj.message) {
    return new ApiError({
      message: errObj.message,
      code: errObj.code || 'API_ERROR',
      service: errObj.service || fallbackService,
      status: errObj.status || res.status,
    });
  }

  return new ApiError({
    message: `Request failed with HTTP ${res.status}.`,
    code: 'HTTP_ERROR',
    service: fallbackService,
    status: res.status,
  });
}

async function safeFetch(url, options, service) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw err;
    }
    throw new ApiError({
      message: 'Could not connect to the voice server. Check your internet connection and try again.',
      code: 'CONNECTION_ERROR',
      service,
      status: 0,
    });
  }
}

export async function transcribeAudio({ blob, mimeType, deepgramKey, model, language, signal }) {
  const params = new URLSearchParams({
    model: model || 'nova-3',
    language: language || 'en',
  });

  const res = await safeFetch(
    `/api/stt?${params.toString()}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': mimeType || 'audio/webm',
        'x-deepgram-key': deepgramKey,
      },
      body: blob,
      signal,
    },
    'deepgram-stt'
  );

  if (!res.ok) {
    throw await parseErrorResponse(res, 'deepgram-stt');
  }

  return res.json();
}

export async function streamReply({
  messages,
  model,
  provider,
  systemPrompt,
  openaiKey,
  signal,
  onDelta,
}) {
  const fallbackService =
    provider === 'openrouter' || openaiKey?.startsWith('sk-or-') ? 'openrouter' : 'openai';

  const res = await safeFetch(
    '/api/chat',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-openai-key': openaiKey,
      },
      body: JSON.stringify({ messages, model, provider, systemPrompt, stream: true }),
      signal,
    },
    fallbackService
  );

  if (!res.ok) {
    throw await parseErrorResponse(res, fallbackService);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('text/event-stream') || !res.body) {
    const json = await res.json();
    if (json.reply && onDelta) onDelta(json.reply, json.model || model);
    return json;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let fullText = '';
  let resolvedModel = model;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const payloadStr = line.slice(5).trim();
        if (!payloadStr) continue;

        let evt;
        try {
          evt = JSON.parse(payloadStr);
        } catch {
          continue;
        }

        if (evt.model) resolvedModel = evt.model;

        if (evt.type === 'error') {
          throw new ApiError({
            message: evt.message || 'Streaming LLM error.',
            code: 'STREAM_ERROR',
            service: fallbackService,
            status: 502,
          });
        }

        if (evt.type === 'delta' && typeof evt.text === 'string' && evt.text.length > 0) {
          fullText += evt.text;
          if (onDelta) onDelta(evt.text, resolvedModel);
        }

        if (evt.type === 'done') {
          return { reply: fullText.trim(), model: resolvedModel };
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return { reply: fullText.trim(), model: resolvedModel };
}

export async function synthesizeSpeech({ text, voice, deepgramKey, signal }) {
  const res = await safeFetch(
    '/api/tts',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-deepgram-key': deepgramKey,
      },
      body: JSON.stringify({ text, voice }),
      signal,
    },
    'deepgram-tts'
  );

  if (!res.ok) {
    throw await parseErrorResponse(res, 'deepgram-tts');
  }

  return res.blob();
}

/**
 * Splits streaming LLM text deltas into speakable sentences as early as possible
 * so TTS synthesis can overlap with token generation.
 */
export class SentenceStreamBuffer {
  constructor(onSentence) {
    this.buffer = '';
    this.onSentence = onSentence;
  }

  push(delta) {
    this.buffer += delta;
    this.#drain(false);
  }

  flush() {
    this.#drain(true);
  }

  #drain(force) {
    while (true) {
      const sentenceBoundary = /[.!?]["')\]]*(?:\s+|$)|\n+/.exec(this.buffer);
      if (sentenceBoundary && sentenceBoundary.index + sentenceBoundary[0].length >= 16) {
        const end = sentenceBoundary.index + sentenceBoundary[0].length;
        const chunk = this.buffer.slice(0, end).trim();
        this.buffer = this.buffer.slice(end);
        if (chunk) this.onSentence(chunk);
        continue;
      }

      if (this.buffer.length >= 160) {
        const slice = this.buffer.slice(0, 160);
        const softBreak = Math.max(slice.lastIndexOf(', '), slice.lastIndexOf('; '), slice.lastIndexOf(' '));
        const cut = softBreak > 40 ? softBreak + 1 : 160;
        const chunk = this.buffer.slice(0, cut).trim();
        this.buffer = this.buffer.slice(cut);
        if (chunk) this.onSentence(chunk);
        continue;
      }

      if (force) {
        const tail = this.buffer.trim();
        this.buffer = '';
        if (tail) this.onSentence(tail);
      }
      break;
    }
  }
}
