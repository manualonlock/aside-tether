import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { WebSocketServer } from 'ws';
import { MAX_CLIENT_MESSAGE_BYTES } from '@aside-tether/protocol';
import { checkUpgrade, tokenMatches } from './auth.ts';
import { ClientSession } from './client-session.ts';
import type { Hub } from './hub.ts';
import { ResourceError } from './resources.ts';
import { UploadError } from '../agent/uploads.ts';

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
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
  });

  const failed = (res: ServerResponse, e: unknown): void => {
    if (res.headersSent) return void res.destroy();
    if (e instanceof URIError || (e instanceof TypeError && 'code' in e && e.code === 'ERR_INVALID_URL')) {
      return text(res, 400, 'bad request');
    }
    log(`http request failed: ${String(e)}`);
    text(res, 500, 'internal server error');
  };

  const server = createServer((req, res) => {
    try {
      if (req.url === '/healthz') return json(res, 200, { ok: true });
      if (req.url?.startsWith('/media/')) return serveMedia(hub, req, res);
      if (req.url?.startsWith('/screenshots/')) return serveScreenshot(hub, req, res);
      // Async routes: a rejection after the first await never reaches the catch below.
      if (req.url?.startsWith('/res/')) return void serveResource(hub, req, res, log).catch((e) => failed(res, e));
      if (req.url === '/upload' || req.url?.startsWith('/upload/')) return void handleUpload(hub, req, res, log).catch((e) => failed(res, e));
      serveStatic(hub.cfg.clientDist, req, res);
    } catch (e) {
      failed(res, e);
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let path: string;
    try {
      path = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      return void socket.destroy();
    }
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
  pipeFile(media.path, res);
}

/** Ephemeral lossless PNG captured by `tab.screenshot`: `GET /screenshots/<id>` with Bearer token. */
function serveScreenshot(hub: Hub, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  const auth = checkUpgrade(req, hub.cfg);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!auth.ok || !tokenMatches(bearer, hub.cfg.token)) return json(res, 401, { error: 'unauthorized' });
  const parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').slice(2).map(decodeURIComponent);
  if (parts.length !== 1 || !parts[0]) return json(res, 404, { error: 'not found' });
  const png = hub.screenshots?.get(parts[0]);
  if (!png) return json(res, 404, { error: 'not found' });
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': String(png.length),
    'Cache-Control': 'private, max-age=300',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return void res.end();
  res.end(png);
}

/**
 * HTML mode: `GET /res/<runKey>/<id>`, an image, font or stylesheet of the mirrored page (resources.ts).
 * The run key stands in for the Bearer token, which an `<img>` cannot send; tailnet identity is still
 * checked. Unknown ids and wrong keys are 404. The bytes are never a document: `CSP: sandbox`, `nosniff`.
 */
async function serveResource(hub: Hub, req: IncomingMessage, res: ServerResponse, log: (m: string) => void): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  const auth = checkUpgrade(req, hub.cfg);
  if (!auth.ok) return json(res, 403, { error: 'forbidden' });
  const parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').slice(2);
  const entry = parts.length === 2 && hub.resources ? hub.resources.lookup(parts[0]!, parts[1]!) : null;
  if (!entry) return json(res, 404, { error: 'not found' });
  let served;
  try {
    served = await hub.resources.serve(entry);
  } catch (e) {
    const status = e instanceof ResourceError ? e.status : 502;
    if (status !== 415) log(`html: resource ${entry.id} not served (${status}): ${(e as Error).message}`);
    if (!res.headersSent) json(res, status, { error: (e as Error).message });
    return;
  }
  const font = served.mime.startsWith('font/') || served.mime.includes('font');
  res.writeHead(200, {
    'Content-Type': served.mime,
    'Content-Length': String(served.body.length),
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600',
    'Referrer-Policy': 'no-referrer',
    ...(font ? { 'Access-Control-Allow-Origin': '*' } : {}),
  });
  if (req.method === 'HEAD') return void res.end();
  res.end(served.body);
}

/**
 * Files for the next agent message. `POST /upload` with `Authorization: Bearer <token>`, the raw bytes
 * as the body, `Content-Type` and `X-File-Name` (URI-encoded) answers `UploadInfo`; the id goes in
 * `uploads` of `agent.run` / `agent.steer` / `agent.queue`. `DELETE /upload/<id>` drops a file the
 * phone removed before sending.
 */
async function handleUpload(hub: Hub, req: IncomingMessage, res: ServerResponse, log: (m: string) => void): Promise<void> {
  const auth = checkUpgrade(req, hub.cfg);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!auth.ok || !tokenMatches(bearer, hub.cfg.token)) {
    req.resume();
    return json(res, 401, { error: 'unauthorized' });
  }
  const parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').slice(2);
  if (req.method === 'DELETE' && parts.length === 1 && parts[0]) {
    hub.uploads.drop(decodeURIComponent(parts[0]));
    return json(res, 200, {});
  }
  if (req.method !== 'POST' || parts.length !== 0) {
    req.resume();
    return json(res, 405, { error: 'method not allowed' });
  }
  const rawName = req.headers['x-file-name'];
  let name = 'file';
  try {
    if (typeof rawName === 'string' && rawName) name = decodeURIComponent(rawName);
  } catch {
    /* a bad escape keeps the fallback name */
  }
  const len = req.headers['content-length'] ? Number(req.headers['content-length']) : undefined;
  try {
    const info = await hub.uploads.put(name, req.headers['content-type'] ?? '', req, Number.isFinite(len) ? len : undefined);
    json(res, 200, info);
  } catch (e) {
    const status = e instanceof UploadError ? e.status : 500;
    if (status === 500) log(`upload failed: ${(e as Error).message}`);
    if (res.headersSent) return void res.destroy();
    // Tell the phone at once; the rest of an oversized body is not read.
    res.setHeader('Connection', 'close');
    json(res, status, { error: e instanceof UploadError ? e.message : 'upload failed' });
    req.resume();
  }
}

function serveStatic(root: string, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method not allowed' });
  const pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
  if (!existsSync(root)) return text(res, 503, 'Client not built yet: run `npm run build`, or use `npm run dev` and open the Vite URL.');
  let file = normalize(join(root, pathname));
  if (!file.startsWith(root + sep) && file !== root) return text(res, 400, 'bad path');
  if (!existsSync(file) || statSync(file).isDirectory()) {
    // SPA fallback for app routes only: a missing asset or file must not come back as the HTML shell.
    if (pathname.startsWith('/assets/') || extname(pathname) !== '') return text(res, 404, 'not found');
    file = join(root, 'index.html');
  }
  const hashed = file.includes(`${sep}assets${sep}`);
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  if (req.method === 'HEAD') return void res.end();
  pipeFile(file, res);
}

function pipeFile(path: string, res: ServerResponse): void {
  createReadStream(path).on('error', () => res.destroy()).pipe(res);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' }).end(body);
}
