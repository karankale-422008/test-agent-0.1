import { handleApiRequest } from './api-router.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      const apiResponse = await handleApiRequest(request, env, {
        runtime: 'cloudflare-worker',
      });
      if (apiResponse) {
        return apiResponse;
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return new Response('Not Found', { status: 404 });
  },
};
