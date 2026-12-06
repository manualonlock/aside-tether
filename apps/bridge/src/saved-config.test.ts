import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configFilePath, listPidFiles, pidFilePath, readPidFile, readSavedConfig, removePidFile, writePidFile } from './saved-config.ts';

function makeStateDir(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'tether-pid-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'state');
}

test('each bridge has a PID file named after its port; the v0.5.0 name stays `bridge.pid`', (t) => {
  const stateDir = makeStateDir(t);

  assert.equal(pidFilePath({ stateDir }), join(stateDir, 'bridge.pid'));
  assert.equal(pidFilePath({ stateDir }, 47140), join(stateDir, 'bridge-47140.pid'));
  assert.equal(pidFilePath({ stateDir }, 47140, 515151), join(stateDir, 'bridge-47140-515151.pid'));

  // Round trip: the state dir is created, the file holds `<pid>\n`, mode 0600, and no temp file is left.
  const file = writePidFile(515151, { stateDir }, 47140);
  assert.equal(file, join(stateDir, 'bridge-47140.pid'));
  assert.equal(readFileSync(file, 'utf8'), '515151\n');
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(readPidFile(file), 515151);
  assert.deepEqual(readdirSync(stateDir), ['bridge-47140.pid']);

  // Writing again replaces the content in one step; other bridges' files are not touched.
  writePidFile(616161, { stateDir }, 47141);
  writePidFile(717171, { stateDir }, 47140);
  assert.equal(readPidFile(file), 717171);
  assert.equal(readPidFile(pidFilePath({ stateDir }, 47141)), 616161);
  assert.deepEqual(readdirSync(stateDir).sort(), ['bridge-47140.pid', 'bridge-47141.pid']);

  // The legacy file (no port) and the per-process name work the same way.
  assert.equal(writePidFile(424242, { stateDir }), join(stateDir, 'bridge.pid'));
  assert.equal(readFileSync(join(stateDir, 'bridge.pid'), 'utf8'), '424242\n');
  assert.equal(writePidFile(818181, { stateDir }, 47140, true), join(stateDir, 'bridge-47140-818181.pid'));
  assert.equal(readPidFile(join(stateDir, 'bridge-47140-818181.pid')), 818181);
  assert.equal(readdirSync(stateDir).some((name) => name.endsWith('.tmp')), false);
});

test('the PID file keeps the time it was written as its mtime (stop compares it with the process start)', (t) => {
  const stateDir = makeStateDir(t);
  const file = writePidFile(424242, { stateDir }, 47140);
  const past = new Date(Date.now() - 600_000);
  utimesSync(file, past, past);

  const before = Date.now();
  writePidFile(515151, { stateDir }, 47140);

  assert.ok(statSync(file).mtimeMs >= before - 2000, `mtime ${statSync(file).mtimeMs} is older than the write at ${before}`);
});

test('readPidFile answers null for a missing, empty or malformed file', (t) => {
  const stateDir = makeStateDir(t);
  mkdirSync(stateDir, { recursive: true });
  const file = pidFilePath({ stateDir }, 47140);

  assert.equal(readPidFile(file), null);
  for (const content of ['', '\n', 'abc\n', '12.5\n', '0\n', '1\n', '-7\n']) {
    writeFileSync(file, content);
    assert.equal(readPidFile(file), null, JSON.stringify(content));
  }
  writeFileSync(file, ' 4242 \n');
  assert.equal(readPidFile(file), 4242);
});

test('removePidFile removes a file only while it still holds the expected PID', (t) => {
  const stateDir = makeStateDir(t);
  const mine = writePidFile(515151, { stateDir }, 47140);
  const other = writePidFile(616161, { stateDir }, 47141);

  // Another bridge wrote its PID into the file meanwhile: it is not mine to remove any more.
  writePidFile(717171, { stateDir }, 47140);
  removePidFile(mine, 515151);
  assert.equal(readPidFile(mine), 717171);

  removePidFile(mine, 717171);
  assert.equal(existsSync(mine), false);
  assert.equal(readPidFile(other), 616161);

  // No expected PID: removed whatever it holds. A missing file or state dir is fine, and stays missing.
  removePidFile(other);
  assert.equal(existsSync(other), false);
  removePidFile(other, 616161);
  rmSync(stateDir, { recursive: true, force: true });
  removePidFile(mine, 515151);
  assert.equal(existsSync(stateDir), false);
});

test('removePidFile never throws: a file that cannot be removed is left where it is (B-094)', { skip: process.getuid?.() === 0 }, (t) => {
  const stateDir = makeStateDir(t);
  const file = writePidFile(515151, { stateDir }, 47140);
  // Read-only state dir: `rm` fails with EACCES.
  chmodSync(stateDir, 0o500);
  try {
    assert.doesNotThrow(() => removePidFile(file, 515151));
    assert.doesNotThrow(() => removePidFile(file));
    assert.equal(readPidFile(file), 515151);
  } finally {
    chmodSync(stateDir, 0o700);
  }
  removePidFile(file, 515151);
  assert.equal(existsSync(file), false);
});

test('listPidFiles lists the legacy file and every per-port file, and nothing else', (t) => {
  const stateDir = makeStateDir(t);

  // No state dir: nothing to list, and listing does not create it.
  assert.deepEqual(listPidFiles({ stateDir }), []);
  assert.equal(existsSync(stateDir), false);

  writePidFile(616161, { stateDir }, 47141);
  writePidFile(515151, { stateDir }, 8787);
  writePidFile(424242, { stateDir });
  writePidFile(717171, { stateDir }, 8787, true);
  // Not PID files: a temp file of a write in progress, the token and config, look-alike names, a directory.
  for (const name of [
    'bridge-47142.pid.999.tmp', 'bridge.pid.999.tmp', 'token', 'config.json', 'bridge.pid.bak', 'bridge-.pid',
    'bridge-abc.pid', 'bridge-0.pid', 'bridge-70000.pid', 'bridge-123456.pid', 'xbridge-47143.pid', 'bridge-47144.pid.old',
  ]) {
    writeFileSync(join(stateDir, name), '999999\n');
  }
  mkdirSync(join(stateDir, 'bridge-47145.pid'));
  // A PID file with unusable content is listed (it is one), with no PID.
  writeFileSync(join(stateDir, 'bridge-47146.pid'), 'garbage\n');

  assert.deepEqual(listPidFiles({ stateDir }), [
    { file: join(stateDir, 'bridge.pid'), port: null, pid: 424242 },
    { file: join(stateDir, 'bridge-8787.pid'), port: 8787, pid: 515151 },
    { file: join(stateDir, 'bridge-8787-717171.pid'), port: 8787, pid: 717171 },
    { file: join(stateDir, 'bridge-47141.pid'), port: 47141, pid: 616161 },
    { file: join(stateDir, 'bridge-47146.pid'), port: 47146, pid: null },
  ]);
});

test('a reader never sees an empty or half-written PID file while a bridge writes it (C-026)', { timeout: 20_000 }, async (t) => {
  const stateDir = makeStateDir(t);
  const file = writePidFile(424242, { stateDir }, 47140);
  // Another process keeps rewriting the PID file, as a starting bridge does.
  const writer = `
    import { writePidFile } from ${JSON.stringify(new URL('./saved-config.ts', import.meta.url).href)};
    const end = Date.now() + 1500;
    let n = 0;
    while (Date.now() < end) writePidFile(100000 + (n++ % 800000), { stateDir: ${JSON.stringify(stateDir)} }, 47140);
    console.log(n);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', writer], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => { child.kill('SIGKILL'); });
  let out = '';
  let err = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { err += d; });
  const exited = once(child, 'exit');

  const bad = new Map<string, number>();
  let reads = 0;
  let changes = 0;
  let last = '';
  while (child.exitCode === null && child.signalCode === null) {
    // Read in bursts, and let the event loop see the child's exit in between.
    for (let i = 0; i < 2000; i++) {
      let content: string;
      try {
        content = readFileSync(file, 'utf8');
      } catch (e) {
        content = `<${(e as NodeJS.ErrnoException).code}>`;
      }
      reads++;
      if (content !== last) changes++;
      last = content;
      if (!/^\d{6}\n$/.test(content)) bad.set(content, (bad.get(content) ?? 0) + 1);
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  const [code] = await exited;

  assert.equal(code, 0, err);
  assert.ok(Number(out) > 100, `the writer wrote only ${out} times`);
  assert.ok(changes > 50, `the reader saw only ${changes} different contents in ${reads} reads`);
  assert.deepEqual([...bad], [], `${reads} reads, ${out.trim()} writes`);
  assert.equal(readdirSync(stateDir).some((name) => name.endsWith('.tmp')), false);
});

test('a config.json that is not valid JSON is reported in one warning that names the file; the defaults are used', (t) => {
  const stateDir = makeStateDir(t);
  mkdirSync(stateDir, { recursive: true });
  const file = configFilePath({ stateDir });
  writeFileSync(file, '{"version":1,"port":19411,"asideProfile":"work","tailscale":true,}');
  const warnings: string[] = [];
  assert.equal(readSavedConfig({ stateDir }, (m) => warnings.push(m)), null);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0]!.includes(file), warnings[0]);
  assert.match(warnings[0]!, /not valid JSON/);
  assert.doesNotMatch(warnings[0]!, /\n/, 'one line');
  readSavedConfig({ stateDir }, (m) => warnings.push(m));
  assert.equal(warnings.length, 1, 'said once per file, not on every read');

  const good = makeStateDir(t);
  mkdirSync(good, { recursive: true });
  writeFileSync(configFilePath({ stateDir: good }), '{"version":1,"port":19411}');
  assert.deepEqual(readSavedConfig({ stateDir: good }, (m) => warnings.push(m)), { version: 1, port: 19411 });
  assert.equal(readSavedConfig({ stateDir: join(good, 'none') }, (m) => warnings.push(m)), null, 'no file: no warning');
  assert.equal(warnings.length, 1);
});
