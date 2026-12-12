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
      message: 'Could not connect to the local voice server. Verify the server is running and try again.',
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

export async function generateReply({ messages, model, provider, systemPrompt, openaiKey, signal }) {
  const res = await safeFetch(
    '/api/chat',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-openai-key': openaiKey,
      },
      body: JSON.stringify({ messages, model, provider, systemPrompt }),
      signal,
    },
    provider === 'openrouter' || openaiKey?.startsWith('sk-or-') ? 'openrouter' : 'openai'
  );

  if (!res.ok) {
    throw await parseErrorResponse(
      res,
      provider === 'openrouter' || openaiKey?.startsWith('sk-or-') ? 'openrouter' : 'openai'
    );
  }

  return res.json();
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
