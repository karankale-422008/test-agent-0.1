const PREFERRED_MIME_TYPES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

export function checkAudioSupport() {
  if (!window.isSecureContext) {
    return {
      supported: false,
      reason: 'Microphone access requires a secure context (http://localhost or HTTPS).',
    };
  }
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return {
      supported: false,
      reason: 'This browser does not support microphone capture (navigator.mediaDevices.getUserMedia).',
    };
  }
  if (typeof MediaRecorder === 'undefined') {
    return {
      supported: false,
      reason: 'This browser does not support MediaRecorder for capturing audio.',
    };
  }
  return { supported: true, reason: '' };
}

export async function queryMicPermission() {
  if (!navigator.permissions || typeof navigator.permissions.query !== 'function') {
    return { state: 'unknown', statusObj: null };
  }
  try {
    const statusObj = await navigator.permissions.query({ name: 'microphone' });
    return { state: statusObj.state, statusObj };
  } catch {
    return { state: 'unknown', statusObj: null };
  }
}

export function describeMicError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Microphone permission was denied. Allow microphone access in your browser site settings and try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was detected. Connect a microphone and verify your OS audio input settings.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Your microphone is busy or unavailable (possibly in use by another application).';
  }
  if (name === 'SecurityError') {
    return 'Microphone access was blocked by browser security policy. Open the app over http://localhost or HTTPS.';
  }
  if (name === 'AbortError') {
    return 'Microphone initialization was interrupted. Please try again.';
  }
  return err?.message || 'Unable to access the microphone.';
}

export function pickSupportedMimeType() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  for (const type of PREFERRED_MIME_TYPES) {
    if (MediaRecorder.isTypeSupported(type)) {
      return type;
    }
  }
  return '';
}

export class GeminiOrbVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.mode = 'idle'; // idle | connecting | listening | thinking | speaking | muted
    this.analyser = null;
    this.freqData = null;
    this.level = 0;
    this.targetLevel = 0;
    this.phase = 0;
    this.rafId = null;
    this.#startLoop();
  }

  setMode(mode) {
    this.mode = mode;
  }

  attachAnalyser(analyser) {
    this.analyser = analyser;
    this.freqData = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
  }

  detachAnalyser() {
    this.analyser = null;
    this.freqData = null;
    this.targetLevel = 0;
  }

  destroy() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  #startLoop() {
    const render = () => {
      this.rafId = requestAnimationFrame(render);
      this.phase += this.mode === 'thinking' ? 0.08 : this.mode === 'speaking' ? 0.065 : 0.032;

      if (this.analyser && this.freqData && (this.mode === 'listening' || this.mode === 'recording')) {
        this.analyser.getByteFrequencyData(this.freqData);
        let sum = 0;
        const count = Math.min(24, this.freqData.length);
        for (let i = 0; i < count; i += 1) {
          sum += this.freqData[i];
        }
        this.targetLevel = Math.min(1, (sum / (count * 255)) * 1.9);
      } else if (this.mode === 'speaking') {
        this.targetLevel = 0.48 + Math.sin(this.phase * 2.7) * 0.22 + Math.cos(this.phase * 4.3) * 0.14;
      } else if (this.mode === 'thinking' || this.mode === 'connecting') {
        this.targetLevel = 0.25 + Math.sin(this.phase * 2.0) * 0.1;
      } else {
        this.targetLevel = 0.06 + Math.sin(this.phase) * 0.04;
      }

      this.level += (this.targetLevel - this.level) * 0.18;
      this.#draw();
    };
    render();
  }

  #palette() {
    switch (this.mode) {
      case 'listening':
      case 'recording':
        return { c1: '#38bdf8', c2: '#4285f4', c3: '#6366f1', glow: 'rgba(56, 189, 248, 0.42)' };
      case 'speaking':
        return { c1: '#2dd4bf', c2: '#38bdf8', c3: '#818cf8', glow: 'rgba(45, 212, 191, 0.45)' };
      case 'thinking':
      case 'connecting':
        return { c1: '#a855f7', c2: '#6366f1', c3: '#38bdf8', glow: 'rgba(168, 85, 247, 0.4)' };
      case 'muted':
        return { c1: '#64748b', c2: '#475569', c3: '#334155', glow: 'rgba(100, 116, 139, 0.22)' };
      default:
        return { c1: '#4285f4', c2: '#6366f1', c3: '#38bdf8', glow: 'rgba(66, 133, 244, 0.28)' };
    }
  }

  #draw() {
    if (!this.ctx || !this.canvas) return;
    const { width, height } = this.canvas;
    const cx = width / 2;
    const cy = height / 2;
    const ctx = this.ctx;
    ctx.clearRect(0, 0, width, height);

    const { c1, c2, c3, glow } = this.#palette();
    const baseRadius = Math.min(width, height) * 0.26;
    const radius = baseRadius + this.level * 18;

    // Outer ambient aura
    const aura = ctx.createRadialGradient(cx, cy, radius * 0.35, cx, cy, radius * 1.9);
    aura.addColorStop(0, glow);
    aura.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = aura;
    ctx.beginPath();
    ctx.arc(cx, cy, radius * 1.9, 0, Math.PI * 2);
    ctx.fill();

    // Organic wave rings
    const ringCount = this.mode === 'idle' || this.mode === 'muted' ? 1 : 2;
    for (let r = 0; r < ringCount; r += 1) {
      ctx.beginPath();
      const ringRadius = radius * (1.16 + r * 0.18);
      const amp = 3 + this.level * (7 + r * 4);
      const points = 64;
      for (let i = 0; i <= points; i += 1) {
        const angle = (i / points) * Math.PI * 2;
        const offset =
          Math.sin(angle * 3 + this.phase * (1.6 + r * 0.6)) * amp * 0.6 +
          Math.cos(angle * 5 - this.phase * 1.2) * amp * 0.4;
        const x = cx + Math.cos(angle) * (ringRadius + offset);
        const y = cy + Math.sin(angle) * (ringRadius + offset);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.strokeStyle = r === 0 ? c1 : c3;
      ctx.globalAlpha = 0.42 - r * 0.16;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Core gradient sphere
    const ox = Math.cos(this.phase) * 10;
    const oy = Math.sin(this.phase * 0.8) * 10;
    const coreGrad = ctx.createLinearGradient(cx - radius + ox, cy - radius + oy, cx + radius, cy + radius);
    coreGrad.addColorStop(0, c1);
    coreGrad.addColorStop(0.55, c2);
    coreGrad.addColorStop(1, c3);

    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();

    // Inner specular highlight
    const spec = ctx.createRadialGradient(
      cx - radius * 0.3,
      cy - radius * 0.32,
      2,
      cx,
      cy,
      radius
    );
    spec.addColorStop(0, 'rgba(255, 255, 255, 0.48)');
    spec.addColorStop(0.45, 'rgba(255, 255, 255, 0.08)');
    spec.addColorStop(1, 'rgba(0, 0, 0, 0.18)');
    ctx.fillStyle = spec;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fill();
  }
}

const BARGE_IN_COMMAND_WORDS = new Set([
  'stop',
  'wait',
  'hey',
  'no',
  'yes',
  'hold',
  'cancel',
  'excuse',
  'sorry',
  'hello',
  'ok',
  'okay',
  'listen',
  'pause',
  'quiet',
]);

function normalizeSpeechText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isLikelyEcho(spokenText, aiText) {
  const spokenNorm = normalizeSpeechText(spokenText);
  const aiNorm = normalizeSpeechText(aiText);
  if (!spokenNorm || !aiNorm) return false;

  const spokenWords = spokenNorm.split(' ');
  if (spokenWords.length === 1) {
    const word = spokenWords[0];
    if (BARGE_IN_COMMAND_WORDS.has(word)) return false;
    return word.length >= 6 && aiNorm.split(' ').includes(word);
  }

  if (aiNorm.includes(spokenNorm)) {
    return true;
  }

  const aiWordSet = new Set(aiNorm.split(' '));
  let matched = 0;
  for (const w of spokenWords) {
    if (aiWordSet.has(w)) matched += 1;
  }
  return matched / spokenWords.length >= 0.85;
}

export class LiveDeepgramCallSession {
  constructor({ orb, onInterim, onUtterance, onBargeIn, onConnected, onError, onClose } = {}) {
    this.orb = orb || null;
    this.onInterim = onInterim || (() => {});
    this.onUtterance = onUtterance || (() => {});
    this.onBargeIn = onBargeIn || (() => {});
    this.onConnected = onConnected || (() => {});
    this.onError = onError || (() => {});
    this.onClose = onClose || (() => {});

    this.stream = null;
    this.audioCtx = null;
    this.recorder = null;
    this.socket = null;
    this.keepAliveTimer = null;
    this.settleTimer = null;

    this.active = false;
    this.aiResponding = false;
    this.currentAiText = '';
    this.bargeInTriggered = false;
    this.muted = false;
    this.finalParts = [];
    this.latestInterim = '';
    this.openedOnce = false;
  }

  async start({ deepgramKey, model = 'nova-3', language = 'en' }) {
    const support = checkAudioSupport();
    if (!support.supported) {
      throw new Error(support.reason);
    }

    this.stop();
    this.active = true;
    this.aiResponding = false;
    this.currentAiText = '';
    this.bargeInTriggered = false;
    this.muted = false;
    this.finalParts = [];
    this.latestInterim = '';
    this.openedOnce = false;

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      this.active = false;
      throw new Error(describeMicError(err));
    }

    if (!this.active) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
      return;
    }

    // Attach live mic analyser to orb
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx && this.orb) {
        this.audioCtx = new AudioCtx();
        const source = this.audioCtx.createMediaStreamSource(this.stream);
        const analyser = this.audioCtx.createAnalyser();
        analyser.fftSize = 128;
        source.connect(analyser);
        this.orb.attachAnalyser(analyser);
      }
    } catch {
      // Visualizer fallback works without analyser
    }

    const wsUrl = new URL('wss://api.deepgram.com/v1/listen');
    wsUrl.searchParams.set('model', model || 'nova-3');
    wsUrl.searchParams.set('interim_results', 'true');
    wsUrl.searchParams.set('smart_format', 'true');
    wsUrl.searchParams.set('endpointing', '400');
    wsUrl.searchParams.set('utterance_end_ms', '1000');
    wsUrl.searchParams.set('vad_events', 'true');
    if (language && language !== 'auto') {
      wsUrl.searchParams.set('language', language);
    } else {
      wsUrl.searchParams.set('language', 'multi');
    }

    await new Promise((resolve, reject) => {
      const socket = new WebSocket(wsUrl.toString(), ['token', deepgramKey]);
      this.socket = socket;
      let settled = false;

      const connectTimeout = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Timed out connecting to Deepgram live stream.'));
          this.stop();
        }
      }, 10000);

      socket.onopen = () => {
        clearTimeout(connectTimeout);
        this.openedOnce = true;
        if (!this.active) {
          socket.close();
          return;
        }
        this.#startMediaRecorder();
        this.keepAliveTimer = setInterval(() => {
          if (this.socket && this.socket.readyState === WebSocket.OPEN && this.muted) {
            this.socket.send(JSON.stringify({ type: 'KeepAlive' }));
          }
        }, 4500);
        if (!settled) {
          settled = true;
          this.onConnected();
          resolve();
        }
      };

      socket.onmessage = (event) => {
        this.#handleMessage(event.data);
      };

      socket.onerror = () => {
        clearTimeout(connectTimeout);
        if (!settled) {
          settled = true;
          const err = new Error(
            'Deepgram live WebSocket connection failed. Verify your Deepgram API key and internet connection.'
          );
          reject(err);
        } else if (this.active) {
          this.onError(new Error('Live Deepgram stream encountered a connection error.'));
        }
      };

      socket.onclose = (event) => {
        clearTimeout(connectTimeout);
        if (!settled) {
          settled = true;
          reject(
            new Error(
              event.code === 1008 || !this.openedOnce
                ? 'Deepgram rejected the live connection. Check your Deepgram API key.'
                : 'Deepgram live connection closed unexpectedly.'
            )
          );
          return;
        }
        if (this.active) {
          this.stop();
          this.onClose(event);
        }
      };
    });
  }

  #startMediaRecorder() {
    const mimeType = pickSupportedMimeType();
    this.recorder = mimeType
      ? new MediaRecorder(this.stream, { mimeType })
      : new MediaRecorder(this.stream);

    this.recorder.ondataavailable = (event) => {
      if (!this.active || this.muted || !event.data || event.data.size === 0) {
        return;
      }
      if (this.socket && this.socket.readyState === WebSocket.OPEN) {
        this.socket.send(event.data);
      }
    };

    this.recorder.start(100);
  }

  #handleMessage(raw) {
    if (!this.active || this.muted) return;

    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }

    if (data.type === 'UtteranceEnd') {
      this.#flushUtterance();
      return;
    }

    const transcript = data?.channel?.alternatives?.[0]?.transcript;
    if (typeof transcript !== 'string') return;
    const cleaned = transcript.trim();

    if (this.aiResponding) {
      if (!cleaned) return;
      if (isLikelyEcho(cleaned, this.currentAiText)) {
        return;
      }
      if (!this.bargeInTriggered) {
        this.bargeInTriggered = true;
        this.aiResponding = false;
        this.onBargeIn(cleaned);
      }
    }

    if (data.is_final) {
      if (cleaned) {
        this.finalParts.push(cleaned);
      }
      this.latestInterim = '';
      const combined = this.finalParts.join(' ').trim();
      if (combined) {
        this.onInterim(combined, true);
      }

      if (data.speech_final && combined) {
        this.#flushUtterance();
      } else if (combined) {
        clearTimeout(this.settleTimer);
        this.settleTimer = setTimeout(() => {
          this.#flushUtterance();
        }, 700);
      }
    } else if (cleaned) {
      clearTimeout(this.settleTimer);
      this.latestInterim = cleaned;
      const preview = [...this.finalParts, cleaned].join(' ').trim();
      this.onInterim(preview, false);
    }
  }

  #flushUtterance() {
    clearTimeout(this.settleTimer);
    if (!this.active) return;

    const combined = [...this.finalParts, this.latestInterim].join(' ').trim();
    this.finalParts = [];
    this.latestInterim = '';

    if (combined) {
      if (this.aiResponding && isLikelyEcho(combined, this.currentAiText)) {
        return;
      }
      this.onUtterance(combined);
    }
  }

  setAiResponseState({ active, text = '' } = {}) {
    this.aiResponding = Boolean(active);
    this.currentAiText = text || '';
    if (!active) {
      this.bargeInTriggered = false;
    } else {
      // Clear any pre-response user transcript buffers without dropping active barge-in speech
      clearTimeout(this.settleTimer);
      this.finalParts = [];
      this.latestInterim = '';
      this.bargeInTriggered = false;
    }
  }

  updateAiResponseText(text = '') {
    this.currentAiText = text || '';
  }

  setMuted(muted) {
    this.muted = muted;
    if (muted) {
      clearTimeout(this.settleTimer);
      this.finalParts = [];
      this.latestInterim = '';
    }
    if (this.stream) {
      this.stream.getAudioTracks().forEach((track) => {
        track.enabled = !muted;
      });
    }
  }

  stop() {
    this.active = false;
    clearTimeout(this.keepAliveTimer);
    clearTimeout(this.settleTimer);
    this.keepAliveTimer = null;
    this.settleTimer = null;

    if (this.recorder) {
      try {
        if (this.recorder.state !== 'inactive') {
          this.recorder.stop();
        }
      } catch {
        // Ignore stop errors
      }
      this.recorder = null;
    }

    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      try {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(JSON.stringify({ type: 'CloseStream' }));
        }
        sock.close();
      } catch {
        // Ignore close errors
      }
    }

    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }

    if (this.orb) {
      this.orb.detachAnalyser();
    }

    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }

    this.finalParts = [];
    this.latestInterim = '';
  }
}

export class AudioRecorder {
  constructor({ orb } = {}) {
    this.orb = orb || null;
    this.stream = null;
    this.recorder = null;
    this.audioCtx = null;
    this.chunks = [];
    this.mimeType = '';
    this.startedAt = 0;
    this.pendingRelease = false;
    this.isInitializing = false;
    this.isRecording = false;
  }

  async requestPermissionOnly() {
    const support = checkAudioSupport();
    if (!support.supported) {
      throw new Error(support.reason);
    }
    let tempStream = null;
    try {
      tempStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      return true;
    } catch (err) {
      throw new Error(describeMicError(err));
    } finally {
      if (tempStream) {
        tempStream.getTracks().forEach((t) => t.stop());
      }
    }
  }

  async start() {
    const support = checkAudioSupport();
    if (!support.supported) {
      throw new Error(support.reason);
    }

    if (this.isRecording || this.isInitializing) {
      return { started: false };
    }

    this.pendingRelease = false;
    this.isInitializing = true;
    this.chunks = [];

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      this.isInitializing = false;
      throw new Error(describeMicError(err));
    }

    if (this.pendingRelease) {
      this.isInitializing = false;
      stream.getTracks().forEach((t) => t.stop());
      return { started: false, cancelledDuringPrompt: true };
    }

    this.stream = stream;
    this.mimeType = pickSupportedMimeType();

    try {
      this.recorder = this.mimeType
        ? new MediaRecorder(stream, { mimeType: this.mimeType })
        : new MediaRecorder(stream);
    } catch (err) {
      this.cleanup();
      this.isInitializing = false;
      throw new Error(`Failed to initialize audio recorder: ${err?.message || err}`);
    }

    this.recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) {
        this.chunks.push(event.data);
      }
    };

    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx && this.orb) {
        this.audioCtx = new AudioCtx();
        const source = this.audioCtx.createMediaStreamSource(stream);
        const analyser = this.audioCtx.createAnalyser();
        analyser.fftSize = 128;
        source.connect(analyser);
        this.orb.attachAnalyser(analyser);
      }
    } catch {
      // Non-fatal
    }

    this.startedAt = Date.now();
    this.isInitializing = false;
    this.isRecording = true;
    this.recorder.start(100);

    return { started: true };
  }

  async stop() {
    if (this.isInitializing) {
      this.pendingRelease = true;
      return { cancelled: true, tooShort: false, blob: null };
    }

    if (!this.isRecording || !this.recorder) {
      return { cancelled: true, tooShort: false, blob: null };
    }

    const durationMs = Date.now() - this.startedAt;
    const recorder = this.recorder;

    const blob = await new Promise((resolve, reject) => {
      let finished = false;
      recorder.onstop = () => {
        if (finished) return;
        finished = true;
        const finalType = recorder.mimeType || this.mimeType || 'audio/webm';
        resolve(new Blob(this.chunks, { type: finalType }));
      };
      recorder.onerror = (event) => {
        if (finished) return;
        finished = true;
        reject(event?.error || new Error('Recording failed.'));
      };
      try {
        recorder.stop();
      } catch (err) {
        if (!finished) {
          finished = true;
          reject(err);
        }
      }
    });

    this.cleanup();

    if (durationMs < 250 || !blob || blob.size < 100) {
      return { cancelled: false, tooShort: true, durationMs, blob: null };
    }

    return {
      cancelled: false,
      tooShort: false,
      durationMs,
      blob,
      mimeType: blob.type || 'audio/webm',
    };
  }

  cleanup() {
    this.isRecording = false;
    this.isInitializing = false;
    if (this.orb) {
      this.orb.detachAnalyser();
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.recorder = null;
    this.chunks = [];
  }
}

export class AudioQueuePlayer {
  constructor() {
    this.currentAudio = null;
    this.currentUrl = null;
    this.queue = [];
    this.running = false;
    this.sessionToken = 0;
    this.allBlobs = [];
    this.streamEnded = false;
    this.onPlaybackStart = null;
    this.onPlaybackEnd = null;
    this.onAutoplayBlocked = null;
    this.onError = null;
  }

  beginSession({ onPlaybackStart, onPlaybackEnd, onAutoplayBlocked, onError } = {}) {
    this.stop();
    this.sessionToken += 1;
    this.queue = [];
    this.allBlobs = [];
    this.streamEnded = false;
    this.running = false;
    this.onPlaybackStart = onPlaybackStart || null;
    this.onPlaybackEnd = onPlaybackEnd || null;
    this.onAutoplayBlocked = onAutoplayBlocked || null;
    this.onError = onError || null;
    return this.sessionToken;
  }

  enqueue(blobPromise, token = this.sessionToken) {
    if (token !== this.sessionToken) return;
    this.queue.push(blobPromise);
    if (!this.running) {
      this.#drain(token);
    }
  }

  finishStream(token = this.sessionToken) {
    if (token !== this.sessionToken) return;
    this.streamEnded = true;
    if (!this.running && this.queue.length === 0 && this.onPlaybackEnd) {
      const cb = this.onPlaybackEnd;
      this.onPlaybackEnd = null;
      cb({ blobs: this.allBlobs, interrupted: false });
    }
  }

  async #drain(token) {
    if (this.running) return;
    this.running = true;
    let startedNotified = false;

    try {
      while (this.queue.length > 0) {
        if (token !== this.sessionToken) return;
        const nextPromise = this.queue.shift();
        const blob = await nextPromise;
        if (token !== this.sessionToken) return;
        if (!blob || blob.size === 0) continue;

        this.allBlobs.push(blob);
        if (!startedNotified) {
          startedNotified = true;
          if (this.onPlaybackStart) this.onPlaybackStart();
        }

        const res = await this.#playSingleBlob(blob, token);
        if (token !== this.sessionToken) return;
        if (!res.ok) {
          if (res.autoplayBlocked && this.onAutoplayBlocked) {
            this.onAutoplayBlocked(this.allBlobs);
          } else if (this.onError) {
            this.onError(new Error(res.error));
          }
          this.queue = [];
          this.running = false;
          return;
        }
      }
    } catch (err) {
      if (token === this.sessionToken && err?.name !== 'AbortError' && this.onError) {
        this.onError(err);
      }
    } finally {
      if (token === this.sessionToken) {
        this.running = false;
        if (this.streamEnded && this.queue.length === 0 && this.onPlaybackEnd) {
          const cb = this.onPlaybackEnd;
          this.onPlaybackEnd = null;
          cb({ blobs: this.allBlobs, interrupted: false });
        }
      }
    }
  }

  async playBlobList(blobs, handlers = {}) {
    const token = this.beginSession(handlers);
    for (const blob of blobs) {
      this.enqueue(Promise.resolve(blob), token);
    }
    this.finishStream(token);
  }

  async #playSingleBlob(blob, token) {
    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    this.currentAudio = audio;
    this.currentUrl = objectUrl;

    const cleanup = () => {
      if (this.currentAudio === audio) {
        audio.onended = null;
        audio.onerror = null;
        this.currentAudio = null;
      }
      if (this.currentUrl === objectUrl) {
        URL.revokeObjectURL(objectUrl);
        this.currentUrl = null;
      }
    };

    return new Promise((resolve) => {
      audio.onended = () => {
        cleanup();
        resolve({ ok: true });
      };
      audio.onerror = () => {
        cleanup();
        resolve({ ok: false, autoplayBlocked: false, error: 'Failed to play audio segment.' });
      };
      audio.play().catch((err) => {
        cleanup();
        if (token !== this.sessionToken) {
          resolve({ ok: true });
          return;
        }
        resolve({
          ok: false,
          autoplayBlocked: err?.name === 'NotAllowedError',
          error:
            err?.name === 'NotAllowedError'
              ? 'Browser blocked automatic audio playback. Click Play Audio on the message.'
              : err?.message || 'Unable to play audio.',
        });
      });
    });
  }

  stop() {
    this.sessionToken += 1;
    this.queue = [];
    this.running = false;
    this.streamEnded = true;

    if (this.currentAudio) {
      const audio = this.currentAudio;
      this.currentAudio = null;
      try {
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        audio.removeAttribute('src');
        audio.load();
      } catch {
        // Ignore
      }
    }

    if (this.currentUrl) {
      URL.revokeObjectURL(this.currentUrl);
      this.currentUrl = null;
    }

    if (this.onPlaybackEnd) {
      const cb = this.onPlaybackEnd;
      this.onPlaybackEnd = null;
      cb({ blobs: this.allBlobs, interrupted: true });
    }
  }

  isPlaying() {
    return this.running || Boolean(this.currentAudio && !this.currentAudio.paused);
  }
}
