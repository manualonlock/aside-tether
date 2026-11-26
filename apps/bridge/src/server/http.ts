import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { checkUpgrade, tokenMatches } from './auth.ts';
import { ClientSession } from './client-session.ts';
import type { Hub } from './hub.ts';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

/** Serves the built PWA (apps/client/dist) and upgrades /ws. */
export function createBridgeServer(hub: Hub, log: (m: string) => void): Server {
  const wss = new WebSocketServer({
    noServer: true,
    // JPEG is already compressed; deflate would only add latency and CPU.
    perMessageDeflate: false,
    maxPayload: 256 * 1024,
  });

  const server = createServer((req, res) => {
    if (req.url === '/healthz') return json(res, 200, { ok: true });
    if (req.url?.startsWith('/media/')) return serveMedia(hub, req, res);
    serveStatic(hub.cfg.clientDist, req, res);
  });

  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (path !== '/ws') return void socket.destroy();
    const auth = checkUpgrade(req, hub.cfg);
    if (!auth.ok) {
      log(`ws rejected: ${auth.reason}`);
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return void socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.binaryType = 'nodebuffer';
      new ClientSession(ws, hub, auth.user);
    });
  });

  return server;
}

/**
 * Session images: `GET /media/<sessionId>/<tmp|artifacts>/<file>` with `Authorization: Bearer <token>`.
 * Only files that are images (magic bytes) inside that session's folders are served.
 */
function serveMedia(hub: Hub, req: IncomingMessage, res: ServerResponse): void {
  const auth = checkUpgrade(req, hub.cfg);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!auth.ok || !tokenMatches(bearer, hub.cfg.token)) return json(res, 401, { error: 'unauthorized' });
  const parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').slice(2).map(decodeURIComponent);
  if (parts.length !== 3) return json(res, 404, { error: 'not found' });
  const media = hub.history.mediaPath(parts[0]!, parts[1]!, parts[2]!);
  if (!media) return json(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': media.mime, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
  createReadStream(media.path).pipe(res);
}

function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  if (!existsSync(root)) return text(res, 503, 'Client not built yet: run `npm run build`, or use `npm run dev` and open the Vite URL.');
  const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  let file = normalize(join(root, pathname));
  if (!file.startsWith(root + sep) && file !== root) return text(res, 400, 'bad path');
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(root, 'index.html'); // SPA fallback
  const hashed = file.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file).pipe(res);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);
}
