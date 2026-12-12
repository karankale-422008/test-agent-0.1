# Voice Chat App (Deepgram STT + OpenAI + Deepgram TTS)

A local push-to-talk voice chat web application that captures microphone audio in the browser, transcribes speech with Deepgram (`/v1/listen`), generates conversational responses with OpenAI (`/v1/chat/completions`), synthesizes speech with Deepgram Aura-2 (`/v1/speak`), and plays the audio response back to the user.

## Features

- **Safe API Key Inputs**: Masked password inputs for Deepgram and OpenAI API keys with Show/Hide toggle, Clear button, and optional per-tab `sessionStorage` toggle (off by default). Keys are never saved to disk or logged by the local proxy.
- **Push-to-Talk & Barge-In**: Hold the **Hold to Talk** button (mouse/touch) or hold `Space` to record, release to send, and press `Esc` or **Stop** to cancel/interrupt playback.
- **Live Audio Feedback**: Real-time waveform visualizer during recording and speech playback, recording timer, and a 5-stage pipeline indicator (`Listening → Transcribing → Thinking → Synthesizing → Speaking`).
- **Comprehensive Error Handling**: Handles browser microphone permissions (`NotAllowedError`, `NotFoundError`, `NotReadableError`, permission prompt cancellation), short/silent recordings, missing/invalid API keys (`401`/`403`), rate limits (`429`), upstream timeouts/outages, long TTS text chunking (>1800 chars), and browser autoplay blocks.

## Run Locally

Requires Node.js 20+.

```bash
npm start
```

Then open [http://localhost:3000](http://localhost:3000) in your browser.

## Run Tests

```bash
npm test
```
