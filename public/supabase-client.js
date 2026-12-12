const SUPABASE_ESM_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/+esm';

let supabase = null;
let initPromise = null;

export async function initSupabase() {
  if (initPromise) return initPromise;

  initPromise = (async () => {
    try {
      const res = await fetch('/api/config', { cache: 'no-store' });
      if (!res.ok) {
        return { client: null, session: null, user: null, configured: false, error: 'Failed to load config.' };
      }

      const config = await res.json();
      const url = (config?.supabaseUrl || '').trim();
      const key = (config?.supabasePublishableKey || '').trim();

      if (!url || !key) {
        return { client: null, session: null, user: null, configured: false, error: '' };
      }

      const { createClient } = await import(SUPABASE_ESM_URL);
      supabase = createClient(url, key, {
        auth: {
          detectSessionInUrl: true,
          persistSession: true,
          autoRefreshToken: true,
        },
      });

      const urlParams = new URLSearchParams(window.location.search);
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const oauthErr =
        urlParams.get('error_description') ||
        hashParams.get('error_description') ||
        urlParams.get('error') ||
        hashParams.get('error');

      const { data, error } = await supabase.auth.getSession();
      if (error || oauthErr) {
        return {
          client: supabase,
          session: data?.session || null,
          user: data?.session?.user || null,
          configured: true,
          error: oauthErr || error.message,
        };
      }

      const session = data?.session || null;
      return {
        client: supabase,
        session,
        user: session?.user || null,
        configured: true,
        error: '',
      };
    } catch (err) {
      return {
        client: null,
        session: null,
        user: null,
        configured: false,
        error: err?.message || 'Unable to initialize Supabase client.',
      };
    }
  })();

  return initPromise;
}

export function onAuthStateChange(callback) {
  if (!supabase) return { unsubscribe: () => {} };
  const { data } = supabase.auth.onAuthStateChange((_event, session) => {
    callback(session?.user || null, session || null);
  });
  return data.subscription;
}

export async function signInWithGoogle() {
  if (!supabase) throw new Error('Supabase is not initialized.');
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: window.location.origin,
    },
  });
  if (error) throw new Error(error.message);
  return data;
}

export async function signInWithPassword(email, password) {
  if (!supabase) throw new Error('Supabase is not initialized.');
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  if (error) throw new Error(error.message);
  return data;
}

export async function signUpWithPassword(email, password) {
  if (!supabase) throw new Error('Supabase is not initialized.');
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      emailRedirectTo: window.location.origin,
    },
  });
  if (error) throw new Error(error.message);
  return data;
}

export async function signOut() {
  if (!supabase) return;
  const { error } = await supabase.auth.signOut();
  if (error) throw new Error(error.message);
}

export async function listConversations() {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('conversations')
    .select('id, title, stt_model, openai_model, tts_voice, created_at, updated_at')
    .order('updated_at', { ascending: false })
    .limit(30);
  if (error) throw new Error(error.message);
  return data || [];
}

export async function createConversation({ title, sttModel, openaiModel, ttsVoice }) {
  if (!supabase) throw new Error('Supabase is not initialized.');
  const { data, error } = await supabase
    .from('conversations')
    .insert({
      title: title || 'New Voice Chat',
      stt_model: sttModel || 'nova-3',
      openai_model: openaiModel || 'gpt-4o-mini',
      tts_voice: ttsVoice || 'aura-2-thalia-en',
    })
    .select('id, title, stt_model, openai_model, tts_voice, created_at, updated_at')
    .single();
  if (error) throw new Error(error.message);
  return data;
}

export async function deleteConversation(conversationId) {
  if (!supabase) throw new Error('Supabase is not initialized.');
  const { error } = await supabase.from('conversations').delete().eq('id', conversationId);
  if (error) throw new Error(error.message);
}

export async function listMessages(conversationId) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from('messages')
    .select('id, conversation_id, role, content, duration_ms, confidence, stt_model, llm_model, tts_voice, created_at')
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return data || [];
}

export async function insertMessage({
  conversationId,
  role,
  content,
  durationMs = null,
  confidence = null,
  sttModel = null,
  llmModel = null,
  ttsVoice = null,
}) {
  if (!supabase) throw new Error('Supabase is not initialized.');
  const { data, error } = await supabase
    .from('messages')
    .insert({
      conversation_id: conversationId,
      role,
      content,
      duration_ms: durationMs,
      confidence,
      stt_model: sttModel,
      llm_model: llmModel,
      tts_voice: ttsVoice,
    })
    .select('id, conversation_id, role, content, duration_ms, confidence, stt_model, llm_model, tts_voice, created_at')
    .single();
  if (error) throw new Error(error.message);
  return data;
}
