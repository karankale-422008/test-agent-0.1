import {
  AudioPlayer,
  AudioRecorder,
  WaveformVisualizer,
  checkAudioSupport,
  queryMicPermission,
} from './audio.js';
import { ApiError, generateReply, synthesizeSpeech, transcribeAudio } from './api.js';

const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, concise voice assistant. Respond in natural, clear spoken language without markdown formatting, bullet symbols, or code blocks unless explicitly requested. Keep answers brief and conversational.';

const SESSION_KEYS = {
  persist: 'vc_persist_session',
  deepgram: 'vc_deepgram_key',
  openai: 'vc_openai_key',
};

const STAGE_ORDER = ['listening', 'transcribing', 'thinking', 'synthesizing', 'speaking'];

const els = {
  micStatusBadge: document.getElementById('micStatusBadge'),
  keyStatusBadge: document.getElementById('keyStatusBadge'),
  toggleKeysBtn: document.getElementById('toggleKeysBtn'),
  toggleSettingsBtn: document.getElementById('toggleSettingsBtn'),
  clearChatBtn: document.getElementById('clearChatBtn'),
  keysPanel: document.getElementById('keysPanel'),
  settingsPanel: document.getElementById('settingsPanel'),
  persistSessionCheckbox: document.getElementById('persistSessionCheckbox'),
  deepgramKeyInput: document.getElementById('deepgramKeyInput'),
  openaiKeyInput: document.getElementById('openaiKeyInput'),
  sttModelSelect: document.getElementById('sttModelSelect'),
  sttLanguageSelect: document.getElementById('sttLanguageSelect'),
  openaiModelSelect: document.getElementById('openaiModelSelect'),
  ttsVoiceSelect: document.getElementById('ttsVoiceSelect'),
  systemPromptInput: document.getElementById('systemPromptInput'),
  resetPromptBtn: document.getElementById('resetPromptBtn'),
  alertBanner: document.getElementById('alertBanner'),
  alertTitle: document.getElementById('alertTitle'),
  alertMessage: document.getElementById('alertMessage'),
  alertActionBtn: document.getElementById('alertActionBtn'),
  alertDismissBtn: document.getElementById('alertDismissBtn'),
  pipelineSteps: document.getElementById('pipelineSteps'),
  stopActionBtn: document.getElementById('stopActionBtn'),
  conversationList: document.getElementById('conversationList'),
  emptyState: document.getElementById('emptyState'),
  grantMicBtn: document.getElementById('grantMicBtn'),
  waveformCanvas: document.getElementById('waveformCanvas'),
  recordingTimer: document.getElementById('recordingTimer'),
  pttBtn: document.getElementById('pttBtn'),
  pttLabel: document.getElementById('pttLabel'),
};

const state = {
  stage: 'idle', // idle | listening | transcribing | thinking | synthesizing | speaking
  messages: [], // { role: 'user' | 'assistant', content: string }
  audioUrls: [],
  abortController: null,
  activePointerId: null,
  spaceKeyHeld: false,
  permissionState: 'unknown',
};

const visualizer = new WaveformVisualizer(els.waveformCanvas);
const recorder = new AudioRecorder({
  visualizer,
  onTimerTick: (ms) => {
    els.recordingTimer.textContent = formatDuration(ms);
  },
});
const player = new AudioPlayer({ visualizer });

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function getKeys() {
  return {
    deepgramKey: els.deepgramKeyInput.value.trim(),
    openaiKey: els.openaiKeyInput.value.trim(),
  };
}

function syncSessionStorage() {
  try {
    if (els.persistSessionCheckbox.checked) {
      sessionStorage.setItem(SESSION_KEYS.persist, '1');
      sessionStorage.setItem(SESSION_KEYS.deepgram, els.deepgramKeyInput.value);
      sessionStorage.setItem(SESSION_KEYS.openai, els.openaiKeyInput.value);
    } else {
      sessionStorage.removeItem(SESSION_KEYS.persist);
      sessionStorage.removeItem(SESSION_KEYS.deepgram);
      sessionStorage.removeItem(SESSION_KEYS.openai);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

function loadSessionKeys() {
  try {
    const shouldPersist = sessionStorage.getItem(SESSION_KEYS.persist) === '1';
    els.persistSessionCheckbox.checked = shouldPersist;
    if (shouldPersist) {
      els.deepgramKeyInput.value = sessionStorage.getItem(SESSION_KEYS.deepgram) || '';
      els.openaiKeyInput.value = sessionStorage.getItem(SESSION_KEYS.openai) || '';
    }
  } catch {
    // Ignore storage access errors
  }
}

function updateKeyStatusUI() {
  const { deepgramKey, openaiKey } = getKeys();
  els.deepgramKeyInput.classList.remove('input-invalid');
  els.openaiKeyInput.classList.remove('input-invalid');

  if (deepgramKey && openaiKey) {
    els.keyStatusBadge.textContent = 'Keys Ready';
    els.keyStatusBadge.className = 'status-pill status-pill--ok';
  } else if (!deepgramKey && !openaiKey) {
    els.keyStatusBadge.textContent = 'Keys Required';
    els.keyStatusBadge.className = 'status-pill status-pill--warn';
  } else {
    els.keyStatusBadge.textContent = deepgramKey ? 'OpenAI Key Needed' : 'Deepgram Key Needed';
    els.keyStatusBadge.className = 'status-pill status-pill--warn';
  }
}

function updateMicStatusUI(permState, customReason = '') {
  state.permissionState = permState;
  if (permState === 'granted') {
    els.micStatusBadge.textContent = 'Mic: Ready';
    els.micStatusBadge.className = 'status-pill status-pill--ok';
    els.micStatusBadge.title = 'Microphone permission granted';
    els.grantMicBtn.classList.add('is-hidden');
  } else if (permState === 'denied') {
    els.micStatusBadge.textContent = 'Mic: Blocked';
    els.micStatusBadge.className = 'status-pill status-pill--error';
    els.micStatusBadge.title = customReason || 'Microphone permission is denied in browser settings';
    els.grantMicBtn.classList.remove('is-hidden');
  } else if (permState === 'unsupported') {
    els.micStatusBadge.textContent = 'Mic: Unsupported';
    els.micStatusBadge.className = 'status-pill status-pill--error';
    els.micStatusBadge.title = customReason || 'Microphone capture unsupported';
    els.grantMicBtn.classList.add('is-hidden');
  } else {
    els.micStatusBadge.textContent = 'Mic: Needs Permission';
    els.micStatusBadge.className = 'status-pill status-pill--warn';
    els.micStatusBadge.title = 'Click Check / Allow Microphone Access or hold Push to Talk';
    els.grantMicBtn.classList.remove('is-hidden');
  }
}

function showAlert({ title, message, variant = 'error', actionLabel = '', onAction = null }) {
  els.alertTitle.textContent = title;
  els.alertMessage.textContent = message;
  els.alertBanner.classList.remove('is-hidden', 'alert--warning', 'alert--info');

  if (variant === 'warning') {
    els.alertBanner.classList.add('alert--warning');
  } else if (variant === 'info') {
    els.alertBanner.classList.add('alert--info');
  }

  if (actionLabel && typeof onAction === 'function') {
    els.alertActionBtn.textContent = actionLabel;
    els.alertActionBtn.onclick = onAction;
    els.alertActionBtn.classList.remove('is-hidden');
  } else {
    els.alertActionBtn.classList.add('is-hidden');
    els.alertActionBtn.onclick = null;
  }
}

function hideAlert() {
  els.alertBanner.classList.add('is-hidden');
  els.alertActionBtn.classList.add('is-hidden');
  els.alertActionBtn.onclick = null;
}

function setStage(stage) {
  state.stage = stage;
  const activeIdx = STAGE_ORDER.indexOf(stage);
  const stepEls = els.pipelineSteps.querySelectorAll('.step');

  stepEls.forEach((stepEl) => {
    const stepStage = stepEl.dataset.stage;
    const stepIdx = STAGE_ORDER.indexOf(stepStage);
    stepEl.classList.remove('is-active', 'is-done');
    if (activeIdx !== -1) {
      if (stepIdx === activeIdx) {
        stepEl.classList.add('is-active');
      } else if (stepIdx < activeIdx) {
        stepEl.classList.add('is-done');
      }
    }
  });

  const isRecording = stage === 'listening';
  const isBusy = stage === 'transcribing' || stage === 'thinking' || stage === 'synthesizing';
  const isSpeaking = stage === 'speaking';

  els.pttBtn.classList.toggle('is-recording', isRecording);
  els.pttBtn.classList.toggle('is-busy', isBusy);
  els.pttBtn.disabled = isBusy;
  els.recordingTimer.classList.toggle('is-live', isRecording);
  els.stopActionBtn.classList.toggle('is-hidden', !isBusy && !isSpeaking);

  if (isRecording) {
    els.pttLabel.textContent = 'Listening... Release to Send';
    els.stopActionBtn.textContent = 'Cancel';
  } else if (stage === 'transcribing') {
    els.pttLabel.textContent = 'Transcribing Audio...';
    els.stopActionBtn.textContent = 'Cancel';
  } else if (stage === 'thinking') {
    els.pttLabel.textContent = 'Thinking...';
    els.stopActionBtn.textContent = 'Cancel';
  } else if (stage === 'synthesizing') {
    els.pttLabel.textContent = 'Generating Voice...';
    els.stopActionBtn.textContent = 'Cancel';
  } else if (isSpeaking) {
    els.pttLabel.textContent = 'Hold to Interrupt & Talk';
    els.stopActionBtn.textContent = 'Stop Audio';
  } else {
    els.pttLabel.textContent = 'Hold to Talk';
  }
}

function ensureKeysBeforeTalk() {
  const { deepgramKey, openaiKey } = getKeys();
  const missing = [];
  if (!deepgramKey) {
    missing.push('Deepgram API key');
    els.deepgramKeyInput.classList.add('input-invalid');
  }
  if (!openaiKey) {
    missing.push('OpenAI API key');
    els.openaiKeyInput.classList.add('input-invalid');
  }

  if (missing.length > 0) {
    els.keysPanel.classList.remove('is-hidden');
    els.toggleKeysBtn.setAttribute('aria-expanded', 'true');
    const firstMissing = !deepgramKey ? els.deepgramKeyInput : els.openaiKeyInput;
    showAlert({
      title: 'API Key Required',
      message: `Please enter your ${missing.join(' and ')} before starting voice chat.`,
      variant: 'warning',
      actionLabel: 'Enter Keys',
      onAction: () => {
        els.keysPanel.classList.remove('is-hidden');
        firstMissing.focus();
      },
    });
    firstMissing.focus();
    return false;
  }

  return true;
}

function appendMessage({ role, content, metaText = '', audioBlob = null }) {
  els.emptyState.classList.add('is-hidden');

  const wrapper = document.createElement('div');
  wrapper.className = `message message--${role}`;

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  bubble.textContent = content;
  wrapper.appendChild(bubble);

  const meta = document.createElement('div');
  meta.className = 'message-meta';

  if (metaText) {
    const info = document.createElement('span');
    info.textContent = metaText;
    meta.appendChild(info);
  }

  let replayBtn = null;
  if (role === 'assistant') {
    if (audioBlob) {
      replayBtn = document.createElement('button');
      replayBtn.type = 'button';
      replayBtn.className = 'message-action';
      replayBtn.textContent = 'Play Audio';
      replayBtn.addEventListener('click', () => playAssistantBlob(audioBlob, replayBtn));
      meta.appendChild(replayBtn);
    }

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'message-action';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(content);
        copyBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 1400);
      } catch {
        copyBtn.textContent = 'Copy failed';
      }
    });
    meta.appendChild(copyBtn);
  }

  if (meta.childElementCount > 0) {
    wrapper.appendChild(meta);
  }

  els.conversationList.appendChild(wrapper);
  els.conversationList.scrollTop = els.conversationList.scrollHeight;

  return { wrapper, replayBtn };
}

async function playAssistantBlob(blob, replayBtn = null) {
  setStage('speaking');
  const result = await player.playBlob(blob, {
    onStart: (objectUrl) => {
      state.audioUrls.push(objectUrl);
      if (replayBtn) replayBtn.textContent = 'Playing...';
    },
    onEnd: () => {
      if (replayBtn) replayBtn.textContent = 'Replay Audio';
      if (state.stage === 'speaking') {
        setStage('idle');
      }
    },
    onError: (err) => {
      if (replayBtn) replayBtn.textContent = 'Replay Audio';
      if (state.stage === 'speaking') {
        setStage('idle');
      }
      showAlert({
        title: 'Audio Playback Error',
        message: err.message,
        variant: 'error',
      });
    },
  });

  if (!result.ok) {
    if (replayBtn) replayBtn.textContent = 'Play Audio';
    setStage('idle');
    showAlert({
      title: result.autoplayBlocked ? 'Autoplay Blocked' : 'Playback Failed',
      message: result.error,
      variant: 'warning',
      actionLabel: 'Play Audio',
      onAction: () => {
        hideAlert();
        playAssistantBlob(blob, replayBtn);
      },
    });
  }
}

async function beginPushToTalk() {
  if (state.stage === 'transcribing' || state.stage === 'thinking' || state.stage === 'synthesizing') {
    return;
  }

  hideAlert();

  if (!ensureKeysBeforeTalk()) {
    return;
  }

  // Barge-in: stop active AI speech immediately when user starts talking.
  if (state.stage === 'speaking' || player.isPlaying()) {
    player.stop();
  }

  try {
    const res = await recorder.start();
    if (res.cancelledDuringPrompt) {
      updateMicStatusUI('granted');
      setStage('idle');
      showAlert({
        title: 'Microphone Ready',
        message: 'Microphone access was granted. Press and hold Push to Talk while speaking.',
        variant: 'info',
      });
      return;
    }

    if (res.started) {
      updateMicStatusUI('granted');
      setStage('listening');
    }
  } catch (err) {
    setStage('idle');
    const perm = await queryMicPermission();
    updateMicStatusUI(perm.state === 'denied' ? 'denied' : state.permissionState, err.message);
    showAlert({
      title: 'Microphone Error',
      message: err.message,
      variant: 'error',
    });
  }
}

async function endPushToTalk() {
  if (state.stage !== 'listening' && !recorder.isInitializing) {
    return;
  }

  let recording;
  try {
    recording = await recorder.stop();
  } catch (err) {
    setStage('idle');
    showAlert({
      title: 'Recording Error',
      message: err?.message || 'Failed to finalize audio recording.',
      variant: 'error',
    });
    return;
  }

  if (recording.cancelled) {
    setStage('idle');
    return;
  }

  if (recording.tooShort) {
    setStage('idle');
    showAlert({
      title: 'Recording Too Short',
      message: 'Hold the Push to Talk button (or Spacebar) for a bit longer while speaking.',
      variant: 'warning',
    });
    return;
  }

  await runVoicePipeline(recording);
}

async function runVoicePipeline(recording) {
  const { deepgramKey, openaiKey } = getKeys();
  const controller = new AbortController();
  state.abortController = controller;

  try {
    // 1. Speech-to-Text via Deepgram
    setStage('transcribing');
    const sttResult = await transcribeAudio({
      blob: recording.blob,
      mimeType: recording.mimeType,
      deepgramKey,
      model: els.sttModelSelect.value,
      language: els.sttLanguageSelect.value,
      signal: controller.signal,
    });

    const transcript = (sttResult?.transcript || '').trim();
    if (!transcript) {
      setStage('idle');
      showAlert({
        title: 'No Speech Detected',
        message: 'Deepgram did not detect any spoken words. Try speaking a bit louder or closer to the mic.',
        variant: 'warning',
      });
      return;
    }

    const durationLabel = `${(recording.durationMs / 1000).toFixed(1)}s`;
    const confLabel =
      typeof sttResult.confidence === 'number'
        ? ` · ${Math.round(sttResult.confidence * 100)}% conf`
        : '';

    state.messages.push({ role: 'user', content: transcript });
    appendMessage({
      role: 'user',
      content: transcript,
      metaText: `${durationLabel}${confLabel}`,
    });

    // 2. Chat Completion via OpenAI
    setStage('thinking');
    const chatResult = await generateReply({
      messages: state.messages,
      model: els.openaiModelSelect.value,
      systemPrompt: els.systemPromptInput.value.trim() || DEFAULT_SYSTEM_PROMPT,
      openaiKey,
      signal: controller.signal,
    });

    const reply = (chatResult?.reply || '').trim();
    state.messages.push({ role: 'assistant', content: reply });

    // 3. Text-to-Speech via Deepgram
    setStage('synthesizing');
    const audioBlob = await synthesizeSpeech({
      text: reply,
      voice: els.ttsVoiceSelect.value,
      deepgramKey,
      signal: controller.signal,
    });

    const { replayBtn } = appendMessage({
      role: 'assistant',
      content: reply,
      metaText: `${chatResult.model || els.openaiModelSelect.value} · ${els.ttsVoiceSelect.value}`,
      audioBlob,
    });

    state.abortController = null;

    // 4. Play Audio Response
    await playAssistantBlob(audioBlob, replayBtn);
  } catch (err) {
    state.abortController = null;
    setStage('idle');

    if (err?.name === 'AbortError') {
      showAlert({
        title: 'Cancelled',
        message: 'Voice request was cancelled.',
        variant: 'info',
      });
      return;
    }

    handlePipelineError(err);
  }
}

function handlePipelineError(err) {
  if (err instanceof ApiError) {
    const isKeyErr = err.code === 'INVALID_API_KEY' || err.code === 'MISSING_API_KEY';
    if (isKeyErr) {
      els.keysPanel.classList.remove('is-hidden');
      els.toggleKeysBtn.setAttribute('aria-expanded', 'true');
      if (err.service === 'openai') {
        els.openaiKeyInput.classList.add('input-invalid');
      } else {
        els.deepgramKeyInput.classList.add('input-invalid');
      }
    }

    const titleMap = {
      'deepgram-stt': 'Deepgram Speech-to-Text Error',
      openai: 'OpenAI Response Error',
      'deepgram-tts': 'Deepgram Text-to-Speech Error',
    };

    showAlert({
      title: titleMap[err.service] || 'API Error',
      message: err.message,
      variant: 'error',
      actionLabel: isKeyErr ? 'Fix API Key' : '',
      onAction: isKeyErr
        ? () => {
            els.keysPanel.classList.remove('is-hidden');
            (err.service === 'openai' ? els.openaiKeyInput : els.deepgramKeyInput).focus();
          }
        : null,
    });
    return;
  }

  showAlert({
    title: 'Unexpected Error',
    message: err?.message || 'An unexpected error occurred while processing your voice message.',
    variant: 'error',
  });
}

function stopActiveWork() {
  if (state.stage === 'listening') {
    recorder.cleanup();
    setStage('idle');
    return;
  }
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  if (player.isPlaying()) {
    player.stop();
  }
  setStage('idle');
}

function bindEvents() {
  // Panel toggles
  els.toggleKeysBtn.addEventListener('click', () => {
    const hidden = els.keysPanel.classList.toggle('is-hidden');
    els.toggleKeysBtn.setAttribute('aria-expanded', String(!hidden));
  });

  els.toggleSettingsBtn.addEventListener('click', () => {
    const hidden = els.settingsPanel.classList.toggle('is-hidden');
    els.toggleSettingsBtn.setAttribute('aria-expanded', String(!hidden));
  });

  // Key inputs & masking controls
  const onKeyChanged = () => {
    updateKeyStatusUI();
    syncSessionStorage();
  };
  els.deepgramKeyInput.addEventListener('input', onKeyChanged);
  els.openaiKeyInput.addEventListener('input', onKeyChanged);
  els.persistSessionCheckbox.addEventListener('change', syncSessionStorage);

  document.querySelectorAll('.toggle-visibility-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      const isPassword = input.type === 'password';
      input.type = isPassword ? 'text' : 'password';
      btn.textContent = isPassword ? 'Hide' : 'Show';
    });
  });

  document.querySelectorAll('.clear-key-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (!input) return;
      input.value = '';
      onKeyChanged();
      input.focus();
    });
  });

  els.resetPromptBtn.addEventListener('click', () => {
    els.systemPromptInput.value = DEFAULT_SYSTEM_PROMPT;
  });

  els.alertDismissBtn.addEventListener('click', hideAlert);

  els.clearChatBtn.addEventListener('click', () => {
    stopActiveWork();
    state.messages = [];
    state.audioUrls.forEach((url) => URL.revokeObjectURL(url));
    state.audioUrls = [];
    els.conversationList.innerHTML = '';
    els.conversationList.appendChild(els.emptyState);
    els.emptyState.classList.remove('is-hidden');
    hideAlert();
  });

  els.stopActionBtn.addEventListener('click', stopActiveWork);

  els.grantMicBtn.addEventListener('click', async () => {
    hideAlert();
    try {
      await recorder.requestPermissionOnly();
      updateMicStatusUI('granted');
      showAlert({
        title: 'Microphone Ready',
        message: 'Microphone permission granted. Hold Push to Talk to start speaking.',
        variant: 'info',
      });
    } catch (err) {
      const perm = await queryMicPermission();
      updateMicStatusUI(perm.state === 'denied' ? 'denied' : state.permissionState, err.message);
      showAlert({
        title: 'Microphone Access Denied',
        message: err.message,
        variant: 'error',
      });
    }
  });

  // Push-to-Talk Pointer Events
  els.pttBtn.addEventListener('pointerdown', async (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    if (state.activePointerId !== null) return;
    state.activePointerId = e.pointerId;
    try {
      els.pttBtn.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture errors on synthetic events
    }
    await beginPushToTalk();
  });

  const handlePointerFinish = async (e) => {
    if (state.activePointerId !== e.pointerId) return;
    state.activePointerId = null;
    try {
      if (els.pttBtn.hasPointerCapture(e.pointerId)) {
        els.pttBtn.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
    }
    await endPushToTalk();
  };

  els.pttBtn.addEventListener('pointerup', handlePointerFinish);
  els.pttBtn.addEventListener('pointercancel', handlePointerFinish);

  // Keyboard Push-to-Talk (Hold Spacebar) & Escape to stop
  window.addEventListener('keydown', async (e) => {
    if (e.code === 'Escape') {
      stopActiveWork();
      return;
    }

    if (e.code !== 'Space' || e.repeat) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') {
      return;
    }
    e.preventDefault();
    state.spaceKeyHeld = true;
    await beginPushToTalk();
  });

  window.addEventListener('keyup', async (e) => {
    if (e.code !== 'Space' || !state.spaceKeyHeld) return;
    e.preventDefault();
    state.spaceKeyHeld = false;
    await endPushToTalk();
  });

  window.addEventListener('blur', async () => {
    if (state.spaceKeyHeld) {
      state.spaceKeyHeld = false;
      await endPushToTalk();
    }
  });
}

async function init() {
  els.systemPromptInput.value = DEFAULT_SYSTEM_PROMPT;
  loadSessionKeys();
  updateKeyStatusUI();
  bindEvents();

  const support = checkAudioSupport();
  if (!support.supported) {
    updateMicStatusUI('unsupported', support.reason);
    els.pttBtn.disabled = true;
    showAlert({
      title: 'Browser Not Supported',
      message: support.reason,
      variant: 'error',
    });
    return;
  }

  const perm = await queryMicPermission();
  updateMicStatusUI(perm.state, '');
  if (perm.statusObj) {
    perm.statusObj.addEventListener('change', () => {
      updateMicStatusUI(perm.statusObj.state, '');
    });
  }
}

init();
