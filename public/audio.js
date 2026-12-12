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

export class WaveformVisualizer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.rafId = null;
    this.mode = 'idle';
    this.analyser = null;
    this.dataArray = null;
    this.drawIdle();
  }

  attachAnalyser(analyser, mode = 'recording') {
    this.stop();
    this.analyser = analyser;
    this.mode = mode;
    this.dataArray = new Uint8Array(analyser.frequencyBinCount);
    const render = () => {
      this.rafId = requestAnimationFrame(render);
      this.analyser.getByteFrequencyData(this.dataArray);
      this.#drawBars(this.dataArray, this.mode === 'recording' ? '#fb7185' : '#38bdf8');
    };
    render();
  }

  startPulse(mode = 'speaking') {
    this.stop();
    this.mode = mode;
    let phase = 0;
    const render = () => {
      this.rafId = requestAnimationFrame(render);
      phase += 0.14;
      const synthetic = new Uint8Array(32);
      for (let i = 0; i < synthetic.length; i += 1) {
        const wave = Math.sin(phase + i * 0.45) * 0.5 + 0.5;
        synthetic[i] = Math.round(45 + wave * 150);
      }
      this.#drawBars(synthetic, mode === 'recording' ? '#fb7185' : '#38bdf8');
    };
    render();
  }

  stop() {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    this.analyser = null;
    this.dataArray = null;
    this.mode = 'idle';
    this.drawIdle();
  }

  drawIdle() {
    if (!this.ctx || !this.canvas) return;
    const { width, height } = this.canvas;
    this.ctx.clearRect(0, 0, width, height);
    this.ctx.strokeStyle = 'rgba(150, 164, 189, 0.25)';
    this.ctx.lineWidth = 2;
    this.ctx.beginPath();
    this.ctx.moveTo(12, height / 2);
    this.ctx.lineTo(width - 12, height / 2);
    this.ctx.stroke();
  }

  #drawBars(values, color) {
    if (!this.ctx || !this.canvas) return;
    const { width, height } = this.canvas;
    this.ctx.clearRect(0, 0, width, height);

    const barCount = 36;
    const gap = 4;
    const usableWidth = width - 24;
    const barWidth = Math.max(3, Math.floor((usableWidth - gap * (barCount - 1)) / barCount));
    const totalWidth = barCount * barWidth + (barCount - 1) * gap;
    const startX = (width - totalWidth) / 2;

    this.ctx.fillStyle = color;
    const step = Math.max(1, Math.floor(values.length / barCount));

    for (let i = 0; i < barCount; i += 1) {
      const sample = values[Math.min(values.length - 1, i * step)] || 0;
      const normalized = sample / 255;
      const barHeight = Math.max(4, Math.round(normalized * (height - 10)));
      const x = startX + i * (barWidth + gap);
      const y = (height - barHeight) / 2;
      this.ctx.beginPath();
      this.ctx.roundRect(x, y, barWidth, barHeight, 3);
      this.ctx.fill();
    }
  }
}

export class AudioRecorder {
  constructor({ visualizer, onTimerTick } = {}) {
    this.visualizer = visualizer || null;
    this.onTimerTick = onTimerTick || null;
    this.stream = null;
    this.recorder = null;
    this.audioCtx = null;
    this.chunks = [];
    this.mimeType = '';
    this.startedAt = 0;
    this.timerInterval = null;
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

    // User released PTT while browser permission dialog was open.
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

    this.setupVisualizer(stream);

    this.startedAt = Date.now();
    this.isInitializing = false;
    this.isRecording = true;
    this.recorder.start(100);

    if (this.onTimerTick) {
      this.onTimerTick(0);
      this.timerInterval = setInterval(() => {
        this.onTimerTick(Date.now() - this.startedAt);
      }, 100);
    }

    return { started: true };
  }

  setupVisualizer(stream) {
    if (!this.visualizer) return;
    try {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        this.visualizer.startPulse('recording');
        return;
      }
      this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 128;
      source.connect(analyser);
      this.visualizer.attachAnalyser(analyser, 'recording');
    } catch {
      this.visualizer.startPulse('recording');
    }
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
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
    if (this.visualizer) {
      this.visualizer.stop();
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
    if (this.onTimerTick) {
      this.onTimerTick(0);
    }
  }
}

export class AudioPlayer {
  constructor({ visualizer } = {}) {
    this.visualizer = visualizer || null;
    this.currentAudio = null;
    this.currentUrl = null;
    this.onStoppedCallback = null;
  }

  async playBlob(blob, { onStart, onEnd, onError } = {}) {
    this.stop();

    const objectUrl = URL.createObjectURL(blob);
    const audio = new Audio(objectUrl);
    this.currentAudio = audio;
    this.currentUrl = objectUrl;

    const cleanup = () => {
      if (this.visualizer) {
        this.visualizer.stop();
      }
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

    audio.onended = () => {
      cleanup();
      if (onEnd) onEnd();
    };

    audio.onerror = () => {
      cleanup();
      if (onError) onError(new Error('Failed to decode or play the synthesized audio response.'));
    };

    this.onStoppedCallback = () => {
      cleanup();
      if (onEnd) onEnd({ interrupted: true });
    };

    try {
      await audio.play();
      if (this.visualizer) {
        this.visualizer.startPulse('speaking');
      }
      if (onStart) onStart(objectUrl);
      return { ok: true, objectUrl };
    } catch (err) {
      cleanup();
      const autoplayBlocked = err?.name === 'NotAllowedError';
      return {
        ok: false,
        autoplayBlocked,
        error: autoplayBlocked
          ? 'Browser blocked automatic audio playback. Click "Play Audio" on the message to listen.'
          : err?.message || 'Unable to play audio.',
      };
    }
  }

  stop() {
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
        // Ignore cleanup errors
      }
      if (this.currentUrl) {
        URL.revokeObjectURL(this.currentUrl);
        this.currentUrl = null;
      }
      if (this.onStoppedCallback) {
        const cb = this.onStoppedCallback;
        this.onStoppedCallback = null;
        cb();
      }
    }
    if (this.visualizer) {
      this.visualizer.stop();
    }
  }

  isPlaying() {
    return Boolean(this.currentAudio && !this.currentAudio.paused);
  }
}
