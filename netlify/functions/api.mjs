import { handleApiRequest } from '../../src/api-router.js';

const DEFAULT_SUPABASE_URL = 'https://rsxvuftkjxoqtkwpcvay.supabase.co';
const DEFAULT_SUPABASE_PUBLISHABLE_KEY = 'sb_publishable_bn8owwNgriP4s0HEvMDJeQ_mJSqa5Hz';

function getEnvVar(name, fallback = '') {
  if (typeof Netlify !== 'undefined' && Netlify?.env?.get) {
    const val = Netlify.env.get(name);
    if (val) return val;
  }
  if (typeof process !== 'undefined' && process?.env?.[name]) {
    return process.env[name];
  }
  return fallback;
}

export default async (req) => {
  const env = {
    SUPABASE_URL: getEnvVar('SUPABASE_URL', DEFAULT_SUPABASE_URL),
    SUPABASE_PUBLISHABLE_KEY: getEnvVar('SUPABASE_PUBLISHABLE_KEY', DEFAULT_SUPABASE_PUBLISHABLE_KEY),
  };

  const response = await handleApiRequest(req, env, {
    runtime: 'netlify-function',
  });

  return (
    response ||
    new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'API route not found.' } }), {
      status: 404,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
    })
  );
};

export const config = {
  path: '/api/*',
};
