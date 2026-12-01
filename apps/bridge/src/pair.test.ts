import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { probeBridgeToken, runPair } from './pair.ts';
import type { ExecFn } from './pairing.ts';
import { createBridgeServer } from './server/http.ts';
import type { Hub } from './server/hub.ts';

const noTailscale: ExecFn = async () => {
  throw new Error('tailscale not installed');
};

/** Fake bridge: `/healthz` answers ok, every other request goes to `probe`; WebSocket upgrades are counted. */
async function fakeBridge(t: TestContext, probe: (req: IncomingMessage, res: ServerResponse) => void, host = '127.0.0.1') {
  const seen = { requests: [] as Array<{ method: string; url: string; authorization: string | undefined }>, upgrades: 0 };
  const server = createServer((req, res) => {
    seen.requests.push({ method: req.method ?? '', url: req.url ?? '', authorization: req.headers.authorization });
    if (req.url === '/healthz') return void res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
    probe(req, res);
  });
  server.on('upgrade', (_req, socket) => {
    seen.upgrades++;
    socket.destroy();
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  assert(address && typeof address === 'object');
  const close = (done: () => void): void => {
    server.closeAllConnections();
    server.close(done);
  };
  return { port: address.port, seen, close };
}

const status = (code: number) => (_req: IncomingMessage, res: ServerResponse) =>
  void res.writeHead(code, { 'Content-Type': 'application/json' }).end('{}');

/** A bridge that refuses the Bearer token (`/screenshots/` 401); `res` is what its token-less `/res/` route answers. */
const refusing = (res: number) => (req: IncomingMessage, out: ServerResponse) =>
  status(req.url?.startsWith('/screenshots/') ? 401 : res)(req, out);

function makeHome(t: TestContext) {
  const homeDir = mkdtempSync(join(tmpdir(), 'tether-pair-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  return { homeDir, stateDir: join(homeDir, '.aside-tether') };
}

async function pair(port: number, home: { homeDir: string; stateDir: string }, env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const result = await runPair({
    env: { TETHER_HOST: '127.0.0.1', TETHER_PORT: String(port), ...env },
    ...home,
    exec: noTailscale,
    write: (line) => out.push(line),
    warn: (line) => err.push(line),
  });
  // The first line written is the QR block: leave it out, so that a failed assertion stays readable.
  return { result, out: out.slice(1).join('\n'), err: err.join('\n') };
}

test('pair warns when the running bridge rejects the token it is about to print (TETHER_TOKEN in pair\'s environment)', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, refusing(404));
  const { result, out, err } = await pair(bridge.port, makeHome(t), { TETHER_TOKEN: 'pair-token' });

  assert.equal(result.bridgeUp, true);
  assert.equal(result.tokenRejected, true);
  assert.match(out, /#token=pair-token/);
  assert.match(err, new RegExp(`warning: the bridge on 127\\.0\\.0\\.1:${bridge.port} rejects this token`));
  assert.match(err, /TETHER_TOKEN in this command's environment/);
  assert.match(err, /started with a different token/);
  assert.match(err, /same TETHER_TOKEN|restart the bridge/);
  assert.doesNotMatch(out, /rejects this token/);

  // The check is plain HTTP with no side effects: no WebSocket, no session. The token goes only to the
  // authenticated route; the second request tells a refused token from a Tailscale user allowlist.
  assert.equal(bridge.seen.upgrades, 0);
  const probes = bridge.seen.requests.filter((r) => r.url !== '/healthz');
  assert.equal(probes.length, 2);
  assert.equal(probes[0]!.method, 'HEAD');
  assert.match(probes[0]!.url, /^\/screenshots\/[0-9a-f]+$/);
  assert.equal(probes[0]!.authorization, 'Bearer pair-token');
  assert.match(probes[1]!.url, /^\/res\/[0-9a-f]+\/[0-9a-f]+$/);
  assert.equal(probes[1]!.authorization, undefined);
});

test('pair warning names the token file when the token came from the state dir', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, refusing(404));
  const home = makeHome(t);
  mkdirSync(home.stateDir, { recursive: true });
  writeFileSync(join(home.stateDir, 'token'), 'file-token\n');
  const { out, err } = await pair(bridge.port, home);

  assert.match(out, /#token=file-token/);
  assert.match(out, /^token from ~\/\.aside-tether\/token$/m);
  assert.match(err, /rejects this token \(from ~\/\.aside-tether\/token\)/);
  assert.equal(bridge.seen.requests.find((r) => r.url !== '/healthz')?.authorization, 'Bearer file-token');
});

test('pair says where this run took the token from, not ".env"', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, status(404));
  const fromEnv = await pair(bridge.port, makeHome(t), { TETHER_TOKEN: 'pair-token' });
  assert.match(fromEnv.out, /^token from TETHER_TOKEN in this command's environment$/m);
  assert.doesNotMatch(fromEnv.out, /\.env/);

  // A state dir outside the home dir (TETHER_HOME) is printed as it is.
  const home = makeHome(t);
  const elsewhere = { homeDir: join(home.homeDir, 'home'), stateDir: join(home.homeDir, 'scratch-state') };
  const fromFile = await pair(bridge.port, elsewhere);
  assert.ok(fromFile.out.split('\n').includes(`token from ${join(elsewhere.stateDir, 'token')}`), fromFile.out);
});

test('pair prints no token warning when the bridge accepts the token', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, status(404));
  const { result, out, err } = await pair(bridge.port, makeHome(t), { TETHER_TOKEN: 'pair-token' });

  assert.equal(result.bridgeUp, true);
  assert.equal(result.tokenRejected, false);
  assert.equal(err, '');
  assert.doesNotMatch(out, /rejects this token/);
  assert.equal(bridge.seen.upgrades, 0);
  assert.equal(bridge.seen.requests.filter((r) => r.url !== '/healthz').length, 1);
});

test('pair prints no token warning when the probe answer is neither 401 nor 404', { timeout: 10_000 }, async (t) => {
  for (const code of [500, 200, 403]) {
    const bridge = await fakeBridge(t, status(code));
    const { err, out } = await pair(bridge.port, makeHome(t), { TETHER_TOKEN: 'pair-token' });
    assert.equal(err, '', `status ${code}`);
    assert.doesNotMatch(out, /rejects this token/, `status ${code}`);
    assert.equal(bridge.seen.upgrades, 0);
  }
});

test('pair does not probe the token when the bridge is down', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, status(401));
  const out: string[] = [];
  const err: string[] = [];
  const result = await runPair({
    env: { TETHER_HOST: '127.0.0.1', TETHER_PORT: String(bridge.port), TETHER_TOKEN: 'pair-token' },
    ...makeHome(t),
    exec: noTailscale,
    checkHealth: async () => false,
    write: (line) => out.push(line),
    warn: (line) => err.push(line),
  });

  assert.equal(result.bridgeUp, false);
  assert.match(out.join('\n'), /the bridge is not running/);
  assert.equal(err.join('\n'), '');
  assert.deepEqual(bridge.seen.requests, []);
});

test('pair prints no token warning for a bridge with a Tailscale user allowlist (401 whatever the token)', { timeout: 10_000 }, async (t) => {
  // The bridge has the allowlist, this pair run does not know: `/res/` answers the identity-less request 403.
  const bridge = await fakeBridge(t, refusing(403));
  const unaware = await pair(bridge.port, makeHome(t), { TETHER_TOKEN: 'pair-token' });
  assert.equal(unaware.result.tokenRejected, false);
  assert.equal(unaware.err, '');

  // This pair run has the allowlist configured itself: it does not ask at all.
  const before = bridge.seen.requests.length;
  const aware = await pair(bridge.port, makeHome(t), { TETHER_TOKEN: 'pair-token', TETHER_TAILSCALE_USERS: 'me@example.com' });
  assert.equal(aware.result.bridgeUp, true);
  assert.equal(aware.err, '');
  assert.deepEqual(bridge.seen.requests.slice(before).map((r) => r.url), ['/healthz']);
});

test('probeBridgeToken: a bridge that does not answer in time, or is gone, is unknown', { timeout: 10_000 }, async (t) => {
  const hanging = await fakeBridge(t, () => { /* never answers */ });
  const started = Date.now();
  assert.equal(await probeBridgeToken(`http://127.0.0.1:${hanging.port}`, 'pair-token', 200), 'unknown');
  assert.ok(Date.now() - started < 2000);

  const gone = await fakeBridge(t, status(401));
  const closed = new Promise<void>((resolve) => gone.close(resolve));
  await closed;
  assert.equal(await probeBridgeToken(`http://127.0.0.1:${gone.port}`, 'pair-token', 200), 'unknown');
});

test('probeBridgeToken: 404 accepted, 401 rejected, and a token HTTP cannot carry unchanged is not judged', { timeout: 10_000 }, async (t) => {
  const accepting = await fakeBridge(t, status(404));
  const refusingBridge = await fakeBridge(t, refusing(404));
  assert.equal(await probeBridgeToken(`http://127.0.0.1:${accepting.port}`, 'pair-token'), 'accepted');
  assert.equal(await probeBridgeToken(`http://127.0.0.1:${refusingBridge.port}`, 'pair-token'), 'rejected');

  const before = refusingBridge.seen.requests.length;
  assert.equal(await probeBridgeToken(`http://127.0.0.1:${refusingBridge.port}`, 'pair-token '), 'unknown');
  assert.equal(await probeBridgeToken(`http://127.0.0.1:${refusingBridge.port}`, 'tok\nen'), 'unknown');
  assert.equal(refusingBridge.seen.requests.length, before);
});

test('probeBridgeToken against the real bridge HTTP server: accepted, rejected, unknown behind an allowlist', { timeout: 10_000 }, async (t) => {
  // No hub beyond its config: the probe must not reach anything that keeps state (a WebSocket would call hub.add).
  const serve = async (allowedTailscaleUsers: string[]) => {
    const logs: string[] = [];
    const server = createBridgeServer({ cfg: { clientDist: '.', token: 'bridge-token', allowedTailscaleUsers } } as unknown as Hub, (m) => logs.push(m));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert(address && typeof address === 'object');
    return { origin: `http://127.0.0.1:${address.port}`, logs };
  };

  const open = await serve([]);
  assert.equal(await probeBridgeToken(open.origin, 'bridge-token'), 'accepted');
  assert.equal(await probeBridgeToken(open.origin, 'other-token'), 'rejected');
  assert.deepEqual(open.logs, []);

  const allowlisted = await serve(['me@example.com']);
  assert.equal(await probeBridgeToken(allowlisted.origin, 'bridge-token'), 'unknown');
  assert.equal(await probeBridgeToken(allowlisted.origin, 'other-token'), 'unknown');
  assert.deepEqual(allowlisted.logs, []);
});

/** The fake bridge's requests with the random probe ids blanked. */
const urls = (bridge: { seen: { requests: Array<{ url: string }> } }) =>
  bridge.seen.requests.map((r) => r.url.replace(/[0-9a-f]{16}/g, '<id>'));

test('pair --port=N prints the link for port N and asks that bridge, not the saved or TETHER_PORT one (G-013)', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, status(404)); // `aside-tether start --port=N`: takes the token
  const other = await fakeBridge(t, refusing(404)); // whatever listens on the saved port: another bridge
  const home = makeHome(t);
  mkdirSync(home.stateDir, { recursive: true });
  writeFileSync(join(home.stateDir, 'config.json'), JSON.stringify({ version: 1, port: other.port }));

  const run = async (opts: { port?: number; env?: NodeJS.ProcessEnv }) => {
    const out: string[] = [];
    const err: string[] = [];
    const result = await runPair({
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      env: { TETHER_HOST: '127.0.0.1', TETHER_TOKEN: 'pair-token', ...opts.env },
      ...home,
      exec: noTailscale,
      write: (line) => out.push(line),
      warn: (line) => err.push(line),
    });
    return { result, out: out.slice(1).join('\n'), err: err.join('\n') };
  };

  // Control, as before: without --port the link and the checks go to the saved port.
  const plain = await run({});
  assert.equal(plain.result.url, `http://127.0.0.1:${other.port}/#token=pair-token`);
  assert.equal(plain.result.tokenRejected, true);
  assert.deepEqual(urls(bridge), []);
  other.seen.requests.length = 0;

  // --port wins over the saved port, and over TETHER_PORT (flag > env > config.json, as for `start`).
  for (const env of [{}, { TETHER_PORT: String(other.port) }]) {
    bridge.seen.requests.length = 0;
    const { result, out, err } = await run({ port: bridge.port, env });
    assert.equal(result.url, `http://127.0.0.1:${bridge.port}/#token=pair-token`);
    assert.equal(result.base, `http://127.0.0.1:${bridge.port}`);
    assert.match(out, new RegExp(`open: http://127\\.0\\.0\\.1:${bridge.port}/#token=pair-token`));
    assert.equal(result.bridgeUp, true);
    assert.equal(result.tokenRejected, false);
    assert.equal(err, '');
    assert.doesNotMatch(out, /not running/);
    // Health check and token probe both went to port N, with the token of the link.
    assert.deepEqual(urls(bridge), ['/healthz', '/screenshots/<id>']);
    assert.equal(bridge.seen.requests[1]!.authorization, 'Bearer pair-token');
    assert.deepEqual(urls(other), []);
  }
});

test('pair with an IPv6 TETHER_HOST prints a bracketed link and finds the bridge listening there (B-074)', { timeout: 10_000 }, async (t) => {
  const accepting = await fakeBridge(t, status(404), '::1');
  const home = makeHome(t);
  const { result, out, err } = await pair(accepting.port, home, { TETHER_HOST: '::1', TETHER_TOKEN: 'pair-token' });

  assert.equal(result.base, `http://[::1]:${accepting.port}`);
  assert.equal(result.url, `http://[::1]:${accepting.port}/#token=pair-token`);
  assert.ok(out.includes(`open: http://[::1]:${accepting.port}/#token=pair-token`), out);
  assert.equal(result.bridgeUp, true, out);
  assert.doesNotMatch(out, /not running/);
  assert.equal(err, '');
  // The health check and the token probe both reached the bridge on [::1].
  assert.deepEqual(urls(accepting), ['/healthz', '/screenshots/<id>']);
  assert.equal(accepting.seen.requests[1]!.authorization, 'Bearer pair-token');

  // The token probe works there too: a bridge on [::1] that refuses the token is reported.
  const refuses = await fakeBridge(t, refusing(404), '::1');
  const rejected = await pair(refuses.port, home, { TETHER_HOST: '::1', TETHER_TOKEN: 'pair-token' });
  assert.equal(rejected.result.bridgeUp, true, rejected.out);
  assert.equal(rejected.result.tokenRejected, true);
  assert.match(rejected.err, /rejects this token/);
});

test('pair --port=N passes N to the Tailscale lookup and names it in every port warning (G-013)', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, refusing(404));
  const home = makeHome(t);
  // Tailscale is there, with a serve entry for the saved port only.
  const tailscale: ExecFn = async (_file, args) => {
    if (args[0] === 'serve') {
      return { stdout: JSON.stringify({ Web: { 'laptop.tail.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:8787' } } } } }), stderr: '' };
    }
    return { stdout: JSON.stringify({ Self: { DNSName: 'laptop.tail.ts.net.' } }), stderr: '' };
  };
  const out: string[] = [];
  const err: string[] = [];
  const result = await runPair({
    port: bridge.port,
    env: { TETHER_HOST: '127.0.0.1', TETHER_TOKEN: 'pair-token' },
    ...home,
    exec: tailscale,
    write: (line) => out.push(line),
    warn: (line) => err.push(line),
  });
  // The serve entry for 8787 on :443 is not this bridge's: neither a link to it (the bare tailnet name)
  // nor the bare `serve --bg N` that would replace it (B-071). The link and the command use HTTPS port N.
  assert.equal(result.via, 'tailnet');
  assert.equal(result.url, `https://laptop.tail.ts.net:${bridge.port}/#token=pair-token`);
  assert.match(out.join('\n'), new RegExp(`no \`tailscale serve\` entry proxies to port ${bridge.port}\\. Run once: tailscale serve --bg --https=${bridge.port} http://127\\.0\\.0\\.1:${bridge.port}$`, 'm'));
  assert.doesNotMatch(out.join('\n'), new RegExp(`tailscale serve --bg ${bridge.port}\\b`));
  assert.doesNotMatch(out.join('\n'), /https:\/\/laptop\.tail\.ts\.net\/#token=/);
  assert.match(err.join('\n'), new RegExp(`the bridge on 127\\.0\\.0\\.1:${bridge.port} rejects this token`));
});

test('pair gives the local link and the reason when no HTTPS port can be named for the bridge (B-071)', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, status(404));
  const home = makeHome(t);
  const entry = (proxy: string) => ({ Handlers: { '/': { Proxy: proxy } } });
  for (const [serveStatus, reason] of [
    [() => JSON.stringify({ Web: { 'laptop.tail.ts.net:443': entry('http://127.0.0.1:8787'), [`laptop.tail.ts.net:${bridge.port}`]: entry('http://127.0.0.1:3000') } }),
      new RegExp(`^warning: this link only works on the laptop itself: HTTPS ports 443 and ${bridge.port} already have other \`tailscale serve\` entries.* tailscale serve --bg --https=8443 http://127\\.0\\.0\\.1:${bridge.port}$`, 'm')],
    [() => { throw new Error('timed out'); },
      new RegExp(`^warning: this link only works on the laptop itself: could not read \`tailscale serve status\` \\(timed out\\).* tailscale serve --bg --https=${bridge.port} http://127\\.0\\.0\\.1:${bridge.port}$`, 'm')],
  ] as const) {
    const tailscale: ExecFn = async (_file, args) => {
      if (args[0] === 'serve') return { stdout: serveStatus(), stderr: '' };
      return { stdout: JSON.stringify({ Self: { DNSName: 'laptop.tail.ts.net.' } }), stderr: '' };
    };
    const out: string[] = [];
    const result = await runPair({
      port: bridge.port,
      env: { TETHER_HOST: '127.0.0.1', TETHER_TOKEN: 'pair-token' },
      ...home,
      exec: tailscale,
      write: (line) => out.push(line),
      warn: () => {},
    });
    assert.equal(result.via, 'local');
    assert.equal(result.url, `http://127.0.0.1:${bridge.port}/#token=pair-token`);
    assert.match(out.join('\n'), reason);
    assert.doesNotMatch(out.join('\n'), /Tailscale not found/);
  }
});

test('pair --port=N for a port nothing listens on says to start the bridge with the same --port (G-013)', { timeout: 10_000 }, async (t) => {
  const bridge = await fakeBridge(t, status(404));
  const port = bridge.port;
  await new Promise<void>((done) => bridge.close(done)); // a free port number

  const out: string[] = [];
  const result = await runPair({
    port,
    env: { TETHER_HOST: '127.0.0.1', TETHER_TOKEN: 'pair-token' },
    ...makeHome(t),
    exec: noTailscale,
    write: (line) => out.push(line),
    warn: () => {},
  });
  assert.equal(result.bridgeUp, false);
  assert.ok(
    out.includes(`warning: the bridge is not running on 127.0.0.1:${port}. Start it with: aside-tether start --port=${port}`),
    out.slice(1).join('\n'),
  );

  // Without --port the hint stays as it was.
  const plain: string[] = [];
  await runPair({
    env: { TETHER_HOST: '127.0.0.1', TETHER_PORT: String(port), TETHER_TOKEN: 'pair-token' },
    ...makeHome(t),
    exec: noTailscale,
    write: (line) => plain.push(line),
    warn: () => {},
  });
  assert.ok(plain.includes(`warning: the bridge is not running on 127.0.0.1:${port}. Start it with: aside-tether start`), plain.slice(1).join('\n'));
});

/** Run an entry script as the user would; no `tailscale` on PATH, state in a scratch TETHER_HOME. */
function runEntry(t: TestContext, entry: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const home = makeHome(t);
  mkdirSync(home.stateDir, { recursive: true });
  const child = spawn(process.execPath, [entry, ...args], {
    env: { PATH: home.homeDir, HOME: home.homeDir, TETHER_HOME: home.stateDir, TETHER_HOST: '127.0.0.1', TETHER_TOKEN: 'pair-token', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    // The QR block is left out, so that a failed assertion stays readable.
    child.on('close', (code) => resolve({ code, stdout: stdout.split('\n').filter((l) => !l.includes('\x1b')).join('\n'), stderr })));
}

const binEntry = fileURLToPath(new URL('../../../bin/aside-tether.mjs', import.meta.url));
const pairEntry = fileURLToPath(new URL('./pair.ts', import.meta.url));

for (const [name, entry, prefix] of [
  ['aside-tether pair', binEntry, ['pair']],
  ['npm run pair --', pairEntry, []],
] as const) {
  test(`${name} --port=N: link and checks for port N; a bad port or --help never prints a link (G-013)`, { timeout: 20_000 }, async (t) => {
    const bridge = await fakeBridge(t, status(404));
    const other = await fakeBridge(t, refusing(404));

    const ok = await runEntry(t, entry, [...prefix, `--port=${bridge.port}`], { TETHER_PORT: String(other.port) });
    assert.equal(ok.code, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`open: http://127\\.0\\.0\\.1:${bridge.port}/#token=pair-token`));
    assert.doesNotMatch(ok.stdout, /not running/);
    assert.equal(ok.stderr, '');
    assert.deepEqual(urls(bridge), ['/healthz', '/screenshots/<id>']);
    assert.deepEqual(urls(other), []);

    const bad = await runEntry(t, entry, [...prefix, '--port=abc'], { TETHER_PORT: String(other.port) });
    assert.equal(bad.code, 2, bad.stderr);
    assert.match(bad.stderr, /^aside-tether: --port must be a whole number from 1 to 65535, got "abc"$/m);
    assert.doesNotMatch(bad.stdout, /#token=/);

    const help = await runEntry(t, entry, [...prefix, '--help'], { TETHER_PORT: String(other.port) });
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /^Usage: aside-tether pair \[--copy\] \[--port=N\]$/m);
    assert.match(help.stdout, /^  --port=N /m);
    assert.doesNotMatch(help.stdout, /#token=/);
    assert.deepEqual(urls(other), []);
  });
}
