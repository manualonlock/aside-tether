import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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
    `aside-tether: port ${address.port} is already in use (another bridge running? use --port or \`aside-tether stop\`)\n`);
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
