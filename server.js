import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequestHandler } from './lib/voice-proxy.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const server = http.createServer(createRequestHandler({ publicDir: PUBLIC_DIR }));

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use. Try: set PORT=3001 && npm start`);
    process.exit(1);
  }
  console.error('Server error:', err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`Voice Chat local server listening at http://localhost:${PORT}`);
  console.log('Keys entered in the browser are forwarded in-memory per request and never logged or stored on disk.');
});
