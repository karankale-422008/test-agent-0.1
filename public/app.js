import {
  AudioQueuePlayer,
  AudioRecorder,
  GeminiOrbVisualizer,
  LiveDeepgramCallSession,
  checkAudioSupport,
  isLikelyEcho,
  queryMicPermission,
} from './audio.js';
import {
  ApiError,
  SentenceStreamBuffer,
  streamReply,
  synthesizeSpeech,
  transcribeAudio,
} from './api.js';
import {
  createConversation,
  deleteConversation,
  initSupabase,
  insertMessage,
  listConversations,
  listMessages,
  onAuthStateChange,
  signInWithGoogle,
  signInWithPassword,
  signOut,
  signUpWithPassword,
} from './supabase-client.js';

const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, concise voice assistant. Respond in natural, clear spoken language without markdown formatting, bullet symbols, or code blocks unless explicitly requested. Keep answers brief and conversational (1-3 short sentences when possible).';

const SESSION_KEYS = {
  persist: 'vc_persist_session',
  deepgram: 'vc_deepgram_key',
  openai: 'vc_openai_key',
};

const els = {
  micStatusBadge: document.getElementById('micStatusBadge'),
  callTimerBadge: document.getElementById('callTimerBadge'),
  keyDot: document.getElementById('keyDot'),
  toggleAccountBtn: document.getElementById('toggleAccountBtn'),
  toggleHistoryBtn: document.getElementById('toggleHistoryBtn'),
  toggleKeysBtn: document.getElementById('toggleKeysBtn'),
  toggleSettingsBtn: document.getElementById('toggleSettingsBtn'),
  clearChatBtn: document.getElementById('clearChatBtn'),
  drawerBackdrop: document.getElementById('drawerBackdrop'),
  accountPanel: document.getElementById('accountPanel'),
  authStatusBadge: document.getElementById('authStatusBadge'),
  authSignedOutBlock: document.getElementById('authSignedOutBlock'),
  googleSignInBtn: document.getElementById('googleSignInBtn'),
  authForm: document.getElementById('authForm'),
  authEmailInput: document.getElementById('authEmailInput'),
  authPasswordInput: document.getElementById('authPasswordInput'),
  signInBtn: document.getElementById('signInBtn'),
  signUpBtn: document.getElementById('signUpBtn'),
  signedInBar: document.getElementById('signedInBar'),
  signedInEmail: document.getElementById('signedInEmail'),
  signOutBtn: document.getElementById('signOutBtn'),
  keysPanel: document.getElementById('keysPanel'),
  settingsPanel: document.getElementById('settingsPanel'),
  persistSessionCheckbox: document.getElementById('persistSessionCheckbox'),
  deepgramKeyInput: document.getElementById('deepgramKeyInput'),
  openaiKeyInput: document.getElementById('openaiKeyInput'),
  llmProviderHint: document.getElementById('llmProviderHint'),
  sttModelSelect: document.getElementById('sttModelSelect'),
  sttLanguageSelect: document.getElementById('sttLanguageSelect'),
  llmProviderSelect: document.getElementById('llmProviderSelect'),
  openaiModelSelect: document.getElementById('openaiModelSelect'),
  customModelInput: document.getElementById('customModelInput'),
  ttsVoiceSelect: document.getElementById('ttsVoiceSelect'),
  systemPromptInput: document.getElementById('systemPromptInput'),
  resetPromptBtn: document.getElementById('resetPromptBtn'),
  alertBanner: document.getElementById('alertBanner'),
  alertTitle: document.getElementById('alertTitle'),
  alertMessage: document.getElementById('alertMessage'),
  alertActionBtn: document.getElementById('alertActionBtn'),
  alertDismissBtn: document.getElementById('alertDismissBtn'),
  historySidebar: document.getElementById('historySidebar'),
  refreshHistoryBtn: document.getElementById('refreshHistoryBtn'),
  historyList: document.getElementById('historyList'),
  orbBtn: document.getElementById('orbBtn'),
  orbCanvas: document.getElementById('orbCanvas'),
  stageLabel: document.getElementById('stageLabel'),
  liveCaption: document.getElementById('liveCaption'),
  conversationList: document.getElementById('conversationList'),
  emptyState: document.getElementById('emptyState'),
  emptyKeysBtn: document.getElementById('emptyKeysBtn'),
  grantMicBtn: document.getElementById('grantMicBtn'),
  muteBtn: document.getElementById('muteBtn'),
  muteLabel: document.getElementById('muteLabel'),
  callToggleBtn: document.getElementById('callToggleBtn'),
  callToggleLabel: document.getElementById('callToggleLabel'),
  pttBtn: document.getElementById('pttBtn'),
  pttLabel: document.getElementById('pttLabel'),
  interruptBtn: document.getElementById('interruptBtn'),
};

const state = {
  stage: 'idle', // idle | connecting | listening | recording | thinking | speaking
  inCall: false,
  muted: false,
  callStartedAt: 0,
  callTimerInterval: null,
  messages: [],
  conversationId: null,
  conversations: [],
  user: null,
  supabaseConfigured: false,
  abortController: null,
  activePointerId: null,
  spaceKeyHeld: false,
  permissionState: 'unknown',
  currentAiText: '',
};

const orb = new GeminiOrbVisualizer(els.orbCanvas);
const recorder = new AudioRecorder({ orb });
const queuePlayer = new AudioQueuePlayer();

const callSession = new LiveDeepgramCallSession({
  orb,
  onConnected: () => {
    updateMicStatusUI('granted');
    setStage(state.muted ? 'muted' : 'listening');
  },
  onBargeIn: (previewText) => {
    if (!state.inCall) return;
    interruptCurrentTurn({ preserveCaption: true });
    showLiveCaption(previewText, true);
  },
  onInterim: (text, isFinal) => {
    if (!state.inCall || state.stage === 'thinking' || state.stage === 'speaking') return;
    showLiveCaption(text, !isFinal);
  },
  onUtterance: (transcript) => {
    if (!state.inCall) return;
    handleCallUtterance(transcript);
  },
  onError: (err) => {
    showAlert({
      title: 'Live Stream Error',
      message: err?.message || 'Live transcription stream error.',
      variant: 'error',
    });
  },
  onClose: () => {
    if (state.inCall) {
      endVoiceCall({ reason: 'Live connection closed.' });
    }
  },
});

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

function formatShortDate(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function getKeys() {
  return {
    deepgramKey: els.deepgramKeyInput.value.trim(),
    openaiKey: els.openaiKeyInput.value.trim(),
  };
}

function getEffectiveProvider() {
  const selected = els.llmProviderSelect?.value || 'auto';
  const { openaiKey } = getKeys();
  if (openaiKey.startsWith('sk-or-')) return 'openrouter';
  if (selected === 'openrouter' || selected === 'openai') return selected;
  return 'openai';
}

function getSelectedModel() {
  if (els.openaiModelSelect.value === 'custom') {
    return els.customModelInput.value.trim() || 'openai/gpt-4o-mini';
  }
  return els.openaiModelSelect.value;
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
    // Ignore storage errors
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
    // Ignore
  }
}

function updateKeyStatusUI() {
  const { deepgramKey, openaiKey } = getKeys();
  els.deepgramKeyInput.classList.remove('input-invalid');
  els.openaiKeyInput.classList.remove('input-invalid');

  if (els.llmProviderHint) {
    if (openaiKey.startsWith('sk-or-')) {
      els.llmProviderHint.textContent = '(Detected: OpenRouter)';
    } else if (openaiKey) {
      const prov = getEffectiveProvider() === 'openrouter' ? 'OpenRouter' : 'OpenAI';
      els.llmProviderHint.textContent = `(Using: ${prov})`;
    } else {
      els.llmProviderHint.textContent = '(Auto-detects sk-or-... for OpenRouter)';
    }
  }

  const ready = Boolean(deepgramKey && openaiKey);
  els.keyDot.className = ready ? 'dot dot--ok' : 'dot dot--warn';
}

function updateMicStatusUI(permState, customReason = '') {
  state.permissionState = permState;
  if (permState === 'granted') {
    els.micStatusBadge.textContent = 'Mic: Ready';
    els.micStatusBadge.className = 'status-pill status-pill--ok';
    els.grantMicBtn.classList.add('is-hidden');
  } else if (permState === 'denied') {
    els.micStatusBadge.textContent = 'Mic: Blocked';
    els.micStatusBadge.className = 'status-pill status-pill--error';
    els.micStatusBadge.title = customReason || 'Microphone permission denied';
    els.grantMicBtn.classList.remove('is-hidden');
  } else if (permState === 'unsupported') {
    els.micStatusBadge.textContent = 'Mic: Unsupported';
    els.micStatusBadge.className = 'status-pill status-pill--error';
    els.grantMicBtn.classList.add('is-hidden');
  } else {
    els.micStatusBadge.textContent = 'Mic: Allow';
    els.micStatusBadge.className = 'status-pill status-pill--warn';
    els.grantMicBtn.classList.remove('is-hidden');
  }
}

function openModal(panelEl) {
  [els.keysPanel, els.settingsPanel, els.accountPanel].forEach((p) => {
    if (p !== panelEl) p.classList.add('is-hidden');
  });
  panelEl.classList.remove('is-hidden');
  els.drawerBackdrop.classList.remove('is-hidden');
}

function closeModals() {
  els.keysPanel.classList.add('is-hidden');
  els.settingsPanel.classList.add('is-hidden');
  els.accountPanel.classList.add('is-hidden');
  els.drawerBackdrop.classList.add('is-hidden');
}

function showLiveCaption(text, isInterim = false) {
  const clean = (text || '').trim();
  if (!clean) {
    els.liveCaption.classList.add('is-hidden');
    els.liveCaption.textContent = '';
    return;
  }
  els.liveCaption.textContent = clean;
  els.liveCaption.classList.toggle('is-interim', isInterim);
  els.liveCaption.classList.remove('is-hidden');
}

function hideLiveCaption() {
  els.liveCaption.classList.add('is-hidden');
  els.liveCaption.textContent = '';
}

function setStage(stage) {
  state.stage = stage;
  orb.setMode(stage);

  const isBusy = stage === 'thinking' || stage === 'connecting';
  const isSpeaking = stage === 'speaking';

  els.pttBtn.classList.toggle('is-recording', stage === 'recording');
  els.pttBtn.classList.toggle('is-hidden', state.inCall);
  els.pttBtn.disabled = isBusy;
  els.muteBtn.classList.toggle('is-hidden', !state.inCall);
  els.interruptBtn.classList.toggle('is-hidden', !isSpeaking && stage !== 'thinking');

  els.callToggleBtn.classList.toggle('is-in-call', state.inCall);
  els.callToggleLabel.textContent = state.inCall ? 'End Call' : 'Start Voice Call';

  if (stage === 'connecting') {
    els.stageLabel.textContent = 'Connecting live voice stream…';
  } else if (stage === 'listening') {
    els.stageLabel.textContent = 'Listening… Speak naturally';
  } else if (stage === 'muted') {
    els.stageLabel.textContent = 'Microphone muted — tap Mute to resume';
  } else if (stage === 'recording') {
    els.stageLabel.textContent = 'Recording… Release to send';
    els.pttLabel.textContent = 'Release to Send';
  } else if (stage === 'thinking') {
    els.stageLabel.textContent = 'Thinking & streaming response…';
    els.pttLabel.textContent = 'Hold to Talk';
  } else if (stage === 'speaking') {
    els.stageLabel.textContent = 'Speaking… Tap orb or Interrupt to barge in';
    els.pttLabel.textContent = 'Hold to Talk';
  } else {
    els.stageLabel.textContent = 'Tap Start Voice Call to talk hands-free';
    els.pttLabel.textContent = 'Hold to Talk';
  }
}

function showAlert({ title, message, variant = 'error', actionLabel = '', onAction = null }) {
  els.alertTitle.textContent = title;
  els.alertMessage.textContent = message;
  els.alertBanner.classList.remove('is-hidden', 'alert--warning', 'alert--info');
  if (variant === 'warning') els.alertBanner.classList.add('alert--warning');
  else if (variant === 'info') els.alertBanner.classList.add('alert--info');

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

function ensureKeysBeforeTalk() {
  const { deepgramKey, openaiKey } = getKeys();
  const missing = [];
  if (!deepgramKey) {
    missing.push('Deepgram API key');
    els.deepgramKeyInput.classList.add('input-invalid');
  }
  if (!openaiKey) {
    missing.push('OpenAI / OpenRouter API key');
    els.openaiKeyInput.classList.add('input-invalid');
  }

  if (missing.length > 0) {
    openModal(els.keysPanel);
    const firstMissing = !deepgramKey ? els.deepgramKeyInput : els.openaiKeyInput;
    showAlert({
      title: 'API Key Required',
      message: `Enter your ${missing.join(' and ')} to begin.`,
      variant: 'warning',
      actionLabel: 'Open Keys',
      onAction: () => {
        openModal(els.keysPanel);
        firstMissing.focus();
      },
    });
    firstMissing.focus();
    return false;
  }
  return true;
}

function appendMessage({ role, content = '', metaText = '', audioBlobs = null, voiceForReplay = '' }) {
  els.emptyState.classList.add('is-hidden');

  const wrapper = document.createElement('div');
  wrapper.className = `message message--${role}`;

  const bubble = document.createElement('div');
  bubble.className = 'message-bubble';
  bubble.textContent = content;
  wrapper.appendChild(bubble);

  const meta = document.createElement('div');
  meta.className = 'message-meta';

  const infoSpan = document.createElement('span');
  infoSpan.textContent = metaText;
  if (metaText) meta.appendChild(infoSpan);

  let cachedBlobs = Array.isArray(audioBlobs) && audioBlobs.length > 0 ? audioBlobs : null;
  let replayBtn = null;

  if (role === 'assistant') {
    replayBtn = document.createElement('button');
    replayBtn.type = 'button';
    replayBtn.className = 'message-action';
    replayBtn.textContent = cachedBlobs ? 'Replay' : 'Speak';
    replayBtn.addEventListener('click', async () => {
      const textToSpeak = bubble.textContent.trim();
      if (!textToSpeak) return;

      if (cachedBlobs && cachedBlobs.length > 0) {
        await playBlobsOnDemand(cachedBlobs, replayBtn);
        return;
      }

      const { deepgramKey } = getKeys();
      if (!deepgramKey) {
        ensureKeysBeforeTalk();
        return;
      }
      replayBtn.textContent = 'Synthesizing…';
      replayBtn.disabled = true;
      try {
        const blob = await synthesizeSpeech({
          text: textToSpeak,
          voice: voiceForReplay || els.ttsVoiceSelect.value,
          deepgramKey,
        });
        cachedBlobs = [blob];
        replayBtn.disabled = false;
        await playBlobsOnDemand(cachedBlobs, replayBtn);
      } catch (err) {
        replayBtn.disabled = false;
        replayBtn.textContent = 'Speak';
        handlePipelineError(err);
      }
    });
    meta.appendChild(replayBtn);

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'message-action';
    copyBtn.textContent = 'Copy';
    copyBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(bubble.textContent);
        copyBtn.textContent = 'Copied';
        setTimeout(() => {
          copyBtn.textContent = 'Copy';
        }, 1400);
      } catch {
        copyBtn.textContent = 'Failed';
      }
    });
    meta.appendChild(copyBtn);
  }

  wrapper.appendChild(meta);
  els.conversationList.appendChild(wrapper);
  els.conversationList.scrollTop = els.conversationList.scrollHeight;

  return {
    wrapper,
    bubble,
    meta,
    infoSpan,
    replayBtn,
    setAudioBlobs: (blobs) => {
      cachedBlobs = Array.isArray(blobs) && blobs.length > 0 ? blobs : null;
      if (replayBtn) {
        replayBtn.textContent = cachedBlobs ? 'Replay' : 'Speak';
      }
    },
  };
}

async function playBlobsOnDemand(blobs, replayBtn = null) {
  if (state.inCall) {
    callSession.setAiResponseState({ active: true, text: '' });
  }
  setStage('speaking');
  await queuePlayer.playBlobList(blobs, {
    onPlaybackStart: () => {
      if (replayBtn) replayBtn.textContent = 'Playing…';
    },
    onPlaybackEnd: () => {
      if (replayBtn) replayBtn.textContent = 'Replay';
      resumeAfterPlayback();
    },
    onAutoplayBlocked: () => {
      if (replayBtn) replayBtn.textContent = 'Play Audio';
      resumeAfterPlayback();
      showAlert({
        title: 'Autoplay Blocked',
        message: 'Click Replay on the message to hear the audio.',
        variant: 'warning',
      });
    },
    onError: (err) => {
      if (replayBtn) replayBtn.textContent = 'Replay';
      resumeAfterPlayback();
      showAlert({ title: 'Audio Playback Error', message: err.message, variant: 'error' });
    },
  });
}

function resumeAfterPlayback({ preserveCaption = false } = {}) {
  state.currentAiText = '';
  if (!preserveCaption) {
    hideLiveCaption();
  }
  if (state.inCall) {
    callSession.setAiResponseState({ active: false, text: '' });
    setStage(state.muted ? 'muted' : 'listening');
  } else {
    setStage('idle');
  }
}

async function streamTurnAndSpeak({ transcript, durationMs = null, confidence = null }) {
  const { deepgramKey, openaiKey } = getKeys();
  const controller = new AbortController();
  state.abortController = controller;

  const sttModel = els.sttModelSelect.value;
  const openaiModel = getSelectedModel();
  const llmProvider = getEffectiveProvider();
  const ttsVoice = els.ttsVoiceSelect.value;

  state.currentAiText = '';
  if (state.inCall) {
    callSession.setAiResponseState({ active: true, text: '' });
  }

  state.messages.push({ role: 'user', content: transcript });
  let pushedUserMessage = true;

  const userMetaParts = [];
  if (typeof durationMs === 'number') userMetaParts.push(`${(durationMs / 1000).toFixed(1)}s`);
  if (typeof confidence === 'number') userMetaParts.push(`${Math.round(confidence * 100)}% conf`);
  appendMessage({
    role: 'user',
    content: transcript,
    metaText: userMetaParts.join(' · ') || 'Live',
  });

  setStage('thinking');
  showLiveCaption('Thinking…', false);

  const assistantCard = appendMessage({
    role: 'assistant',
    content: '…',
    metaText: `${openaiModel} · ${ttsVoice}`,
    voiceForReplay: ttsVoice,
  });

  let streamedText = '';
  let resolvedModel = openaiModel;
  let playbackStarted = false;

  const queueToken = queuePlayer.beginSession({
    onPlaybackStart: () => {
      playbackStarted = true;
      setStage('speaking');
    },
    onPlaybackEnd: ({ blobs }) => {
      assistantCard.setAudioBlobs(blobs);
      resumeAfterPlayback();
    },
    onAutoplayBlocked: (blobs) => {
      assistantCard.setAudioBlobs(blobs);
      resumeAfterPlayback();
      showAlert({
        title: 'Autoplay Blocked',
        message: 'Browser blocked autoplay. Click Play Audio / Replay on the reply.',
        variant: 'warning',
      });
    },
    onError: (err) => {
      resumeAfterPlayback();
      showAlert({
        title: 'Audio Playback Error',
        message: err?.message || 'Unable to play audio.',
        variant: 'error',
      });
    },
  });

  const sentenceBuffer = new SentenceStreamBuffer((sentence) => {
    const synthPromise = synthesizeSpeech({
      text: sentence,
      voice: ttsVoice,
      deepgramKey,
      signal: controller.signal,
    });
    queuePlayer.enqueue(synthPromise, queueToken);
  });

  try {
    const chatResult = await streamReply({
      messages: state.messages,
      model: openaiModel,
      provider: llmProvider,
      systemPrompt: els.systemPromptInput.value.trim() || DEFAULT_SYSTEM_PROMPT,
      openaiKey,
      signal: controller.signal,
      onDelta: (delta, modelName) => {
        if (modelName) resolvedModel = modelName;
        streamedText += delta;
        state.currentAiText = streamedText;
        callSession.updateAiResponseText(streamedText);
        assistantCard.bubble.textContent = streamedText;
        showLiveCaption(streamedText, false);
        els.conversationList.scrollTop = els.conversationList.scrollHeight;
        sentenceBuffer.push(delta);
      },
    });

    const finalReply = (chatResult?.reply || streamedText).trim();
    resolvedModel = chatResult?.model || resolvedModel;

    if (!finalReply) {
      throw new ApiError({
        message: 'Model returned an empty response.',
        code: 'EMPTY_COMPLETION',
        service: llmProvider,
        status: 502,
      });
    }

    assistantCard.bubble.textContent = finalReply;
    assistantCard.infoSpan.textContent = `${resolvedModel} · ${ttsVoice}`;
    state.messages.push({ role: 'assistant', content: finalReply });
    pushedUserMessage = false;

    sentenceBuffer.flush();
    queuePlayer.finishStream(queueToken);
    state.abortController = null;

    if (!playbackStarted && !queuePlayer.isPlaying()) {
      setStage('speaking');
    }

    persistTurnToSupabase({
      transcript,
      durationMs,
      confidence,
      sttModel,
      reply: finalReply,
      llmModel: resolvedModel,
      ttsVoice,
    });
  } catch (err) {
    state.abortController = null;
    queuePlayer.stop();

    if (pushedUserMessage) {
      state.messages.pop();
    }
    if (!streamedText) {
      assistantCard.wrapper.remove();
    }

    if (err?.name === 'AbortError') {
      resumeAfterPlayback();
      return;
    }

    resumeAfterPlayback();
    handlePipelineError(err);
  }
}

async function handleCallUtterance(transcript) {
  if (!transcript) return;
  if (state.stage === 'thinking' || state.stage === 'speaking') {
    if (isLikelyEcho(transcript, state.currentAiText)) {
      return;
    }
    interruptCurrentTurn({ preserveCaption: true });
  }
  showLiveCaption(transcript, false);
  await streamTurnAndSpeak({ transcript });
}

async function startVoiceCall() {
  if (state.inCall) return;
  hideAlert();
  if (!ensureKeysBeforeTalk()) return;

  const { deepgramKey } = getKeys();
  state.inCall = true;
  state.muted = false;
  els.muteBtn.classList.remove('is-muted');
  els.muteLabel.textContent = 'Mute';
  setStage('connecting');

  state.callStartedAt = Date.now();
  els.callTimerBadge.textContent = '00:00';
  els.callTimerBadge.classList.remove('is-hidden');
  state.callTimerInterval = setInterval(() => {
    els.callTimerBadge.textContent = formatDuration(Date.now() - state.callStartedAt);
  }, 500);

  try {
    await callSession.start({
      deepgramKey,
      model: els.sttModelSelect.value,
      language: els.sttLanguageSelect.value,
    });
  } catch (err) {
    endVoiceCall({ reason: '' });
    const perm = await queryMicPermission();
    updateMicStatusUI(perm.state === 'denied' ? 'denied' : state.permissionState, err.message);
    showAlert({
      title: 'Could Not Start Voice Call',
      message: err?.message || 'Unable to start live voice call.',
      variant: 'error',
    });
  }
}

function endVoiceCall({ reason = '' } = {}) {
  state.inCall = false;
  state.muted = false;
  clearInterval(state.callTimerInterval);
  state.callTimerInterval = null;
  els.callTimerBadge.classList.add('is-hidden');

  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  queuePlayer.stop();
  callSession.stop();
  hideLiveCaption();
  setStage('idle');

  if (reason) {
    showAlert({ title: 'Call Ended', message: reason, variant: 'info' });
  }
}

function interruptCurrentTurn({ preserveCaption = false } = {}) {
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  queuePlayer.stop();
  resumeAfterPlayback({ preserveCaption });
}

async function beginPushToTalk() {
  if (state.inCall || state.stage === 'thinking') return;
  hideAlert();
  if (!ensureKeysBeforeTalk()) return;

  if (state.stage === 'speaking' || queuePlayer.isPlaying()) {
    queuePlayer.stop();
  }

  try {
    const res = await recorder.start();
    if (res.cancelledDuringPrompt) {
      updateMicStatusUI('granted');
      setStage('idle');
      showAlert({
        title: 'Microphone Ready',
        message: 'Microphone permission granted. Tap Start Voice Call or hold Push to Talk.',
        variant: 'info',
      });
      return;
    }
    if (res.started) {
      updateMicStatusUI('granted');
      setStage('recording');
    }
  } catch (err) {
    setStage('idle');
    const perm = await queryMicPermission();
    updateMicStatusUI(perm.state === 'denied' ? 'denied' : state.permissionState, err.message);
    showAlert({ title: 'Microphone Error', message: err.message, variant: 'error' });
  }
}

async function endPushToTalk() {
  if (state.stage !== 'recording' && !recorder.isInitializing) return;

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
      message: 'Hold Push to Talk longer—or tap Start Voice Call to talk hands-free.',
      variant: 'warning',
    });
    return;
  }

  const { deepgramKey } = getKeys();
  const controller = new AbortController();
  state.abortController = controller;
  setStage('thinking');
  showLiveCaption('Transcribing…', true);

  try {
    const sttResult = await transcribeAudio({
      blob: recording.blob,
      mimeType: recording.mimeType,
      deepgramKey,
      model: els.sttModelSelect.value,
      language: els.sttLanguageSelect.value,
      signal: controller.signal,
    });
    state.abortController = null;

    const transcript = (sttResult?.transcript || '').trim();
    if (!transcript) {
      hideLiveCaption();
      setStage('idle');
      showAlert({
        title: 'No Speech Detected',
        message: 'Deepgram did not detect spoken words in that recording.',
        variant: 'warning',
      });
      return;
    }

    await streamTurnAndSpeak({
      transcript,
      durationMs: recording.durationMs,
      confidence: sttResult.confidence,
    });
  } catch (err) {
    state.abortController = null;
    hideLiveCaption();
    setStage('idle');
    if (err?.name !== 'AbortError') {
      handlePipelineError(err);
    }
  }
}

function handlePipelineError(err) {
  if (err instanceof ApiError) {
    const isKeyErr = err.code === 'INVALID_API_KEY' || err.code === 'MISSING_API_KEY';
    if (isKeyErr) {
      openModal(els.keysPanel);
      if (err.service === 'openai' || err.service === 'openrouter') {
        els.openaiKeyInput.classList.add('input-invalid');
      } else {
        els.deepgramKeyInput.classList.add('input-invalid');
      }
    }

    const titleMap = {
      'deepgram-stt': 'Deepgram Speech-to-Text Error',
      openai: 'OpenAI Response Error',
      openrouter: 'OpenRouter Response Error',
      'deepgram-tts': 'Deepgram Text-to-Speech Error',
    };

    showAlert({
      title: titleMap[err.service] || 'API Error',
      message: err.message,
      variant: 'error',
      actionLabel: isKeyErr ? 'Fix API Key' : '',
      onAction: isKeyErr
        ? () => {
            openModal(els.keysPanel);
            (err.service === 'openai' || err.service === 'openrouter'
              ? els.openaiKeyInput
              : els.deepgramKeyInput
            ).focus();
          }
        : null,
    });
    return;
  }

  showAlert({
    title: 'Unexpected Error',
    message: err?.message || 'An unexpected error occurred.',
    variant: 'error',
  });
}

function updateAuthUI() {
  if (!state.supabaseConfigured) {
    els.authStatusBadge.textContent = 'Sync Unavailable';
    els.authStatusBadge.className = 'status-pill status-pill--warn';
    els.toggleAccountBtn.textContent = 'Account';
    return;
  }

  if (state.user) {
    const displayName =
      state.user.user_metadata?.full_name ||
      state.user.user_metadata?.name ||
      state.user.email ||
      'Authenticated User';
    els.authStatusBadge.textContent = 'Synced';
    els.authStatusBadge.className = 'status-pill status-pill--ok';
    els.toggleAccountBtn.textContent = displayName.split(' ')[0].slice(0, 14);
    els.authSignedOutBlock.classList.add('is-hidden');
    els.signedInBar.classList.remove('is-hidden');
    els.signedInEmail.textContent = state.user.email ? `${displayName} (${state.user.email})` : displayName;
  } else {
    els.authStatusBadge.textContent = 'Not Signed In';
    els.authStatusBadge.className = 'status-pill';
    els.toggleAccountBtn.textContent = 'Sign In';
    els.authSignedOutBlock.classList.remove('is-hidden');
    els.signedInBar.classList.add('is-hidden');
    els.signedInEmail.textContent = '';
  }
}

function renderHistoryList() {
  els.historyList.innerHTML = '';

  if (!state.supabaseConfigured) {
    const msg = document.createElement('p');
    msg.className = 'history-empty';
    msg.textContent = 'Supabase sync is not configured.';
    els.historyList.appendChild(msg);
    return;
  }

  if (!state.user) {
    const msg = document.createElement('p');
    msg.className = 'history-empty';
    msg.textContent = 'Sign in to view and reload your saved conversations.';
    els.historyList.appendChild(msg);
    return;
  }

  if (state.conversations.length === 0) {
    const msg = document.createElement('p');
    msg.className = 'history-empty';
    msg.textContent = 'No saved conversations yet.';
    els.historyList.appendChild(msg);
    return;
  }

  for (const conv of state.conversations) {
    const item = document.createElement('div');
    item.className = `history-item${conv.id === state.conversationId ? ' is-active' : ''}`;

    const mainBtn = document.createElement('button');
    mainBtn.type = 'button';
    mainBtn.className = 'history-item-main';
    mainBtn.addEventListener('click', () => openSavedConversation(conv));

    const title = document.createElement('span');
    title.className = 'history-item-title';
    title.textContent = conv.title || 'Voice Chat';

    const date = document.createElement('span');
    date.className = 'history-item-date';
    date.textContent = formatShortDate(conv.updated_at || conv.created_at);

    mainBtn.appendChild(title);
    mainBtn.appendChild(date);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'history-delete-btn';
    delBtn.title = 'Delete conversation';
    delBtn.textContent = '×';
    delBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await deleteConversation(conv.id);
        state.conversations = state.conversations.filter((c) => c.id !== conv.id);
        if (state.conversationId === conv.id) {
          resetToNewChat();
        }
        renderHistoryList();
      } catch (err) {
        showAlert({ title: 'Delete Failed', message: err?.message || 'Could not delete.', variant: 'error' });
      }
    });

    item.appendChild(mainBtn);
    item.appendChild(delBtn);
    els.historyList.appendChild(item);
  }
}

async function refreshConversationHistory() {
  if (!state.user || !state.supabaseConfigured) {
    state.conversations = [];
    renderHistoryList();
    return;
  }
  try {
    state.conversations = await listConversations();
    renderHistoryList();
  } catch (err) {
    showAlert({
      title: 'History Sync Error',
      message: err?.message || 'Could not load saved conversations.',
      variant: 'warning',
    });
  }
}

async function openSavedConversation(conv) {
  if (state.inCall) endVoiceCall();
  interruptCurrentTurn();
  hideAlert();

  try {
    const rows = await listMessages(conv.id);
    state.conversationId = conv.id;
    state.messages = rows.map((r) => ({ role: r.role, content: r.content }));
    els.conversationList.innerHTML = '';

    if (rows.length === 0) {
      els.conversationList.appendChild(els.emptyState);
      els.emptyState.classList.remove('is-hidden');
    } else {
      for (const row of rows) {
        let metaText = '';
        if (row.role === 'user') {
          const dur = typeof row.duration_ms === 'number' ? `${(row.duration_ms / 1000).toFixed(1)}s` : '';
          const conf = typeof row.confidence === 'number' ? ` · ${Math.round(row.confidence * 100)}% conf` : '';
          metaText = `${dur}${conf}`.trim();
        } else {
          metaText = [row.llm_model, row.tts_voice].filter(Boolean).join(' · ');
        }
        appendMessage({
          role: row.role,
          content: row.content,
          metaText,
          voiceForReplay: row.tts_voice || els.ttsVoiceSelect.value,
        });
      }
    }
    renderHistoryList();
  } catch (err) {
    showAlert({
      title: 'Load Conversation Error',
      message: err?.message || 'Failed to load messages.',
      variant: 'error',
    });
  }
}

function resetToNewChat() {
  interruptCurrentTurn();
  state.conversationId = null;
  state.messages = [];
  els.conversationList.innerHTML = '';
  els.conversationList.appendChild(els.emptyState);
  els.emptyState.classList.remove('is-hidden');
  renderHistoryList();
  hideAlert();
}

async function persistTurnToSupabase({
  transcript,
  durationMs,
  confidence,
  sttModel,
  reply,
  llmModel,
  ttsVoice,
}) {
  if (!state.user || !state.supabaseConfigured) return;

  try {
    if (!state.conversationId) {
      const titleSnippet = transcript.length > 48 ? `${transcript.slice(0, 48).trim()}...` : transcript;
      const conv = await createConversation({
        title: titleSnippet || 'New Voice Chat',
        sttModel,
        openaiModel: llmModel,
        ttsVoice,
      });
      state.conversationId = conv.id;
    }

    await insertMessage({
      conversationId: state.conversationId,
      role: 'user',
      content: transcript,
      durationMs: typeof durationMs === 'number' ? Math.round(durationMs) : null,
      confidence,
      sttModel,
    });

    await insertMessage({
      conversationId: state.conversationId,
      role: 'assistant',
      content: reply,
      llmModel,
      ttsVoice,
    });

    await refreshConversationHistory();
  } catch (err) {
    showAlert({
      title: 'Cloud Save Warning',
      message: `Reply succeeded, but saving to Supabase failed: ${err?.message || 'Unknown error'}`,
      variant: 'warning',
    });
  }
}

function bindEvents() {
  els.toggleKeysBtn.addEventListener('click', () => openModal(els.keysPanel));
  els.emptyKeysBtn.addEventListener('click', () => openModal(els.keysPanel));
  els.toggleSettingsBtn.addEventListener('click', () => openModal(els.settingsPanel));
  els.toggleAccountBtn.addEventListener('click', () => openModal(els.accountPanel));

  els.toggleHistoryBtn.addEventListener('click', () => {
    const hidden = els.historySidebar.classList.toggle('is-hidden');
    els.toggleHistoryBtn.setAttribute('aria-expanded', String(!hidden));
  });

  els.drawerBackdrop.addEventListener('click', closeModals);
  document.querySelectorAll('.close-modal-btn').forEach((btn) => {
    btn.addEventListener('click', closeModals);
  });

  // Voice Call Controls
  els.callToggleBtn.addEventListener('click', () => {
    if (state.inCall) {
      endVoiceCall();
    } else {
      startVoiceCall();
    }
  });

  els.orbBtn.addEventListener('click', () => {
    if (state.stage === 'speaking' || state.stage === 'thinking') {
      interruptCurrentTurn();
    } else if (!state.inCall) {
      startVoiceCall();
    }
  });

  els.interruptBtn.addEventListener('click', interruptCurrentTurn);

  els.muteBtn.addEventListener('click', () => {
    if (!state.inCall) return;
    state.muted = !state.muted;
    callSession.setMuted(state.muted);
    els.muteBtn.classList.toggle('is-muted', state.muted);
    els.muteBtn.setAttribute('aria-pressed', String(state.muted));
    els.muteLabel.textContent = state.muted ? 'Unmute' : 'Mute';
    if (state.stage === 'listening' || state.stage === 'muted') {
      setStage(state.muted ? 'muted' : 'listening');
    }
  });

  // Push-to-Talk fallback
  els.pttBtn.addEventListener('pointerdown', async (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.preventDefault();
    if (state.activePointerId !== null) return;
    state.activePointerId = e.pointerId;
    try {
      els.pttBtn.setPointerCapture(e.pointerId);
    } catch {
      // Ignore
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
      // Ignore
    }
    await endPushToTalk();
  };

  els.pttBtn.addEventListener('pointerup', handlePointerFinish);
  els.pttBtn.addEventListener('pointercancel', handlePointerFinish);

  window.addEventListener('keydown', async (e) => {
    if (e.code === 'Escape') {
      if (!els.drawerBackdrop.classList.contains('is-hidden')) {
        closeModals();
        return;
      }
      if (state.stage === 'speaking' || state.stage === 'thinking') {
        interruptCurrentTurn();
      } else if (state.stage === 'recording') {
        recorder.cleanup();
        setStage('idle');
      }
      return;
    }

    if (e.code !== 'Space' || e.repeat || state.inCall) return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON') return;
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

  // Key inputs & masking
  const onKeyChanged = () => {
    updateKeyStatusUI();
    syncSessionStorage();
  };
  els.deepgramKeyInput.addEventListener('input', onKeyChanged);
  els.openaiKeyInput.addEventListener('input', onKeyChanged);
  els.persistSessionCheckbox.addEventListener('change', syncSessionStorage);
  els.llmProviderSelect.addEventListener('change', updateKeyStatusUI);
  els.openaiModelSelect.addEventListener('change', () => {
    const isCustom = els.openaiModelSelect.value === 'custom';
    els.customModelInput.classList.toggle('is-hidden', !isCustom);
    if (isCustom) els.customModelInput.focus();
  });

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
  els.clearChatBtn.addEventListener('click', resetToNewChat);

  els.grantMicBtn.addEventListener('click', async () => {
    hideAlert();
    try {
      await recorder.requestPermissionOnly();
      updateMicStatusUI('granted');
      showAlert({
        title: 'Microphone Ready',
        message: 'Microphone permission granted. Tap Start Voice Call to begin!',
        variant: 'info',
      });
    } catch (err) {
      const perm = await queryMicPermission();
      updateMicStatusUI(perm.state === 'denied' ? 'denied' : state.permissionState, err.message);
      showAlert({ title: 'Microphone Access Denied', message: err.message, variant: 'error' });
    }
  });

  // Supabase Google OAuth & Email Auth forms
  els.googleSignInBtn.addEventListener('click', async () => {
    hideAlert();
    els.googleSignInBtn.disabled = true;
    try {
      await signInWithGoogle();
    } catch (err) {
      els.googleSignInBtn.disabled = false;
      showAlert({
        title: 'Google Sign-In Failed',
        message: err?.message || 'Could not start Google login.',
        variant: 'error',
      });
    }
  });

  els.authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideAlert();
    const email = els.authEmailInput.value.trim();
    const password = els.authPasswordInput.value;
    els.signInBtn.disabled = true;
    els.signUpBtn.disabled = true;
    try {
      await signInWithPassword(email, password);
      els.authPasswordInput.value = '';
      closeModals();
      showAlert({
        title: 'Signed In',
        message: `Welcome back, ${email}. Your voice chats sync to Supabase.`,
        variant: 'info',
      });
    } catch (err) {
      showAlert({ title: 'Sign-In Failed', message: err?.message || 'Could not sign in.', variant: 'error' });
    } finally {
      els.signInBtn.disabled = false;
      els.signUpBtn.disabled = false;
    }
  });

  els.signUpBtn.addEventListener('click', async () => {
    hideAlert();
    const email = els.authEmailInput.value.trim();
    const password = els.authPasswordInput.value;
    if (!email || password.length < 6) {
      showAlert({
        title: 'Invalid Credentials',
        message: 'Enter a valid email and a password of at least 6 characters.',
        variant: 'warning',
      });
      return;
    }
    els.signInBtn.disabled = true;
    els.signUpBtn.disabled = true;
    try {
      const data = await signUpWithPassword(email, password);
      els.authPasswordInput.value = '';
      if (data?.session) {
        closeModals();
        showAlert({ title: 'Account Created', message: `Signed in as ${email}.`, variant: 'info' });
      } else {
        showAlert({
          title: 'Confirm Your Email',
          message: `Account created for ${email}. Check your inbox to confirm, then sign in.`,
          variant: 'info',
        });
      }
    } catch (err) {
      showAlert({ title: 'Sign-Up Failed', message: err?.message || 'Could not create account.', variant: 'error' });
    } finally {
      els.signInBtn.disabled = false;
      els.signUpBtn.disabled = false;
    }
  });

  els.signOutBtn.addEventListener('click', async () => {
    try {
      await signOut();
      resetToNewChat();
      closeModals();
      showAlert({ title: 'Signed Out', message: 'Signed out. Cloud sync paused.', variant: 'info' });
    } catch (err) {
      showAlert({ title: 'Sign-Out Failed', message: err?.message || 'Could not sign out.', variant: 'error' });
    }
  });

  els.refreshHistoryBtn.addEventListener('click', refreshConversationHistory);
}

async function init() {
  els.systemPromptInput.value = DEFAULT_SYSTEM_PROMPT;
  loadSessionKeys();
  updateKeyStatusUI();
  bindEvents();
  setStage('idle');

  const sb = await initSupabase();
  state.supabaseConfigured = sb.configured;
  state.user = sb.user;
  updateAuthUI();
  if (sb.error) {
    showAlert({
      title: 'Authentication Notice',
      message: sb.error,
      variant: 'warning',
    });
  }
  if (sb.user) {
    await refreshConversationHistory();
  } else {
    renderHistoryList();
  }

  onAuthStateChange(async (user) => {
    state.user = user;
    updateAuthUI();
    if (user) {
      await refreshConversationHistory();
    } else {
      state.conversations = [];
      renderHistoryList();
    }
  });

  const support = checkAudioSupport();
  if (!support.supported) {
    updateMicStatusUI('unsupported', support.reason);
    els.callToggleBtn.disabled = true;
    els.pttBtn.disabled = true;
    showAlert({ title: 'Browser Not Supported', message: support.reason, variant: 'error' });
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
