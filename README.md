# Voice Chat App (Deepgram STT + OpenAI + Deepgram TTS + Supabase + Cloudflare Workers)

A push-to-talk voice chat web application that captures microphone audio in the browser, transcribes speech with Deepgram (`/v1/listen`), generates conversational responses with OpenAI (`/v1/chat/completions`), synthesizes speech with Deepgram Aura-2 (`/v1/speak`), and syncs authenticated user conversations to Supabase.

## Features

- **Safe API Key Inputs**: Masked password inputs for Deepgram and OpenAI API keys with Show/Hide toggle, Clear button, and optional per-tab `sessionStorage` toggle (off by default). Keys are never saved to disk or logged by the proxy.
- **Supabase Auth & Cloud History**: Sign up / sign in with email & password. User conversations (`public.conversations`) and voice messages (`public.messages`) are stored in Supabase Postgres with strict Row-Level Security (`(select auth.uid()) = user_id`).
- **Cloudflare Workers + Static Assets**: Runs at the edge via `src/worker.js` + `wrangler.jsonc`, and also runs locally with Node.js (`npm start`).
- **Push-to-Talk & Barge-In**: Hold **Hold to Talk** (mouse/touch) or hold `Space` to record, release to send, and press `Esc` or **Stop** to cancel/interrupt playback.
- **Comprehensive Error Handling**: Handles microphone permissions (`NotAllowedError`, `NotFoundError`, `NotReadableError`, permission prompt cancellation), short/silent recordings, missing or rejected API keys (`401`/`403`), rate limits (`429`), upstream timeouts/outages, long TTS text chunking (>1800 chars), and browser autoplay blocks.

## Run Locally

Requires Node.js 20+.

```bash
npm start
# or run locally with Wrangler Workers runtime:
npm run dev:worker
```

Then open [http://localhost:3000](http://localhost:3000) (or Wrangler's local URL).

## Deploy to Cloudflare Workers

```bash
npx wrangler login
npm run deploy
```

Also add your deployed `*.workers.dev` URL to **Supabase Dashboard → Authentication → URL Configuration → Redirect URLs** so email confirmation links redirect back to your live app.

## Run Tests

```bash
npm test
```
