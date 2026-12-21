import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import type { BugReportFiled, BugReportPreview } from '@aside-tether/protocol';
import { BugReports, LogRing } from '../bug-report.ts';
import type { ExecFn } from '../pairing.ts';
import { createBridgeServer, type BridgeServerOptions } from './http.ts';
import type { Hub } from './hub.ts';

const TOKEN = 'unit-test-token';
const created = JSON.stringify({ data: { createIssue: { issue: { url: 'https://github.com/manualonlock/aside-tether/issues/7', number: 7 } } } });

async function bridge(t: TestContext, opts: { gh?: boolean; create?: string | Error; server?: BridgeServerOptions; allowlist?: string[] } = {}) {
  const creates: string[][] = [];
  const comments: string[][] = [];
  const exec: ExecFn = async (_file, args) => {
    if (args.includes('user')) {
      if (opts.gh === false) throw new Error('gh: not signed in');
      return { stdout: 'octocat\n', stderr: '' };
    }
    if (args.includes('graphql')) {
      creates.push(args);
      const answer = opts.create ?? created;
      if (answer instanceof Error) throw answer;
      return { stdout: answer, stderr: '' };
    }
    if (args[0] === '--version') return { stdout: 'gh version 2.108.0 (2026-12-16)\n', stderr: '' };
    if (args.includes('.permissions.push')) return { stdout: 'true\n', stderr: '' };
    if (args[0] === 'issue') {
      comments.push(args);
      return { stdout: '', stderr: '' };
    }
    return { stdout: 'R_abc\n', stderr: '' };
  };
  const logRing = new LogRing();
  logRing.push(`[07:05:02] open locally: http://127.0.0.1:8787/#token=${TOKEN}`);
  logRing.push('[07:05:07] driver down: aside mcp closed');
  const logged: string[] = [];
  const server = createBridgeServer(
    { cfg: { clientDist: '/nonexistent', token: TOKEN, allowedTailscaleUsers: opts.allowlist ?? [] } } as unknown as Hub,
    (m) => logged.push(m),
    opts.server ?? { bugReports: new BugReports({ version: '0.6.0', secrets: [TOKEN], exec, ring: logRing, homeDir: '/Users/jane' }), logRing, setup: 'driver=repl, frames=repl' },
  );
  t.after(() => void server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = (path: string, init: RequestInit & { token?: string | null } = {}) => {
    const { token = TOKEN, headers, ...rest } = init;
    return fetch(`${origin}${path}`, { ...rest, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(headers as Record<string, string>) } });
  };
  const post = (path: string, body?: unknown, init: RequestInit & { token?: string | null } = {}) =>
    call(path, { method: 'POST', ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }), ...init });
  return { call, post, creates, comments, logged };
}

test('POST /bug-report answers the redacted report and files nothing; submit files exactly that report', async (t) => {
  const b = await bridge(t);
  const r = await b.post('/bug-report', {
    description: 'Taps do nothing on https://intranet.corp.example/x',
    client: { userAgent: 'Mozilla/5.0 (iPhone)', connection: 'open', extra: 'not a known fact', screen: 7 },
  });
  assert.equal(r.status, 200);
  const preview = (await r.json()) as BugReportPreview;
  assert.equal(preview.via, 'gh');
  assert.equal(preview.login, 'octocat');
  assert.equal(preview.title, 'Taps do nothing on https://<host>');
  assert.match(preview.body, /- Phone browser: Mozilla\/5\.0 \(iPhone\)\n- Connection: open\n- Filed from: the phone app/);
  assert.match(preview.body, /# bridge \(this run\), times in UTC, report built \S+Z\n\[07:05:02\] open locally: http:\/\/127\.0\.0\.1:8787\/\n\[07:05:07\] driver down: aside mcp closed/);
  assert.ok(!preview.body.includes('not a known fact') && !preview.body.includes(TOKEN) && !preview.url.includes(TOKEN));
  assert.deepEqual(b.creates, []);

  const filed = await b.post(`/bug-report/${preview.id}/submit`);
  assert.equal(filed.status, 200);
  assert.deepEqual((await filed.json()) as BugReportFiled, { url: 'https://github.com/manualonlock/aside-tether/issues/7', number: 7 });
  assert.equal(b.creates.length, 1);
  assert.deepEqual(b.logged, ['bug report filed: https://github.com/manualonlock/aside-tether/issues/7']);
  // Asked again (a retry after a lost answer): the same issue, not a second one.
  assert.deepEqual(await (await b.post(`/bug-report/${preview.id}/submit`)).json(), { url: 'https://github.com/manualonlock/aside-tether/issues/7', number: 7 });
  assert.equal(b.creates.length, 1);
});

test('POST /bug-report without gh answers a link to the filled-in form, and includeLogs: false leaves the log out', async (t) => {
  const b = await bridge(t, { gh: false });
  const preview = (await (await b.post('/bug-report', { description: 'Taps do nothing', includeLogs: false })).json()) as BugReportPreview;
  assert.equal(preview.via, 'link');
  assert.equal(new URL(preview.url).searchParams.get('what-happened'), 'Taps do nothing');
  assert.match(preview.body, /### Logs\n\n_No response_$/);
});

test('/bug-report needs the pairing token, a POST, a description and a body of reasonable size', async (t) => {
  const b = await bridge(t);
  assert.equal((await b.post('/bug-report', { description: 'x' }, { token: null })).status, 401);
  assert.equal((await b.post('/bug-report', { description: 'x' }, { token: 'wrong' })).status, 401);
  assert.equal((await b.call('/bug-report/logs', { token: 'wrong' })).status, 401);
  assert.equal((await b.post('/bug-report/abc/submit', undefined, { token: null })).status, 401);
  // A page of another site cannot post through the phone's browser.
  assert.equal((await b.post('/bug-report', { description: 'x' }, { headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' } })).status, 401);
  assert.equal((await b.call('/bug-report')).status, 405);
  assert.equal((await b.post('/bug-report', { description: '   ' })).status, 400);
  assert.equal((await b.post('/bug-report', 'not json')).status, 400);
  assert.equal((await b.post('/bug-report', '[1]')).status, 400);
  assert.equal((await b.post('/bug-report/a/b/c')).status, 404);
  assert.equal((await b.post('/bug-report', { description: 'x'.repeat(40_000) })).status, 413);
  assert.deepEqual(b.creates, []);
});

test('submit answers 410 for an unknown report and 502 with maybeCreated when gh did not confirm', async (t) => {
  const b = await bridge(t, { create: new Error('Command timed out') });
  const gone = await b.post('/bug-report/nope/submit');
  assert.equal(gone.status, 410);
  assert.equal(((await gone.json()) as { maybeCreated: boolean }).maybeCreated, false);
  const preview = (await (await b.post('/bug-report', { description: 'Taps do nothing' })).json()) as BugReportPreview;
  const failed = await b.post(`/bug-report/${preview.id}/submit`);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), { error: 'Command timed out', maybeCreated: true });
});

test('GET /bug-report/logs answers the bridge log lines to the token holder; no report service: 404', async (t) => {
  const b = await bridge(t);
  const r = await b.call('/bug-report/logs');
  assert.equal(r.status, 200);
  const logs = (await r.json()) as { lines: string[]; setup?: string };
  assert.equal(logs.lines.length, 2);
  assert.equal(logs.setup, 'driver=repl, frames=repl');

  const bare = await bridge(t, { server: {} });
  assert.deepEqual(await (await bare.call('/bug-report/logs')).json(), { lines: [] });
  assert.equal((await bare.post('/bug-report', { description: 'x' })).status, 404);
});

test('pictures are posted one by one for a prepared report and go to the issue as a comment when it is filed', async (t) => {
  const b = await bridge(t);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
  const prepared = (await (await b.post('/bug-report', { description: 'Taps do nothing', attachments: 2 })).json()) as BugReportPreview;
  assert.equal(prepared.attachable, true);
  const send = (path: string, body: Buffer, init: { token?: string | null } = {}) => b.call(path, { method: 'POST', body, headers: { 'Content-Type': 'image/png' }, ...init });
  const at = `/bug-report/${prepared.id}/attachments`;
  assert.equal((await send(`${at}/0`, png, { token: null })).status, 401);
  assert.equal((await send(`${at}/0`, png)).status, 200);
  assert.equal((await send(`${at}/1`, png)).status, 200);
  // Not a picture, a place past the last one, a report that does not exist, a picture over GitHub's limit.
  const notPicture = await send(`${at}/1`, Buffer.from('<html>'));
  assert.equal(notPicture.status, 400);
  assert.match(((await notPicture.json()) as { error: string }).error, /Only PNG, JPEG, GIF and WebP/);
  assert.equal((await send(`${at}/7`, png)).status, 400);
  assert.equal((await send('/bug-report/nope/attachments/0', png)).status, 410);
  assert.equal((await send(`${at}/2`, Buffer.concat([png, Buffer.alloc(10 * 1024 * 1024)]))).status, 413);
  assert.equal(b.comments.length, 0);

  const filed = (await (await b.post(`/bug-report/${prepared.id}/submit`)).json()) as BugReportFiled;
  assert.deepEqual(filed, { url: 'https://github.com/manualonlock/aside-tether/issues/7', number: 7, attached: 2 });
  assert.equal(b.comments.length, 1);
  assert.deepEqual(b.comments[0]!.slice(0, 5), ['issue', 'comment', '7', '--repo', 'github.com/manualonlock/aside-tether']);
  assert.equal(b.comments[0]!.filter((a) => a === '--attach').length, 2);
  assert.ok(b.logged.some((l) => /bug report filed: .*issues\/7 with 2 picture\(s\)/.test(l)));
  // Sent once more by a phone that lost the answer: taken, and the same issue is answered, with no second comment.
  assert.equal((await send(`${at}/0`, png)).status, 200);
  assert.deepEqual(await (await b.post(`/bug-report/${prepared.id}/submit`)).json(), filed);
  assert.equal(b.comments.length, 1);
  assert.equal(b.creates.length, 1);
});
