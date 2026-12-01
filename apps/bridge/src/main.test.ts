import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runPair } from './pair.ts';

test('bridge startup reports a busy port and preserves the existing PID file', { timeout: 10_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const listener = createServer();
  t.after(() => listener.close());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');

  const pidFile = join(home, 'bridge.pid');
  const ownerPid = `${process.pid}\n`;
  writeFileSync(pidFile, ownerPid);

  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawnSync(process.execPath, [
    entry, `--port=${address.port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
  ], {
    env: {
      TETHER_HOME: home,
      TETHER_HOST: '127.0.0.1',
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    },
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });

  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.equal(readFileSync(pidFile, 'utf8'), ownerPid);
  assert.equal(child.stdout, '');
  assert.doesNotMatch(child.stderr, /Unhandled 'error' event/);
  assert.equal(child.stderr,
    `aside-tether: port ${address.port} is already in use (another bridge running? use --port=N and pair with \`aside-tether pair --port=N\`, or \`aside-tether stop\`)\n`);
});

test('bridge startup reports any other listen error in one line', { timeout: 10_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve an ephemeral port number (--port=0 is rejected by the CLI).
  const listener = createServer();
  t.after(() => listener.close());
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');

  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  // 192.0.2.1 (TEST-NET-1) is never a local address, so listen fails with EADDRNOTAVAIL.
  const child = spawnSync(process.execPath, [
    entry, `--port=${address.port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
  ], {
    env: {
      TETHER_HOME: home,
      TETHER_HOST: '192.0.2.1',
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    },
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });

  assert.ifError(child.error);
  assert.equal(child.status, 1, child.stderr);
  assert.equal(child.stdout, '');
  assert.doesNotMatch(child.stderr, /Unhandled 'error' event/);
  assert.match(child.stderr, /^aside-tether: listen EADDRNOTAVAIL[^\n]*\n$/);
  assert.equal(existsSync(join(home, 'bridge.pid')), false);
});

test('bridge keeps its PID file until shutdown has finished, then removes it', { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve an ephemeral port number (--port=0 is rejected by the CLI), then free it for the bridge.
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');
  listener.close();
  await once(listener, 'close');

  const pidFile = join(home, 'bridge.pid');
  // Preload: report whether the PID file still exists at the moment the bridge closes its HTTP server,
  // i.e. after hub.shutdown() has returned.
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { Server } from 'node:http';
    import { existsSync } from 'node:fs';
    const close = Server.prototype.close;
    Server.prototype.close = function (...args) {
      console.log('pidfile-at-server-close=' + existsSync(${JSON.stringify(pidFile)}));
      return close.apply(this, args);
    };
  `)}`;
  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawn(process.execPath, [
    '--import', preload,
    entry, `--port=${address.port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
  ], {
    env: {
      TETHER_HOME: home,
      TETHER_HOST: '127.0.0.1',
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = once(child, 'exit');

  for (let i = 0; i < 100 && !existsSync(pidFile) && child.exitCode === null; i++) await sleep(50);
  assert.equal(readFileSync(pidFile, 'utf8'), `${child.pid}\n`, out);

  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 0, out);
  assert.match(out, /SIGTERM: shutting down/);
  assert.match(out, /pidfile-at-server-close=true/, out);
  assert.equal(existsSync(pidFile), false);
});

test('a repeated SIGTERM during shutdown is ignored: the bridge finishes shutting down', { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve an ephemeral port number (--port=0 is rejected by the CLI), then free it for the bridge.
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');
  listener.close();
  await once(listener, 'close');

  const pidFile = join(home, 'bridge.pid');
  // Preload: make hub.shutdown() slow, so that a second SIGTERM (what `aside-tether stop` sends after
  // `launchctl bootout` already signalled the bridge) arrives while shutdown is still running.
  const preload = `data:text/javascript,${encodeURIComponent(`
    import { Hub } from ${JSON.stringify(new URL('./server/hub.ts', import.meta.url).href)};
    const shutdown = Hub.prototype.shutdown;
    Hub.prototype.shutdown = async function (...args) {
      console.log('hub-shutdown-start');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await shutdown.apply(this, args);
      console.log('hub-shutdown-done');
    };
  `)}`;
  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawn(process.execPath, [
    '--import', preload,
    entry, `--port=${address.port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
  ], {
    env: {
      TETHER_HOME: home,
      TETHER_HOST: '127.0.0.1',
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = once(child, 'exit');

  for (let i = 0; i < 100 && !existsSync(pidFile) && child.exitCode === null; i++) await sleep(50);
  assert.equal(readFileSync(pidFile, 'utf8'), `${child.pid}\n`, out);

  child.kill('SIGTERM');
  for (let i = 0; i < 100 && !out.includes('hub-shutdown-start') && child.exitCode === null; i++) await sleep(20);
  assert.match(out, /hub-shutdown-start/, out);
  child.kill('SIGTERM');

  const [code, signal] = await exited;
  assert.equal(signal, null, out);
  assert.equal(code, 0, out);
  assert.match(out, /hub-shutdown-done/, out);
  assert.equal(out.match(/SIGTERM: shutting down/g)?.length, 1, out);
  assert.equal(existsSync(pidFile), false);
});

test('a second bridge on the same state dir keeps the first bridge\'s PID file', { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve two ephemeral port numbers (--port=0 is rejected by the CLI), then free them for the bridges.
  const ports: number[] = [];
  const listeners = [createServer(), createServer()];
  for (const listener of listeners) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert(address && typeof address === 'object');
    ports.push(address.port);
  }
  for (const listener of listeners) {
    listener.close();
    await once(listener, 'close');
  }

  const pidFile = join(home, 'bridge.pid');
  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const start = (port: number) => {
    const child = spawn(process.execPath, [
      entry, `--port=${port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
    ], {
      env: {
        TETHER_HOME: home,
        TETHER_HOST: '127.0.0.1',
        TETHER_TOKEN: 'test-token',
        TETHER_ASIDE_BIN: join(home, 'fake-aside'),
        TETHER_ASIDE_HOME: home,
        TETHER_ASIDE_USER_DATA: home,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { child.kill('SIGKILL'); });
    const log = { out: '' };
    child.stdout.on('data', (d) => { log.out += d; });
    child.stderr.on('data', (d) => { log.out += d; });
    return { child, log, exited: once(child, 'exit') };
  };
  const listening = async (b: ReturnType<typeof start>) => {
    for (let i = 0; i < 200 && !b.log.out.includes('bridge listening on') && b.child.exitCode === null; i++) await sleep(50);
    assert.match(b.log.out, /bridge listening on/, b.log.out);
  };
  const healthy = async (port: number) => (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).ok;

  const a = start(ports[0]!);
  await listening(a);
  assert.equal(readFileSync(pidFile, 'utf8'), `${a.child.pid}\n`, a.log.out);

  const b = start(ports[1]!);
  await listening(b);
  assert.equal(await healthy(ports[1]!), true);
  assert.equal(readFileSync(pidFile, 'utf8'), `${a.child.pid}\n`, 'the second bridge must not take over the PID file');
  assert.ok(
    b.log.out.includes(`another bridge (pid ${a.child.pid}) already owns ${pidFile}; \`aside-tether stop\` will not stop this one (port ${ports[1]})`),
    b.log.out,
  );

  b.child.kill('SIGTERM');
  const [bCode] = await b.exited;
  assert.equal(bCode, 0, b.log.out);
  assert.equal(readFileSync(pidFile, 'utf8'), `${a.child.pid}\n`, 'stopping the second bridge must leave the PID file of the first');
  assert.equal(await healthy(ports[0]!), true);

  a.child.kill('SIGTERM');
  const [aCode] = await a.exited;
  assert.equal(aCode, 0, a.log.out);
  assert.equal(existsSync(pidFile), false);
});

test('start --ts on a non-default port names that port in the `aside-tether pair` hint (B-047)', { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve an ephemeral port number (--port=0 is rejected by the CLI), then free it for the bridge.
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');
  listener.close();
  await once(listener, 'close');

  // A stub `tailscale`, the only thing on the bridge's PATH: the real CLI is never run.
  const binDir = join(home, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'tailscale'), [
    '#!/bin/sh',
    'if [ "$1 $2" = "status --json" ]; then echo \'{"Self":{"DNSName":"stub-host.tail0.ts.net."}}\'; exit 0; fi',
    'if [ "$1 $2" = "serve status" ]; then echo \'{}\'; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(join(binDir, 'tailscale'), 0o755);

  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawn(process.execPath, [
    entry, `--port=${address.port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--ts', '--no-h264',
  ], {
    env: {
      PATH: binDir,
      TETHER_HOME: home,
      TETHER_HOST: '127.0.0.1',
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = once(child, 'exit');

  for (let i = 0; i < 200 && !out.includes('pair the phone once') && child.exitCode === null; i++) await sleep(50);
  child.kill('SIGTERM');
  await exited;

  assert.ok(
    out.includes(`pair the phone once: https://stub-host.tail0.ts.net/#token=test-token (or run \`aside-tether pair --port=${address.port}\` for a QR code)`),
    out,
  );
  assert.ok(out.includes(`expose it on the tailnet (once): tailscale serve --bg ${address.port}`), out);
  assert.doesNotMatch(out, /8787/);
});

test('start --ts names --port in the `aside-tether pair` hint exactly when the bare command would check another port (B-073)', { timeout: 30_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve two ephemeral port numbers (--port=0 is rejected by the CLI), then free them: one for the
  // bridge, one that nothing listens on.
  const listeners = [createServer(), createServer()];
  const ports: number[] = [];
  for (const listener of listeners) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert(address && typeof address === 'object');
    ports.push(address.port);
  }
  for (const listener of listeners) {
    listener.close();
    await once(listener, 'close');
  }
  const [bridgePort, otherPort] = ports as [number, number];

  // A stub `tailscale`, the only thing on the bridge's PATH: the real CLI is never run.
  const binDir = join(home, 'bin');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'tailscale'), [
    '#!/bin/sh',
    'if [ "$1 $2" = "status --json" ]; then echo \'{"Self":{"DNSName":"stub-host.tail0.ts.net."}}\'; exit 0; fi',
    'if [ "$1 $2" = "serve status" ]; then echo \'{}\'; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'));
  chmodSync(join(binDir, 'tailscale'), 0o755);

  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  /** Start the bridge on `bridgePort`, read its pair hint, and run the hinted `pair` in the same environment. */
  const hintFor = async (savedPort: number, envPort: number, flags: string[]) => {
    writeFileSync(join(home, 'config.json'), JSON.stringify({ version: 1, port: savedPort }));
    const env = {
      TETHER_HOME: home,
      TETHER_HOST: '127.0.0.1',
      TETHER_PORT: String(envPort),
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    };
    const child = spawn(process.execPath, [
      entry, ...flags, '--profile=fake', '--driver=repl', '--frames=repl', '--ts', '--no-h264',
    ], { env: { PATH: binDir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    t.after(() => { child.kill('SIGKILL'); });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const exited = once(child, 'exit');
    for (let i = 0; i < 200 && !out.includes('pair the phone once') && child.exitCode === null; i++) await sleep(50);

    const hint = /\(or run `aside-tether pair( --port=(\d+))?` for a QR code\)/.exec(out);
    assert.ok(hint, out);
    // What the user gets from typing the hinted command in the shell the bridge was started from.
    const lines: string[] = [];
    const paired = await runPair({
      ...(hint[2] !== undefined ? { port: Number(hint[2]) } : {}),
      env,
      exec: async () => { throw new Error('tailscale not installed'); },
      write: (line) => lines.push(line),
      warn: (line) => lines.push(line),
    });
    child.kill('SIGTERM');
    await exited;
    return { command: `aside-tether pair${hint[1] ?? ''}`, paired, out, pairOut: lines.slice(1).join('\n') };
  };

  // The saved port is this bridge's port, but TETHER_PORT is exported with another one: a bare `pair`
  // takes TETHER_PORT first, so the hint has to name the port.
  const exported = await hintFor(bridgePort, otherPort, [`--port=${bridgePort}`]);
  assert.equal(exported.command, `aside-tether pair --port=${bridgePort}`, exported.out);
  assert.equal(exported.paired.bridgeUp, true, exported.pairOut);
  assert.equal(exported.paired.url, `http://127.0.0.1:${bridgePort}/#token=test-token`);

  // The bridge runs on the exported TETHER_PORT (no --port flag) while another port is saved: the bare
  // `pair` already checks this bridge.
  const bare = await hintFor(otherPort, bridgePort, []);
  assert.equal(bare.command, 'aside-tether pair', bare.out);
  assert.equal(bare.paired.bridgeUp, true, bare.pairOut);
  assert.equal(bare.paired.url, `http://127.0.0.1:${bridgePort}/#token=test-token`);
});

test('start on an IPv6 TETHER_HOST prints URLs with the host in brackets (B-074)', { timeout: 20_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve an ephemeral port number (--port=0 is rejected by the CLI), then free it for the bridge.
  const listener = createServer();
  listener.listen(0, '::1');
  await once(listener, 'listening');
  const address = listener.address();
  assert(address && typeof address === 'object');
  listener.close();
  await once(listener, 'close');

  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const child = spawn(process.execPath, [
    entry, `--port=${address.port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
  ], {
    env: {
      TETHER_HOME: home,
      TETHER_HOST: '::1',
      TETHER_TOKEN: 'test-token',
      TETHER_ASIDE_BIN: join(home, 'fake-aside'),
      TETHER_ASIDE_HOME: home,
      TETHER_ASIDE_USER_DATA: home,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { child.kill('SIGKILL'); });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = once(child, 'exit');

  for (let i = 0; i < 200 && !out.includes('open locally') && child.exitCode === null; i++) await sleep(50);
  // The printed link is the one that answers.
  const link = /open locally: (\S+)\/#token=test-token /.exec(out);
  assert.ok(link, out);
  const health = await fetch(`${link[1]}/healthz`, { signal: AbortSignal.timeout(2000) }).then((r) => r.ok, () => false);
  child.kill('SIGTERM');
  await exited;

  assert.equal(link[1], `http://[::1]:${address.port}`, out);
  assert.equal(health, true, out);
  assert.ok(out.includes(`bridge listening on http://[::1]:${address.port}\n`), out);
});

test('start --ts never replaces a foreign `tailscale serve` :443 entry (B-071)', { timeout: 40_000 }, async (t) => {
  // Start the bridge with a stub `tailscale` (the only thing on its PATH: the real CLI is never run) whose
  // `serve status --json` is scripted; returns the bridge log and every argument list the stub was called with.
  const start = async (serveStatus: string[]) => {
    const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    // Reserve an ephemeral port number (--port=0 is rejected by the CLI), then free it for the bridge.
    const listener = createServer();
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert(address && typeof address === 'object');
    const port = address.port;
    listener.close();
    await once(listener, 'close');

    const binDir = join(home, 'bin');
    const callsFile = join(home, 'tailscale-calls.log');
    mkdirSync(binDir);
    writeFileSync(join(binDir, 'tailscale'), [
      '#!/bin/sh',
      `echo "$*" >> '${callsFile}'`,
      'if [ "$1 $2" = "status --json" ]; then echo \'{"Self":{"DNSName":"stub-host.tail0.ts.net."}}\'; exit 0; fi',
      'if [ "$1 $2" = "serve status" ]; then',
      ...serveStatus.map((line) => line.replaceAll('PORT', String(port)).replaceAll('HOME', home)),
      'fi',
      `if [ "$1 $2" = "serve --bg" ]; then : > '${home}/served'; fi`,
      'exit 0',
      '',
    ].join('\n'));
    chmodSync(join(binDir, 'tailscale'), 0o755);

    const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
    const child = spawn(process.execPath, [
      entry, `--port=${port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--ts', '--no-h264',
    ], {
      env: {
        PATH: binDir,
        TETHER_HOME: home,
        TETHER_HOST: '127.0.0.1',
        TETHER_TOKEN: 'test-token',
        TETHER_ASIDE_BIN: join(home, 'fake-aside'),
        TETHER_ASIDE_HOME: home,
        TETHER_ASIDE_USER_DATA: home,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { child.kill('SIGKILL'); });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const exited = once(child, 'exit');
    for (let i = 0; i < 200 && !out.includes('pair the phone once') && child.exitCode === null; i++) await sleep(50);
    child.kill('SIGTERM');
    await exited;
    const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
    return { out, port, calls, changes: calls.filter((line) => line.startsWith('serve ') && !line.startsWith('serve status')) };
  };
  const entry = (hostPort: string, target: string) => `"${hostPort}":{"Handlers":{"/":{"Proxy":"http://127.0.0.1:${target}"}}}`;
  const other = entry('stub-host.tail0.ts.net:443', '8787');

  // :443 proxies to another bridge: this one is served on its own HTTPS port, and the link names it.
  const taken = await start([
    `  if [ -f 'HOME/served' ]; then echo '{"Web":{${other},${entry('stub-host.tail0.ts.net:PORT', 'PORT')}}}'; exit 0; fi`,
    `  echo '{"TCP":{"443":{"HTTPS":true}},"Web":{${other}}}'; exit 0`,
  ]);
  assert.deepEqual(taken.changes, [`serve --bg --https=${taken.port} http://127.0.0.1:${taken.port}`], taken.out);
  assert.ok(taken.out.includes(`started tailscale serve for port ${taken.port}`), taken.out);
  assert.ok(taken.out.includes(`pair the phone once: https://stub-host.tail0.ts.net:${taken.port}/#token=test-token `), taken.out);
  assert.doesNotMatch(taken.out, /https:\/\/stub-host\.tail0\.ts\.net\/#token=/);

  // The serve status cannot be read: nothing is changed, the reason and the local link are logged.
  const unreadable = await start(['  echo "failed to connect to local tailscaled" >&2; exit 1']);
  assert.deepEqual(unreadable.changes, [], unreadable.out);
  assert.match(unreadable.out, /warning: failed to start tailscale serve: could not read `tailscale serve status` \(failed to connect to local tailscaled\)/);
  assert.ok(unreadable.out.includes(`pair the phone once: http://127.0.0.1:${unreadable.port}/#token=test-token `), unreadable.out);
  assert.doesNotMatch(unreadable.out, /https:\/\/stub-host\.tail0\.ts\.net\/#token=/);
  assert.doesNotMatch(unreadable.out, /Tailscale not found/);
});

test('a second bridge takes over the PID file once the first bridge is gone, so `stop` can find it (B-053)', { timeout: 40_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // Reserve two ephemeral port numbers (--port=0 is rejected by the CLI), then free them for the bridges.
  const ports: number[] = [];
  const listeners = [createServer(), createServer()];
  for (const listener of listeners) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert(address && typeof address === 'object');
    ports.push(address.port);
  }
  for (const listener of listeners) {
    listener.close();
    await once(listener, 'close');
  }

  const pidFile = join(home, 'bridge.pid');
  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const start = (port: number) => {
    const child = spawn(process.execPath, [
      entry, `--port=${port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
    ], {
      env: {
        TETHER_HOME: home,
        TETHER_HOST: '127.0.0.1',
        TETHER_TOKEN: 'test-token',
        TETHER_ASIDE_BIN: join(home, 'fake-aside'),
        TETHER_ASIDE_HOME: home,
        TETHER_ASIDE_USER_DATA: home,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { child.kill('SIGKILL'); });
    const log = { out: '' };
    child.stdout.on('data', (d) => { log.out += d; });
    child.stderr.on('data', (d) => { log.out += d; });
    return { child, log, exited: once(child, 'exit') };
  };
  const listening = async (b: ReturnType<typeof start>) => {
    for (let i = 0; i < 200 && !b.log.out.includes('bridge listening on') && b.child.exitCode === null; i++) await sleep(50);
    assert.match(b.log.out, /bridge listening on/, b.log.out);
  };
  const healthy = async (port: number) => (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).ok;

  const a = start(ports[0]!);
  await listening(a);
  const b = start(ports[1]!);
  await listening(b);
  assert.equal(readFileSync(pidFile, 'utf8'), `${a.child.pid}\n`, b.log.out);

  // The first bridge exits and removes the PID file; the second one still serves.
  a.child.kill('SIGTERM');
  const [aCode] = await a.exited;
  assert.equal(aCode, 0, a.log.out);
  assert.equal(await healthy(ports[1]!), true);

  const owner = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8') : '<no PID file>');
  for (let i = 0; i < 150 && owner() !== `${b.child.pid}\n`; i++) await sleep(100);
  assert.equal(owner(), `${b.child.pid}\n`, b.log.out);
  assert.ok(b.log.out.includes(`took over ${pidFile}: \`aside-tether stop\` now stops this bridge (port ${ports[1]})`), b.log.out);

  b.child.kill('SIGTERM');
  const [bCode] = await b.exited;
  assert.equal(bCode, 0, b.log.out);
  assert.equal(existsSync(pidFile), false);
});

test('a second bridge never re-creates a state dir that was removed, e.g. by `uninstall` (B-070)', { timeout: 40_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'tether-start-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // The state dir is a directory of its own: nothing but the bridges' PID file handling writes into it.
  const stateDir = join(home, 'state');
  // Reserve two ephemeral port numbers (--port=0 is rejected by the CLI), then free them for the bridges.
  const ports: number[] = [];
  const listeners = [createServer(), createServer()];
  for (const listener of listeners) {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const address = listener.address();
    assert(address && typeof address === 'object');
    ports.push(address.port);
  }
  for (const listener of listeners) {
    listener.close();
    await once(listener, 'close');
  }

  const pidFile = join(stateDir, 'bridge.pid');
  const entry = fileURLToPath(new URL('./main.ts', import.meta.url));
  const start = (port: number) => {
    const child = spawn(process.execPath, [
      entry, `--port=${port}`, '--profile=fake', '--driver=repl', '--frames=repl', '--no-ts', '--no-h264',
    ], {
      env: {
        TETHER_HOME: stateDir,
        TETHER_HOST: '127.0.0.1',
        TETHER_TOKEN: 'test-token',
        TETHER_ASIDE_BIN: join(home, 'fake-aside'),
        TETHER_ASIDE_HOME: home,
        TETHER_ASIDE_USER_DATA: home,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => { child.kill('SIGKILL'); });
    const log = { out: '' };
    child.stdout.on('data', (d) => { log.out += d; });
    child.stderr.on('data', (d) => { log.out += d; });
    return { child, log, exited: once(child, 'exit') };
  };
  const listening = async (b: ReturnType<typeof start>) => {
    for (let i = 0; i < 200 && !b.log.out.includes('bridge listening on') && b.child.exitCode === null; i++) await sleep(50);
    assert.match(b.log.out, /bridge listening on/, b.log.out);
  };
  const healthy = async (port: number) => (await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(2000) })).ok;

  const a = start(ports[0]!);
  await listening(a);
  const b = start(ports[1]!);
  await listening(b);
  assert.equal(readFileSync(pidFile, 'utf8'), `${a.child.pid}\n`, b.log.out);

  // What `uninstall` does: stop the bridge of the PID file, then remove the state dir. The second bridge still serves.
  a.child.kill('SIGTERM');
  const [aCode] = await a.exited;
  assert.equal(aCode, 0, a.log.out);
  rmSync(stateDir, { recursive: true, force: true });
  assert.equal(existsSync(stateDir), false);

  // Longer than one re-claim period (5 s): the removed dir must stay removed.
  for (let i = 0; i < 65; i++) {
    await sleep(100);
    assert.equal(existsSync(stateDir), false, `the state dir is back after ${(i + 1) * 100} ms\n${b.log.out}`);
  }
  assert.equal(await healthy(ports[1]!), true);
  // A tick in the few ms between the first bridge's exit and the removal takes the PID file over and ends the loop there.
  if (!b.log.out.includes(`took over ${pidFile}`)) {
    const line = `state dir ${stateDir} was removed; this bridge (pid ${b.child.pid}, port ${ports[1]}) is no longer tracked — stop it with Ctrl-C or kill ${b.child.pid}`;
    assert.equal(b.log.out.split(line).length - 1, 1, b.log.out);
  }

  b.child.kill('SIGTERM');
  const [bCode] = await b.exited;
  assert.equal(bCode, 0, b.log.out);
  assert.equal(existsSync(stateDir), false);
});
