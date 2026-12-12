# Voice Chat App (Deepgram STT + OpenAI + Deepgram TTS + Supabase + Netlify)

A push-to-talk voice chat web application that captures microphone audio in the browser, transcribes speech with Deepgram (`/v1/listen`), generates conversational responses with OpenAI (`/v1/chat/completions`), synthesizes speech with Deepgram Aura-2 (`/v1/speak`), and syncs authenticated user conversations to Supabase.

## Features

- **Safe API Key Inputs**: Masked password inputs for Deepgram and OpenAI API keys with Show/Hide toggle, Clear button, and optional per-tab `sessionStorage` toggle (off by default). Keys are never saved to disk or logged by the proxy.
- **Supabase Auth & Cloud History**: Sign up / sign in with email & password. User conversations (`public.conversations`) and voice messages (`public.messages`) are stored in Supabase Postgres with strict Row-Level Security (`(select auth.uid()) = user_id`).
- **Netlify Hosting + Serverless Functions**: Serves static files from `public/` and routes `/api/*` through `netlify/functions/api.mjs` (`netlify.toml`), while also running locally on Node.js (`npm start`).
- **Push-to-Talk & Barge-In**: Hold **Hold to Talk** (mouse/touch) or hold `Space` to record, release to send, and press `Esc` or **Stop** to cancel/interrupt playback.
- **Comprehensive Error Handling**: Handles microphone permissions (`NotAllowedError`, `NotFoundError`, `NotReadableError`, permission prompt cancellation), short/silent recordings, missing or rejected API keys (`401`/`403`), rate limits (`429`), upstream timeouts/outages, long TTS text chunking (>1800 chars), and browser autoplay blocks.

## Run Locally

Requires Node.js 20+.

```bash
npm start
# or emulate Netlify locally:
npx netlify dev
```

Then open [http://localhost:3000](http://localhost:3000).

## Deploy to Netlify

```bash
npx netlify login
npx netlify deploy --prod
```

Or import `karankale-422008/test-agent-0.1` directly in the Netlify Dashboard (`netlify.toml` sets `publish = "public"` and bundles `netlify/functions/api.mjs` automatically).

After deploying, add your live `https://<your-site>.netlify.app` URL under **Supabase Dashboard → Authentication → URL Configuration → Redirect URLs** so sign-up email confirmation links redirect back cleanly.

## Run Tests

```bash
npm test
```
