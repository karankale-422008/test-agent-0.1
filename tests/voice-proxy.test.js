import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createRequestHandler,
  splitTextForTTS,
  classifyUpstreamError,
} from '../lib/voice-proxy.js';
import { isLikelyEcho } from '../public/audio.js';
import netlifyApiHandler, { config as netlifyApiConfig } from '../netlify/functions/api.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function startTestServer(fetchImpl) {
  return new Promise((resolve) => {
    const handler = createRequestHandler({
      fetchImpl,
      publicDir: PUBLIC_DIR,
      env: {
        SUPABASE_URL: 'https://example.supabase.co',
        SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
      },
    });
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
      });
    });
  });
}

test('splitTextForTTS returns single chunk when within limit', () => {
  const chunks = splitTextForTTS('Hello world. How are you?', 1800);
  assert.deepEqual(chunks, ['Hello world. How are you?']);
});

test('splitTextForTTS splits long text cleanly on sentence boundaries', () => {
  const sentence = 'This is a clear spoken sentence for testing chunking. ';
  const longText = sentence.repeat(50);
  const chunks = splitTextForTTS(longText, 500);
  assert.ok(chunks.length > 4);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 500);
  }
});

test('classifyUpstreamError maps 401/429/500 clearly without exposing keys', () => {
  const authErr = classifyUpstreamError('openai', 401, JSON.stringify({ error: { message: 'Incorrect API key' } }));
  assert.equal(authErr.status, 401);
  assert.equal(authErr.error.code, 'INVALID_API_KEY');
  assert.equal(authErr.error.service, 'openai');

  const rateErr = classifyUpstreamError('deepgram-stt', 429, '{}');
  assert.equal(rateErr.status, 429);
  assert.equal(rateErr.error.code, 'RATE_LIMITED');

  const quotaErr = classifyUpstreamError(
    'openai',
    429,
    JSON.stringify({
      error: {
        message: 'You exceeded your current quota, please check your plan and billing details.',
        code: 'insufficient_quota',
      },
    })
  );
  assert.equal(quotaErr.status, 429);
  assert.equal(quotaErr.error.code, 'INSUFFICIENT_QUOTA');
  assert.match(quotaErr.error.message, /quota/i);

  const serverErr = classifyUpstreamError('deepgram-tts', 503, 'Service unavailable');
  assert.equal(serverErr.status, 503);
  assert.equal(serverErr.error.code, 'UPSTREAM_UNAVAILABLE');
});

test('GET /api/health, /api/config, and static files serve properly and block path traversal', async (t) => {
  const { server, baseUrl } = await startTestServer(async () => new Response('{}'));
  t.after(() => server.close());

  const healthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.ok, true);

  const configRes = await fetch(`${baseUrl}/api/config`);
  assert.equal(configRes.status, 200);
  const configJson = await configRes.json();
  assert.equal(configJson.supabaseUrl, 'https://example.supabase.co');
  assert.equal(configJson.supabasePublishableKey, 'sb_publishable_test');

  const indexRes = await fetch(`${baseUrl}/`);
  assert.equal(indexRes.status, 200);
  assert.match(indexRes.headers.get('content-type'), /text\/html/);
  const html = await indexRes.text();
  assert.match(html, /Voice Live/);

  for (const [assetPath, expectedMime] of [
    ['/styles.css', /text\/css/],
    ['/app.js', /application\/javascript/],
    ['/audio.js', /application\/javascript/],
    ['/api.js', /application\/javascript/],
    ['/supabase-client.js', /application\/javascript/],
  ]) {
    const res = await fetch(`${baseUrl}${assetPath}`);
    assert.equal(res.status, 200, `${assetPath} should return 200`);
    assert.match(res.headers.get('content-type'), expectedMime);
  }

  const traversalRes = await fetch(`${baseUrl}/../server.js`);
  assert.ok(traversalRes.status === 403 || traversalRes.status === 404);
});

test('Netlify Function handler routes /api/* and returns runtime metadata and config', async () => {
  assert.equal(netlifyApiConfig.path, '/api/*');

  const healthRes = await netlifyApiHandler(new Request('https://example.netlify.app/api/health'));
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.runtime, 'netlify-function');

  const configRes = await netlifyApiHandler(new Request('https://example.netlify.app/api/config'));
  assert.equal(configRes.status, 200);
  const cfg = await configRes.json();
  assert.match(cfg.supabaseUrl, /^https:\/\/.+\.supabase\.co$/);
  assert.ok(cfg.supabasePublishableKey.startsWith('sb_publishable_'));
});

test('POST /api/stt validates keys, audio, forwards to Deepgram, and handles errors', async (t) => {
  let capturedUrl = '';
  let capturedHeaders = null;
  let nextMode = 'ok';

  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedHeaders = options.headers;
    if (nextMode === 'unauth') {
      return new Response(JSON.stringify({ err_msg: 'Invalid credentials' }), { status: 401 });
    }
    if (nextMode === 'network_fail') {
      throw new Error('ECONNRESET');
    }
    return new Response(
      JSON.stringify({
        metadata: { duration: 1.8 },
        results: {
          channels: [
            {
              alternatives: [{ transcript: 'Hello from microphone', confidence: 0.98 }],
            },
          ],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const { server, baseUrl } = await startTestServer(mockFetch);
  t.after(() => server.close());

  const missingKeyRes = await fetch(`${baseUrl}/api/stt`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm' },
    body: Buffer.alloc(128, 1),
  });
  assert.equal(missingKeyRes.status, 400);
  const missingKeyJson = await missingKeyRes.json();
  assert.equal(missingKeyJson.error.code, 'MISSING_API_KEY');

  const emptyAudioRes = await fetch(`${baseUrl}/api/stt`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'x-deepgram-key': 'dg-test-key' },
    body: Buffer.alloc(10),
  });
  assert.equal(emptyAudioRes.status, 400);
  const emptyAudioJson = await emptyAudioRes.json();
  assert.equal(emptyAudioJson.error.code, 'EMPTY_AUDIO');

  const okRes = await fetch(`${baseUrl}/api/stt?model=nova-3&language=en`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'x-deepgram-key': 'dg-test-key' },
    body: Buffer.alloc(256, 2),
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.transcript, 'Hello from microphone');
  assert.equal(okJson.confidence, 0.98);
  assert.match(capturedUrl, /api\.deepgram\.com\/v1\/listen/);
  assert.equal(capturedHeaders.Authorization, 'Token dg-test-key');

  nextMode = 'unauth';
  const unauthRes = await fetch(`${baseUrl}/api/stt`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'x-deepgram-key': 'bad-key' },
    body: Buffer.alloc(256, 2),
  });
  assert.equal(unauthRes.status, 401);
  const unauthJson = await unauthRes.json();
  assert.equal(unauthJson.error.code, 'INVALID_API_KEY');

  nextMode = 'network_fail';
  const netRes = await fetch(`${baseUrl}/api/stt`, {
    method: 'POST',
    headers: { 'Content-Type': 'audio/webm', 'x-deepgram-key': 'dg-test-key' },
    body: Buffer.alloc(256, 2),
  });
  assert.equal(netRes.status, 502);
  const netJson = await netRes.json();
  assert.equal(netJson.error.code, 'NETWORK_ERROR');
});

test('POST /api/chat validates keys/messages, calls OpenAI, and maps errors', async (t) => {
  let capturedBody = null;
  let nextStatus = 200;

  const mockFetch = async (_url, options) => {
    capturedBody = JSON.parse(options.body);
    if (nextStatus === 429) {
      return new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), { status: 429 });
    }
    return new Response(
      JSON.stringify({
        model: 'gpt-4o-mini',
        choices: [{ message: { content: 'Hi there! How can I help today?' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const { server, baseUrl } = await startTestServer(mockFetch);
  t.after(() => server.close());

  const noKeyRes = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Hello' }] }),
  });
  assert.equal(noKeyRes.status, 400);

  const okRes = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-openai-key': 'sk-test' },
    body: JSON.stringify({
      model: 'gpt-4o-mini',
      systemPrompt: 'Be concise.',
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.reply, 'Hi there! How can I help today?');
  assert.equal(capturedBody.messages[0].role, 'system');
  assert.equal(capturedBody.messages[0].content, 'Be concise.');

  nextStatus = 429;
  const rateRes = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-openai-key': 'sk-test' },
    body: JSON.stringify({ messages: [{ role: 'user', content: 'Hello' }] }),
  });
  assert.equal(rateRes.status, 429);
  const rateJson = await rateRes.json();
  assert.equal(rateJson.error.code, 'RATE_LIMITED');
});

test('POST /api/chat auto-routes sk-or- keys to OpenRouter with prefixed models', async (t) => {
  let capturedUrl = '';
  let capturedBody = null;

  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedBody = JSON.parse(options.body);
    return new Response(
      JSON.stringify({
        model: capturedBody.model,
        choices: [{ message: { content: 'Hello from OpenRouter!' } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const { server, baseUrl } = await startTestServer(mockFetch);
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-openai-key': 'sk-or-v1-test-key' },
    body: JSON.stringify({
      provider: 'auto',
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.provider, 'openrouter');
  assert.equal(json.reply, 'Hello from OpenRouter!');
  assert.equal(capturedUrl, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(capturedBody.model, 'openai/gpt-4o-mini');

  const freeRes = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-openai-key': 'sk-or-v1-test-key' },
    body: JSON.stringify({
      provider: 'openrouter',
      model: 'openrouter/free',
      messages: [{ role: 'user', content: 'Hello' }],
    }),
  });
  assert.equal(freeRes.status, 200);
  assert.equal(capturedBody.model, 'openrouter/free');
});

test('POST /api/chat supports SSE streaming responses', async (t) => {
  const sseChunks = [
    'data: {"model":"openai/gpt-4o-mini","choices":[{"delta":{"content":"Hello "}}]}\n\n',
    'data: {"model":"openai/gpt-4o-mini","choices":[{"delta":{"content":"there!"}}]}\n\n',
    'data: [DONE]\n\n',
  ];

  const mockFetch = async (_url, options) => {
    const parsed = JSON.parse(options.body);
    assert.equal(parsed.stream, true);
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  };

  const { server, baseUrl } = await startTestServer(mockFetch);
  t.after(() => server.close());

  const res = await fetch(`${baseUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-openai-key': 'sk-or-v1-test-key' },
    body: JSON.stringify({
      stream: true,
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'Hi' }],
    }),
  });

  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const bodyText = await res.text();
  assert.match(bodyText, /"type":"delta","text":"Hello "/);
  assert.match(bodyText, /"type":"delta","text":"there!"/);
  assert.match(bodyText, /"type":"done"/);
});

test('isLikelyEcho filters AI speaker echo while allowing real user barge-in speech', () => {
  const aiText = 'Today the weather in Tokyo is sunny with clear blue skies.';
  assert.equal(isLikelyEcho('sunny with clear', aiText), true);
  assert.equal(isLikelyEcho('Wait', aiText), false);
  assert.equal(isLikelyEcho('Stop', aiText), false);
  assert.equal(isLikelyEcho('Actually tell me about London', aiText), false);
  assert.equal(isLikelyEcho('No wait what about tomorrow', aiText), false);
});

test('POST /api/tts chunks long text and returns concatenated audio/mpeg', async (t) => {
  let ttsCalls = 0;

  const mockFetch = async () => {
    ttsCalls += 1;
    return new Response(Buffer.from(`MP3_CHUNK_${ttsCalls}_`), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
  };

  const { server, baseUrl } = await startTestServer(mockFetch);
  t.after(() => server.close());

  const longReply = 'This is a sentence that will be synthesized into spoken audio. '.repeat(40);
  const res = await fetch(`${baseUrl}/api/tts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-deepgram-key': 'dg-test-key' },
    body: JSON.stringify({ text: longReply, voice: 'aura-2-thalia-en' }),
  });

  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.ok(ttsCalls >= 2);
  assert.equal(buf.toString('utf-8'), 'MP3_CHUNK_1_MP3_CHUNK_2_');
});
