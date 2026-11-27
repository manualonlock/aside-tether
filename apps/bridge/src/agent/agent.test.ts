import { on } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { AsideAgent, extractSessionId } from './aside-agent.ts';
import { buildModelList, parseFrontMatter } from './catalog.ts';
import { OptionError, buildPrompt, validateRunOptions } from './prompt.ts';
import { toSummary } from './session-store.ts';

const cache = {
  '["models","aside-catalog","v2"]': {
    value: { models: [{ id: 'gpt-6-sol', name: 'GPT-6 Sol', availableThinkingLevels: ['low', 'medium', 'high', 'xhigh'] }] },
  },
  '["models","provider-catalog","openai-codex"]': {
    value: {
      visibleModelIds: ['gpt-6-sol', 'gpt-5.6-sol', 'hidden-for-account'],
      models: [
        { id: 'gpt-6-sol', name: 'x', supportsFastMode: true },
        { id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol', supportsFastMode: false, thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' } },
        { id: 'hidden-for-account', name: 'nope' },
      ],
    },
  },
  '["models","provider-catalog","anthropic"]': {
    value: { visibleModelIds: ['claude-opus-5-5'], models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', supportsFastMode: true }] },
  },
};
const connected = {
  providers: {
    'openai-codex': { accountModelCatalog: { modelIds: ['gpt-6-sol', 'gpt-5.6-sol'] } },
    'claude-code': { accountModelCatalog: {} },
  },
};

test('model list: connected providers only, account allowlist, v2 names and levels', () => {
  const models = buildModelList(connected, cache);
  assert.deepEqual(
    models.map((m) => m.ref),
    ['openai-codex/gpt-6-sol', 'openai-codex/gpt-5.6-sol', 'claude-code/claude-opus-5-5'],
  );
  assert.equal(models[0]!.name, 'GPT-6 Sol');
  assert.deepEqual(models[0]!.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(models[0]!.fastMode, true);
  assert.deepEqual(models[1]!.thinkingLevels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(models[2]!.name, 'Claude Opus 5.5');
});

test('model list: missing catalogs degrade to empty', () => {
  assert.deepEqual(buildModelList({}, {}), []);
  assert.deepEqual(buildModelList({ providers: { unknown: {} } }, cache), []);
});

test('front matter: quoted and bare values', () => {
  assert.deepEqual(parseFrontMatter('---\nname: "nshift-relogin"\ndescription: "Check \\"all\\" tabs"\n---\n# x'), { name: 'nshift-relogin', description: 'Check "all" tabs' });
  assert.deepEqual(parseFrontMatter('---\nname: slack\ndescription: Read this.\nicon: x\n---'), { name: 'slack', description: 'Read this.' });
  assert.deepEqual(parseFrontMatter('# no front matter'), {});
});

test('prompt: unchanged without context, delimited preamble with skills and tabs', () => {
  assert.equal(buildPrompt('hi', {}), 'hi');
  const p = buildPrompt('compare them', { skills: ['slack'], tabs: [{ id: 'T1', title: 'Jira\nboard', url: 'https://x' }] });
  assert.match(p, /^\[Context from Aside Tether\]\nUse these Aside skills for this task: slack\./);
  assert.match(p, /\[1\] Jira board \| https:\/\/x \| targetId T1/);
  assert.ok(p.endsWith('[/Context]\n\ncompare them'));
});

test('run options: rejects values that are not plain identifiers', () => {
  validateRunOptions({ model: 'openai-codex/gpt-5.6-sol', effort: 'high', speed: 'fast', profileId: 'c4cb80f3-2b92', skills: ['nshift-relogin'] });
  for (const bad of [{ model: '--help' }, { model: 'a/b c' }, { effort: 'turbo' }, { speed: 'slow' }, { profileId: '../x' }, { profileId: 5 }, { profileId: null }, { profileId: ['p1'] }, { skills: ['$(x)'] }]) {
    assert.throws(() => validateRunOptions(bad as never), OptionError, JSON.stringify(bad));
  }
});

test('run options reject leading dashes in identifiers', () => {
  for (const bad of [{ profileId: '--help' }, { model: '-provider/model' }, { model: 'provider/-model' }, { effort: '-high' }, { skills: ['-skill'] }]) {
    assert.throws(() => validateRunOptions(bad), OptionError);
  }
});

test('session row -> summary', () => {
  const s = toSummary({
    id: 'abc',
    title: 'T',
    status: 'idle',
    model: '{"provider":"openai-codex","modelId":"gpt-6-sol","thinkingLevel":"high","fastMode":true}',
    browser_binding: '{"profileId":"P1","windowId":1,"anchorTargetId":"TAB"}',
    active_tab_target_id: null,
    source: 'cli',
    created_at: 1_764_000_000,
    updated_at: 1_764_000_060,
  });
  assert.equal(s.profileId, 'P1');
  assert.equal(s.anchorTargetId, 'TAB');
  assert.equal(s.model?.modelId, 'gpt-6-sol');
  assert.equal(s.updatedAt, new Date(1_764_000_060_000).toISOString());
  assert.equal(toSummary({ ...({} as any), id: 'x', title: '', status: 'idle', model: '{}', browser_binding: null, created_at: 0, updated_at: 0 }).model, undefined);
});

test('driver errors become readable messages', async () => {
  const { toRequestError } = await import('../server/client-session.ts');
  assert.match(toRequestError(new Error('MCP tools/call timed out after 30000ms')).message, /didn't respond within 30 s/);
  assert.equal(toRequestError(new Error('Error: Error: No active browser tab is available to attach.\n at <eval>')).code, 'driver_unavailable');
  assert.equal(toRequestError(new Error('Error: Error: boom\n at <eval> (repl.js:3:1)')).message, 'boom');
});


test('session ID extraction requires a separator on the announcement', () => {
  const id = 'abcDef0123456789';
  const lines = ['Session connecting to browser', 'Session restarting browser binding.', 'created new session: ' + id];
  assert.deepEqual(lines.map(extractSessionId), [null, null, id]);
  assert.equal(extractSessionId('session id=abc-def_012345'), 'abc-def_012345');
});

test('session ID extraction ignores status lines before the announcement', () => {
  const id = 'vkmh1Dsk3CB6BCGp';
  const lines = ['Session: stopped', 'Session: running', 'Session: connecting...', 'Session id: pending', 'Resuming session: restarting browser', 'created new session: ' + id];
  assert.deepEqual(lines.map(extractSessionId), [null, null, null, null, null, id]);
  assert.equal(lines.map(extractSessionId).find(Boolean), id);
});

function testAgent(t: TestContext, script: string): AsideAgent {
  const asideHome = mkdtempSync(join(tmpdir(), 'tether-test-agent-'));
  const asideBin = join(asideHome, 'fake-aside');
  writeFileSync(asideBin, '#!/usr/bin/env node\n' + script, { mode: 0o700 });
  const agent = new AsideAgent({ asideBin, asideHome, profile: null });
  t.after(() => {
    agent.shutdown();
    rmSync(asideHome, { recursive: true, force: true });
  });
  return agent;
}

test('agent replay retains the live run start through 600 log events', { timeout: 5000 }, async (t) => {
  const agent = testAgent(t, `
    for (let i = 1; i <= 600; i++) console.error('progress ' + i);
    setTimeout(() => {}, 5000);
  `);
  const done = new Promise<void>((resolve) => {
    agent.on('event', (event) => { if (event.kind === 'done') resolve(); });
  });
  const runId = agent.run({ sessionId: 'testSession01', prompt: 'Keep this prompt', meta: { effort: 'low' } });
  try {
    let logCount = 0;
    for await (const [event] of on(agent, 'event')) {
      if (event.kind === 'done') assert.fail('Run finished before all progress arrived');
      if (event.kind === 'log' && ++logCount === 600) break;
    }
    const events = agent.replay();
    assert.equal(events[0]?.kind, 'started');
    assert.equal(events[0]?.runId, runId);
    assert.equal(events[0]?.text, 'Keep this prompt');
    assert.deepEqual(events[0]?.meta, { effort: 'low' });
    assert.equal(events.at(-1)?.text, 'progress 600');
    assert.equal(events.length, 500);
  } finally {
    agent.shutdown();
    await done;
  }
});

test('agent CLI rejects exit-zero output only when it is a single Error line', async (t) => {
  const agent = testAgent(t, `
    const output = process.argv.at(-1);
    if (output === 'nonzero') {
      console.error('failed command');
      process.exitCode = 1;
    } else {
      console.log(output);
    }
  `);
  const sessionId = 'testSession01';
  assert.equal(await agent.steer(sessionId, 'Delivered\nError: quoted'), 'Delivered\nError: quoted\n');
  assert.equal(await agent.steer(sessionId, 'Error: quoted\nDelivered'), 'Error: quoted\nDelivered\n');
  await assert.rejects(agent.steer(sessionId, 'Error: session not found'), /session not found/);
  await assert.rejects(agent.steer(sessionId, 'nonzero'), /failed command/);
});

test('session list CLI fallback never answers a profile filter with every profile', async (t) => {
  // No state.db in the test home: the agent lists through `aside session list --json`, which has no profiles.
  const agent = testAgent(t, `
    const at = '2026-11-26T10:00:00.000Z';
    console.log(JSON.stringify({ sessions: ['s1', 's2', 's3'].map((id) => ({ id, title: id, status: 'idle', createdAt: at, updatedAt: at })) }));
  `);
  assert.deepEqual((await agent.sessions({})).items.map((s) => s.id), ['s1', 's2', 's3']);
  await assert.rejects(agent.sessions({ profileId: 'work' }), /profile filter/i);
});
