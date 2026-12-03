import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import type { ServerMessage } from '@aside-tether/protocol';
import { fakeRepl, viewport, waitFor } from '../browser/fake-repl-testkit.ts';
import { loadConfig } from '../config.ts';
import type { ClientSession } from './client-session.ts';
import { FramePump } from './frame-pump.ts';
import { Hub, driverDownDetail } from './hub.ts';

/** Bounded poll for a condition: generous enough for a loaded machine, returns as soon as it holds. */
const waitMs = 3000;

function setup(t: TestContext, ackTimeoutMs = 2000, env: Record<string, string> = {}) {
  const fake = fakeRepl();
  const messages: ServerMessage[] = [];
  const frames: number[] = [];
  const logs: string[] = [];
  const hub = new Hub(loadConfig({
    TETHER_DRIVER: 'repl', TETHER_ASIDE_BIN: fake.asideBin, TETHER_ASIDE_HOME: fake.dir,
    TETHER_ASIDE_PROFILE: 'p1', TETHER_TOKEN: 'test-token', TETHER_PORT: '18800', ...env,
  }), (message) => logs.push(message));
  const addSession = (received: ServerMessage[]) => {
    const pump = new FramePump({ send: () => frames.push(Date.now()), bufferedAmount: () => 0 }, { ackTimeoutMs });
    const session = { authed: true, viewing: false, pump, send: (message: ServerMessage) => received.push(message), close: () => {} } as unknown as ClientSession;
    hub.add(session);
    return session;
  };
  const session = addSession(messages);
  t.after(async () => {
    await hub.shutdown();
    fake.cleanup();
  });
  const statuses = () => messages.filter((message) => message.t === 'driver.state').map((message) => message.status);
  const setProfiles = (connected: string[]) => {
    const profiles = [...connected, 'off'].map((profileId) => ({ profileId, label: profileId, connected: profileId !== 'off' }));
    writeFileSync(join(fake.dir, 'profiles.json'), JSON.stringify({ profiles }));
  };
  return { fake, hub, session, frames, logs, messages, statuses, addSession, setProfiles };
}

test('publishes down and reconnects when the REPL dies during the first tab list', { timeout: 10_000 }, async (t) => {
  const { fake, hub, statuses } = setup(t);
  fake.command('exit-on-list');
  hub.start();
  await waitFor(t, () => statuses().includes('down'), 'clients should see down during the first list, before retry backoff', waitMs);
  assert.deepEqual(statuses(), ['connecting', 'ready', 'down']);
  await waitFor(t, () => statuses().filter((status) => status === 'ready').length === 2, 'hub should reconnect after initial-list death', waitMs);
});

test('publishes down immediately when a ready driver dies', { timeout: 10_000 }, async (t) => {
  const { fake, hub, session, logs, messages, statuses } = setup(t);
  hub.start();
  await waitFor(t, () => messages.some((message) => message.t === 'tabs.state'), 'initial tab list should complete', waitMs);
  fake.command('exit-on-list');
  await assert.rejects(hub.handlers['tabs.list'](session, {}));
  await waitFor(t, () => logs.some((line) => line.startsWith('driver down:')), 'hub should observe the lost REPL', waitMs);
  assert.equal(statuses().at(-1), 'down');
  await assert.rejects(hub.handlers['tabs.list'](session, {}), /browser driver is down/);
});

test('G-009: driverDownDetail puts a missing Aside CLI in plain words and leaves other errors alone', () => {
  const friendly = 'Aside CLI not found on the laptop — install Aside or check PATH (TETHER_ASIDE_BIN).';
  assert.equal(driverDownDetail(Object.assign(new Error('spawn aside ENOENT'), { code: 'ENOENT', syscall: 'spawn aside', path: 'aside' })), friendly);
  assert.equal(driverDownDetail(Object.assign(new Error('not there'), { code: 'ENOENT' })), friendly);
  assert.equal(driverDownDetail(new Error('spawn x ENOENT')), friendly);
  assert.equal(driverDownDetail(new Error('repl: spawn /opt/my tools/aside ENOENT')), friendly);
  assert.equal(driverDownDetail(new Error('cdp: connect ECONNREFUSED 127.0.0.1:9222; repl: spawn aside ENOENT')), friendly);
  for (const message of ['aside mcp exited (code 1, signal null)', 'repl: MCP initialize timed out after 30000ms', 'cdp: connect ECONNREFUSED 127.0.0.1:9222', 'spawn aside EACCES', '']) {
    assert.equal(driverDownDetail(new Error(message)), message);
  }
  const noPortFile = "ENOENT: no such file or directory, open '/x/DevToolsActivePort'";
  assert.equal(driverDownDetail(Object.assign(new Error(noPortFile), { code: 'ENOENT', syscall: 'open' })), noPortFile);
});

test('G-009: a missing Aside CLI is reported in plain words, the log keeps the raw error', { timeout: 10_000 }, async (t) => {
  const missing = join(tmpdir(), `tether-test-no-aside-${process.pid}`, 'aside');
  const { hub, logs, messages } = setup(t, 2000, { TETHER_ASIDE_BIN: missing });
  hub.start();
  await waitFor(t, () => messages.some((message) => message.t === 'driver.state' && message.status === 'down'), 'clients should see the driver down', waitMs);
  const down = messages.find((message) => message.t === 'driver.state' && message.status === 'down');
  assert.equal(down?.t === 'driver.state' && down.detail, 'Aside CLI not found on the laptop — install Aside or check PATH (TETHER_ASIDE_BIN).');
  assert.ok(logs.some((line) => line.startsWith('driver connect failed:') && line.includes(`spawn ${missing} ENOENT`)), logs.join('\n'));
  assert.ok(hub.snapshot().some((message) => message.t === 'driver.state' && message.detail === 'Aside CLI not found on the laptop — install Aside or check PATH (TETHER_ASIDE_BIN).'));
});

test('resumes pull capture after two missed ACKs without a new view request', { timeout: 10_000 }, async (t) => {
  const ackTimeoutMs = 200;
  const { hub, session, frames, statuses } = setup(t, ackTimeoutMs);
  hub.start();
  await waitFor(t, () => statuses().at(-1) === 'ready', 'driver should be ready', waitMs);
  await hub.handlers['view.start'](session, { tabId: 'a', viewport });
  await waitFor(t, () => frames.length >= 2, 'first two frames should arrive', waitMs);
  assert.equal(frames.length, 2);
  await waitFor(t, () => frames.length >= 3, 'capture should resume at ACK expiry', waitMs);
  assert.ok(frames[2]! - frames[1]! >= ackTimeoutMs);
  await hub.onEvent(session, { t: 'view.stop' });
  const sent = frames.length;
  await setTimeout(ackTimeoutMs + 50);
  assert.equal(frames.length, sent);
});

test('B-088 trying HTML again on a page whose takes still fail tells the phone again (same stream)', { timeout: 20_000 }, async (t) => {
  const { fake, hub, logs, statuses } = setup(t, 2000, { TETHER_DOM: '1' });
  const sent: ServerMessage[] = [];
  const doms: Uint8Array[] = [];
  // Never acked here: a long ack timeout keeps the one snapshot from stalling the DOM pump.
  const domPump = new FramePump({ send: (b) => doms.push(b), bufferedAmount: () => 0 }, { maxInFlight: 4, ackTimeoutMs: 60_000 });
  domPump.setKeyed(true);
  const phone = {
    authed: true, viewing: false, viewport: null, codec: 'jpeg', mode: 'frames', domBlocked: false, domLive: false, rtc: null,
    pump: new FramePump({ send: () => {}, bufferedAmount: () => 0 }, { ackTimeoutMs: 60_000 }),
    domPump,
    send: (message: ServerMessage) => sent.push(message),
    close: () => {},
  } as unknown as ClientSession;
  hub.add(phone);
  hub.start();
  await waitFor(t, () => statuses().at(-1) === 'ready', 'driver should be ready', waitMs);
  const { streamId } = await hub.handlers['view.start'](phone, { tabId: 'a', viewport, mode: 'dom' });
  await waitFor(t, () => doms.length === 1, 'the first snapshot reaches the phone', waitMs);
  const unavailable = () => sent.filter((message) => message.t === 'dom.state' && message.status === 'unavailable');
  const reports = () => logs.filter((line) => line.startsWith('html: takes keep failing')).length;
  fake.command('dom-error');
  await waitFor(t, () => unavailable().length === 1, 'three failed takes: dom.state unavailable', waitMs);
  assert.deepEqual(unavailable()[0], { t: 'dom.state', streamId, status: 'unavailable', reason: 'error' });
  // The phone shows pictures, then "Try HTML again": same stream, the page still fails.
  await hub.handlers['view.mode'](phone, { mode: 'frames' });
  assert.deepEqual(await hub.handlers['view.mode'](phone, { mode: 'dom' }), { streamId, mode: 'dom' });
  await waitFor(t, () => unavailable().length === 2, 'the retry fails three times: dom.state unavailable again', waitMs);
  assert.deepEqual(unavailable()[1], { t: 'dom.state', streamId, status: 'unavailable', reason: 'error' });
  assert.equal(reports(), 2);
  // A blocked phone that asks for HTML straight away (no pictures in between) is told again as well.
  await hub.handlers['view.mode'](phone, { mode: 'dom' });
  await waitFor(t, () => unavailable().length === 3, 'a third try is reported too', waitMs);
  assert.equal(reports(), 3);
  assert.equal(doms.length, 1, 'no snapshot came from the failing page');
});

const profileTestWaitMs = waitMs;

test('browser.profile rejects unavailable profiles while another phone keeps its view', { timeout: 10_000 }, async (t) => {
  const { fake, hub, session, statuses, addSession, setProfiles } = setup(t);
  const observerMessages: ServerMessage[] = [];
  const observer = addSession(observerMessages);
  setProfiles(['p1', 'retired']);
  hub.start();
  await waitFor(t, () => statuses().at(-1) === 'ready', 'driver should be ready', profileTestWaitMs);
  const options = await hub.handlers['agent.options'](session, {});
  assert.ok(options.profiles.some((profile) => profile.id === 'retired' && profile.connected));
  setProfiles(['p1']);
  await hub.handlers['view.start'](observer, { tabId: 'a', viewport });

  for (const profileId of ['retired', 'unknown', 'off']) {
    await assert.rejects(hub.handlers['browser.profile'](session, { profileId }), { code: 'bad_request' });
    assert.equal(fake.count('mcp ' + profileId), 0);
  }
  assert.deepEqual(statuses(), ['connecting', 'ready']);
  assert.ok(observer.viewing);
  assert.ok(!observerMessages.some((message) => message.t === 'view.stopped'));
  assert.equal((await hub.handlers['tabs.list'](observer, {}))[0]?.title, 'p1:a');
});

test('agent.run rejects unavailable new-run profiles before dispatch or browser follow', { timeout: 10_000 }, async (t) => {
  const { fake, hub, session, statuses, setProfiles } = setup(t);
  const run = t.mock.method(hub.agent, 'run', () => 'test-run');
  setProfiles(['p1', 'lab']);
  hub.start();
  await waitFor(t, () => statuses().at(-1) === 'ready', 'driver should be ready', profileTestWaitMs);

  for (const profileId of ['unknown', 'off']) {
    await assert.rejects(hub.handlers['agent.run'](session, { prompt: 'Start', profileId }), { code: 'bad_request' });
    assert.equal(fake.count('mcp ' + profileId), 0);
  }
  assert.equal(run.mock.callCount(), 0);
  assert.deepEqual(statuses(), ['connecting', 'ready']);
  assert.deepEqual(await hub.handlers['agent.run'](session, { prompt: 'Start' }), { runId: 'test-run' });
  assert.deepEqual(await hub.handlers['agent.run'](session, { prompt: 'Continue', sessionId: 'existing', profileId: 'unknown' }), { runId: 'test-run' });
  assert.deepEqual(await hub.handlers['agent.run'](session, { prompt: 'Start', profileId: 'lab' }), { runId: 'test-run' });
  await waitFor(t, () => fake.count('mcp lab') === 1 && statuses().at(-1) === 'ready', 'valid run should follow its profile', profileTestWaitMs);
  assert.equal((await hub.handlers['tabs.list'](session, {}))[0]?.title, 'lab:a');
});

for (const target of ['p1', 'lab']) {
  test(`a pending Work switch is superseded by ${target} without publishing mismatched readiness`, { timeout: 10_000 }, async (t) => {
    const { fake, hub, session, statuses, setProfiles, addSession, messages } = setup(t);
    const observer = addSession([]);
    const readyDrivers: Array<{ reported: string | null; actualStarts: number }> = [];
    t.mock.method(observer, 'send', (message: ServerMessage) => {
      if (message.t === 'driver.state' && message.status === 'ready') {
        readyDrivers.push({ reported: message.profileId, actualStarts: fake.count('mcp ' + message.profileId) });
      }
    });
    setProfiles(['p1', 'slow-work', 'lab']);
    hub.start();
    await waitFor(t, () => statuses().at(-1) === 'ready', 'driver should be ready', profileTestWaitMs);

    const work = hub.handlers['browser.profile'](session, { profileId: 'slow-work' });
    void work.catch(() => {});
    await waitFor(t, () => fake.count('mcp slow-work') === 1, 'Work bootstrap should be in flight', profileTestWaitMs);
    const latest = hub.handlers['browser.profile'](observer, { profileId: target });
    void latest.catch(() => {});
    try {
      await waitFor(t, () => hub.snapshot().some((message) => message.t === 'driver.state' && message.profileId === target), 'latest profile should supersede Work during bootstrap', profileTestWaitMs);
    } finally {
      writeFileSync(join(fake.dir, 'release-bootstrap'), '');
    }
    const [workResult, latestResult] = await Promise.allSettled([work, latest]);

    assert.deepEqual(latestResult, { status: 'fulfilled', value: { profileId: target } });
    assert.deepEqual(readyDrivers, [
      { reported: 'p1', actualStarts: 1 },
      { reported: target, actualStarts: target === 'p1' ? 2 : 1 },
    ]);
    assert.equal(workResult.status, 'rejected');
    assert.match((workResult.reason as Error).message, /superseded/i);
    assert.equal((await hub.handlers['tabs.list'](observer, {}))[0]?.title, `${target}:a`);
    const statesBeforeRepeat = messages.length;
    assert.deepEqual(await hub.handlers['browser.profile'](observer, { profileId: target }), { profileId: target });
    assert.ok(!messages.slice(statesBeforeRepeat).some((message) => message.t === 'driver.state'));
  });
}
