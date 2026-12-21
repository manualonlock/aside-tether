import { createHash } from 'node:crypto';
import { createReadStream, existsSync, statSync, type Stats } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { brotliCompress, constants as zlibConstants, gzip } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { MAX_CLIENT_MESSAGE_BYTES } from '@aside-tether/protocol';
import { checkUpgrade, tokenMatches } from './auth.ts';
import { ClientSession } from './client-session.ts';
import type { Hub } from './hub.ts';
import { ResourceError } from './resources.ts';
import { UploadError } from '../agent/uploads.ts';
import { AttachmentError, IssueError, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, type BugReports, type ClientFacts, type LogRing } from '../bug-report.ts';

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

export interface BridgeServerOptions {
  /** Bug reports from the phone (`/bug-report`); without it the route answers 404. */
  bugReports?: BugReports;
  /** This bridge's recent log lines, for `aside-tether bug` on the same Mac. */
  logRing?: LogRing;
  /** How this bridge runs, in one line (`describeSetup`): what it was started with, not what is saved. */
  setup?: string;
}

/** Serves the built PWA (apps/client/dist) and upgrades /ws. */
export function createBridgeServer(hub: Hub, log: (m: string) => void, opts: BridgeServerOptions = {}): Server {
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
      if (req.url === '/bug-report' || req.url?.startsWith('/bug-report/')) return void handleBugReport(hub, opts, req, res, log).catch((e) => failed(res, e));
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
  const media = hub.mediaPath(parts[0]!, parts[1]!, parts[2]!);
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
  // P-cache-res M1: nothing fetched for a browser profile goes out once another one is current.
  const store = hub.resources;
  const generation = store.profileGeneration;
  const current = () => store.profileGeneration === generation && !!store.lookup(parts[0]!, parts[1]!);
  const gone = () => json(res, 404, { error: 'the browser profile changed' });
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
  // P-cache-res M3: text (CSS, SVG) is compressed for a phone that accepts it, never fonts or raster images.
  const text = /^(text\/css|image\/svg\+xml)\b/i.test(served.mime);
  const encoding = text ? pickEncoding(req.headers['accept-encoding']) : null;
  served.etag ??= createHash('sha256').update(served.body).digest('base64url').slice(0, 27);
  const etag = `"${served.etag}${encoding ? '-' + encoding : ''}"`;
  const headers: Record<string, string> = {
    'Content-Type': served.mime,
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ETag: etag,
    ...(text ? { Vary: 'Accept-Encoding' } : {}),
    ...(font ? { 'Access-Control-Allow-Origin': '*' } : {}),
  };
  // P-cache-res M2: the phone keeps it as long as the bridge still does (not at all when the bridge does not),
  // reckoned when the answer is written (a3: after the compression wait, too).
  const cacheControl = () => {
    const maxAge = store.freshFor(served);
    return { 'Cache-Control': maxAge > 0 ? `private, max-age=${maxAge}` : 'private, no-store' };
  };
  if (!current()) return gone();
  if (noneMatch(req.headers['if-none-match'], etag)) {
    res.writeHead(304, { ...headers, ...cacheControl() });
    return void res.end();
  }
  let body = served.body;
  if (encoding) {
    try {
      body = await store.variant(served, encoding);
    } catch (e) {
      log(`html: resource ${entry.id} not compressed: ${(e as Error).message}`);
      if (!res.headersSent) json(res, 500, { error: 'compression failed' });
      return;
    }
    if (!current()) return gone();
  }
  res.writeHead(200, { ...headers, ...cacheControl(), 'Content-Length': String(body.length), ...(encoding ? { 'Content-Encoding': encoding } : {}) });
  if (req.method === 'HEAD') return void res.end();
  res.end(body);
}

/** If-None-Match names this ETag (or `*`); weak validators compare equal (RFC 9110 weak comparison). */
function noneMatch(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(',').some((t) => {
    const v = t.trim().replace(/^W\//, '');
    return v === '*' || v === etag;
  });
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
  let stat: Stats;
  try {
    stat = statSync(file);
  } catch {
    return void res.destroy();
  }
  const hashed = file.includes(`${sep}assets${sep}`);
  const compressible = COMPRESSIBLE.has(extname(file));
  // Weak: the gzip and br bodies are the same file, so one validator serves every encoding.
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers: Record<string, string | number> = {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
    'Cache-Control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    ETag: etag,
    'Last-Modified': stat.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
  if (compressible) headers.Vary = 'Accept-Encoding';
  if (etagMatches(req.headers['if-none-match'], etag)) {
    delete headers['Content-Type'];
    return void res.writeHead(304, headers).end();
  }
  const encoding = compressible ? pickEncoding(req.headers['accept-encoding']) : null;
  if (!encoding) {
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return void res.end();
    return pipeFile(file, res);
  }
  compressed(file, stat, encoding).then(
    (body) => {
      res.writeHead(200, { ...headers, 'Content-Encoding': encoding, 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    },
    () => res.destroy(),
  );
}

/** Text the phone downloads on every cold start; images and fonts are already compressed. */
const COMPRESSIBLE = new Set(['.js', '.css', '.html', '.svg', '.json', '.webmanifest', '.txt']);

/** br when the phone takes it, else gzip; null for identity (no header, or both refused with q=0). */
function pickEncoding(header: string | string[] | undefined): 'br' | 'gzip' | null {
  const q = new Map<string, number>();
  for (const part of String(header ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const qv = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    q.set(name, qv ? Number(qv.slice(2)) || 0 : 1);
  }
  const accepts = (name: string) => (q.get(name) ?? q.get('*') ?? 0) > 0;
  return accepts('br') ? 'br' : accepts('gzip') ? 'gzip' : null;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const weak = (tag: string) => tag.trim().replace(/^W\//, '');
  return header.split(',').some((tag) => tag.trim() === '*' || weak(tag) === weak(etag));
}

/** Compressed bodies per file and encoding, valid while the file's size and mtime are unchanged; a few builds' worth at most. */
const compressedCache = new Map<string, { size: number; mtimeMs: number; body: Promise<Buffer> }>();
const COMPRESSED_CACHE_ENTRIES = 64;

function compressed(file: string, stat: Stats, encoding: 'br' | 'gzip'): Promise<Buffer> {
  const key = `${encoding}:${file}`;
  const hit = compressedCache.get(key);
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.body;
  const body = readFile(file).then(
    (bytes) =>
      new Promise<Buffer>((resolve, reject) => {
        const done = (err: Error | null, out: Buffer) => (err ? reject(err) : resolve(out));
        if (encoding === 'gzip') gzip(bytes, done);
        // Quality 5 compresses a large bundle in tens of ms, close to the best ratio; done once per build.
        else brotliCompress(bytes, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: bytes.length } }, done);
      }),
  );
  compressedCache.delete(key);
  compressedCache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, body });
  // A failed read or compression is not remembered.
  body.catch(() => compressedCache.get(key)?.body === body && compressedCache.delete(key));
  while (compressedCache.size > COMPRESSED_CACHE_ENTRIES) compressedCache.delete(compressedCache.keys().next().value!);
  return body;
}

/** A bug report's JSON is a description and a few facts about the phone. */
const MAX_BUG_REPORT_BYTES = 32 * 1024;

/**
 * Bug reports from a paired phone, in two steps so that nothing is filed that was not shown first.
 * All with `Authorization: Bearer <token>`:
 *  - `POST /bug-report` `{ description, steps?, includeLogs?, client? }` answers the finished, redacted
 *    report (`PreparedReport`: its text, an id, and whether the bridge can file it with `gh`).
 *  - `POST /bug-report/<id>/attachments/<n>` with a picture's bytes as the body keeps picture `n` (from 0)
 *    for that report, when its preview said `attachable`.
 *  - `POST /bug-report/<id>/submit` files that report and answers `{ url, number, attached?, attachError? }`.
 *  - `GET /bug-report/logs` answers `{ lines, setup? }`, this bridge's recent log lines and how it runs
 *    (`aside-tether bug`).
 */
async function handleBugReport(hub: Hub, opts: BridgeServerOptions, req: IncomingMessage, res: ServerResponse, log: (m: string) => void): Promise<void> {
  const auth = checkUpgrade(req, hub.cfg);
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
  if (!auth.ok || !tokenMatches(bearer, hub.cfg.token)) {
    req.resume();
    return json(res, 401, { error: 'unauthorized' });
  }
  const parts = new URL(req.url ?? '/', 'http://x').pathname.split('/').slice(2);
  if (req.method === 'GET' && parts.length === 1 && parts[0] === 'logs') {
    return json(res, 200, { lines: opts.logRing?.recent() ?? [], ...(opts.setup ? { setup: opts.setup } : {}) });
  }
  const reports = opts.bugReports;
  if (!reports) {
    req.resume();
    return json(res, 404, { error: 'not found' });
  }
  if (req.method !== 'POST') {
    req.resume();
    return json(res, 405, { error: 'method not allowed' });
  }
  if (parts.length === 2 && parts[0] && parts[1] === 'submit') {
    req.resume();
    try {
      const issue = await reports.submit(decodeURIComponent(parts[0]));
      log(`bug report filed: ${issue.url}${issue.attached ? ` with ${issue.attached} picture(s)` : ''}${issue.attachError ? `; pictures not attached: ${issue.attachError}` : ''}`);
      return json(res, 200, issue);
    } catch (e) {
      const maybeCreated = e instanceof IssueError && e.maybeCreated;
      log(`bug report not filed: ${(e as Error).message}`);
      return json(res, e instanceof IssueError && !maybeCreated && /expired/.test(e.message) ? 410 : 502, { error: (e as Error).message, maybeCreated });
    }
  }
  if (parts.length === 3 && parts[0] && parts[1] === 'attachments' && /^\d$/.test(parts[2] ?? '')) {
    // The rest of the body is read and dropped, so that the phone gets to read the answer.
    const tooBig = (): void => {
      json(res, 413, { error: 'A picture can be 10 MB at most.' });
      req.resume();
    };
    if (Number(req.headers['content-length'] ?? 0) > MAX_ATTACHMENT_BYTES) return tooBig();
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_ATTACHMENT_BYTES) return tooBig();
      chunks.push(chunk);
    }
    try {
      reports.addAttachment(decodeURIComponent(parts[0]), Number(parts[2]), Buffer.concat(chunks));
      return json(res, 200, {});
    } catch (e) {
      if (!(e instanceof AttachmentError)) throw e;
      return json(res, e.gone ? 410 : 400, { error: e.message });
    }
  }
  if (parts.length !== 0) {
    req.resume();
    return json(res, 404, { error: 'not found' });
  }
  let raw: Record<string, unknown>;
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > MAX_BUG_REPORT_BYTES) {
        res.setHeader('Connection', 'close');
        json(res, 413, { error: 'the report is too long' });
        return void req.resume();
      }
      chunks.push(chunk);
    }
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    raw = parsed as Record<string, unknown>;
  } catch {
    return json(res, 400, { error: 'bad request' });
  }
  const description = typeof raw.description === 'string' ? raw.description : '';
  if (!description.trim()) return json(res, 400, { error: 'Describe what went wrong first.' });
  const prepared = await reports.prepare({
    description,
    ...(typeof raw.steps === 'string' ? { steps: raw.steps } : {}),
    includeLogs: raw.includeLogs !== false,
    client: clientFacts(raw.client),
    filedFrom: 'the phone app',
    ...(typeof raw.attachments === 'number' && raw.attachments > 0 ? { attachments: Math.min(raw.attachments, MAX_ATTACHMENTS) } : {}),
  });
  json(res, 200, prepared);
}

const CLIENT_FACTS = ['userAgent', 'screen', 'display', 'connection', 'driver', 'view', 'video'] as const satisfies readonly (keyof ClientFacts)[];

/** Only the known facts, only short strings: the rest of what a client sends is not put in an issue. */
function clientFacts(value: unknown): ClientFacts {
  const facts: ClientFacts = {};
  if (!value || typeof value !== 'object') return facts;
  for (const key of CLIENT_FACTS) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === 'string' && v.trim()) facts[key] = v.slice(0, 300);
  }
  return facts;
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
