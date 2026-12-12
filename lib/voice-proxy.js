import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  handleApiRequest,
  splitTextForTTS,
  classifyUpstreamError,
  DEFAULT_SYSTEM_PROMPT,
} from '../src/api-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function nodeReqToWebRequest(req) {
  const url = `http://${req.headers.host || 'localhost'}${req.url || '/'}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) {
      value.forEach((v) => headers.append(key, v));
    } else if (typeof value === 'string') {
      headers.set(key, value);
    }
  }

  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const init = {
    method: req.method,
    headers,
  };
  if (hasBody) {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return new Request(url, init);
}

async function writeWebResponse(webRes, nodeRes) {
  const headers = {};
  webRes.headers.forEach((value, key) => {
    headers[key] = value;
  });
  nodeRes.writeHead(webRes.status, headers);
  if (!webRes.body) {
    nodeRes.end();
    return;
  }
  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        nodeRes.write(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
    nodeRes.end();
  }
}

function serveStatic(res, urlPath, publicDir) {
  const safePath = urlPath === '/' ? '/index.html' : urlPath;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(safePath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  const resolvedRoot = path.resolve(publicDir);
  const resolvedTarget = path.resolve(resolvedRoot, `.${decodedPath}`);

  if (!resolvedTarget.startsWith(resolvedRoot + path.sep) && resolvedTarget !== resolvedRoot) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(resolvedTarget, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }

    const ext = path.extname(resolvedTarget).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': contentType,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(resolvedTarget).pipe(res);
  });
}

export function createRequestHandler({
  fetchImpl = fetch,
  publicDir = path.join(__dirname, '..', 'public'),
  env = {},
} = {}) {
  const runtimeEnv = {
    SUPABASE_URL: env.SUPABASE_URL ?? process.env.SUPABASE_URL ?? 'https://rsxvuftkjxoqtkwpcvay.supabase.co',
    SUPABASE_PUBLISHABLE_KEY:
      env.SUPABASE_PUBLISHABLE_KEY ??
      process.env.SUPABASE_PUBLISHABLE_KEY ??
      'sb_publishable_bn8owwNgriP4s0HEvMDJeQ_mJSqa5Hz',
  };

  return async (req, res) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    if (pathname.startsWith('/api/')) {
      const webReq = nodeReqToWebRequest(req);
      const webRes = await handleApiRequest(webReq, runtimeEnv, {
        fetchImpl,
        runtime: 'node',
      });
      await writeWebResponse(webRes, res);
      return;
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(res, pathname, publicDir);
      return;
    }

    res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed.' } }));
  };
}

export { splitTextForTTS, classifyUpstreamError, DEFAULT_SYSTEM_PROMPT };
