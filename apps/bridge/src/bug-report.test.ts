import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  AttachmentError,
  attachToIssue,
  BugReports,
  buildReport,
  checkAttachment,
  createIssue,
  ghAttachSupport,
  ghLogin,
  imageKind,
  IssueError,
  ISSUE_TEMPLATE_FILE,
  ISSUE_TEMPLATE_NAME,
  issueLink,
  LogRing,
  MAX_ISSUE_URL_CHARS,
  readLogFiles,
  redact,
  ringSource,
  tailFile,
  titleFrom,
  usefulLogLines,
  type BugReport,
} from './bug-report.ts';
import type { ExecFn } from './pairing.ts';

const TOKEN = 'p4irT0ken-abcdefghijklmnop';
const env = { version: '0.6.0', os: 'macOS 27.2 (arm64)', node: '26.0.0' };

function tmp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tether-bug-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('redact removes the pairing token, hosts, e-mail addresses, tailnet names and the home directory', () => {
  const out = redact(
    [
      `pair the phone once: https://mac.tail1234.ts.net:8443/#token=${TOKEN}`,
      `open locally: http://127.0.0.1:8787/#token=${TOKEN} (pass --ts for Tailscale)`,
      'ws rejected: tailscale user jane.doe@example.com not allowed',
      'html: resource 1i0 of https://intranet.corp.example/reports/q3?id=7 not served',
      'rtc: available, UDP on 100.101.102.103',
      'serving mac.tail1234.ts.net',
      'could not write /Users/jane/.aside-tether/bridge-8787.pid',
      'copied to /Users/other/Downloads/file.txt',
      'Authorization: Bearer abcdef123456',
      'switching browser profile -> c4cb80f3-2b92-4e44-b668-739c3fbf432f',
    ].join('\n'),
    { homeDir: '/Users/jane', secrets: [TOKEN] },
  );
  assert.equal(
    out,
    [
      'pair the phone once: https://<host>',
      'open locally: http://127.0.0.1:8787/ (pass --ts for Tailscale)',
      'ws rejected: tailscale user <email> not allowed',
      'html: resource 1i0 of https://<host> not served',
      'rtc: available, UDP on <tailnet-ip>',
      'serving <tailnet-host>',
      'could not write ~/.aside-tether/bridge-8787.pid',
      'copied to /Users/<user>/Downloads/file.txt',
      'Authorization: Bearer <redacted>',
      'switching browser profile -> c4cb80f3…',
    ].join('\n'),
  );
  assert.ok(!out.includes(TOKEN));
});

test('redact removes the token wherever it stands, and leaves ordinary text alone', () => {
  assert.equal(redact(`token ${TOKEN} was refused`, { secrets: [TOKEN] }), 'token <token> was refused');
  for (const line of [
    'stream 37: tab CB70A6D0 at 411x702',
    'could not read routines.json.bad or config.json, see bridge.err.log',
    'rtc: off, werift@0.19.1 could not be loaded; Chrome/131.0.0.0 on 100.1.2.3',
    'cdp frames: Target.closeTarget failed at Hub.start (client-session.ts:165)',
    'driver: repl via `aside mcp`, h264: available (ffmpeg with libx264), e.g. 1.2 fps',
  ]) {
    assert.equal(redact(line), line);
  }
});

test('redact removes host names written without a scheme, LAN addresses and what a routine line says about the user', () => {
  assert.equal(
    redact(
      [
        'html: resource 1i0 not served (502): refused: payroll.corp.example resolves to a private address',
        'driver connect failed: getaddrinfo ENOTFOUND intranet.corp.example (retry in 2s)',
        'ws rejected: origin null != host my-mac.local:8787',
        'refused: 192.168.1.5 is a private address, like 10.0.0.7 and 172.16.3.4, unlike 172.32.0.1',
        'routine "Check "Q3" payroll": could not stop the run: no such process',
        'routine "Morning inbox": Paused after 3 failed runs: Your inbox has 4 mails from Jane about the offer',
      ].join('\n'),
    ),
    [
      'html: resource 1i0 not served (502): refused: <host> resolves to a private address',
      'driver connect failed: getaddrinfo ENOTFOUND <host> (retry in 2s)',
      'ws rejected: origin null != host <host>:8787',
      'refused: <lan-ip> is a private address, like <lan-ip> and <lan-ip>, unlike 172.32.0.1',
      'routine "<name>": could not stop the run: no such process',
      'routine "<name>": Paused after 3 failed runs: <reason left out>',
    ].join('\n'),
  );
});

test('usefulLogLines keeps the latest stream sample before each event, counts repeats and keeps the newest lines', () => {
  const lines = [
    '[18:30:06] html phone 1: 1.2 batches/s · 2 kbit/s · 0 dropped',
    '[18:30:06] video phone 2: h264 · 15.0 fps sent · 714 kbit/s · 0 dropped',
    '[18:30:11] html phone 1: 0.2 batches/s · 0 kbit/s · 3 dropped',
    '[18:30:11] video phone 2: h264 · 0.0 fps sent · 0 kbit/s · 40 dropped',
    '[18:30:18] html: tap failed: no element',
    '',
    '[18:30:19] html: tap failed: no element',
    '[18:30:20] html: tap failed: no element',
    '[18:30:21] html phone 1: 1.0 batches/s · 1 kbit/s · 0 dropped',
    '[18:30:26] phone disconnected',
  ];
  assert.deepEqual(usefulLogLines(lines), [
    // The samples right before the failure: here is the "0 fps, 40 dropped".
    '[18:30:11] html phone 1: 0.2 batches/s · 0 kbit/s · 3 dropped',
    '[18:30:11] video phone 2: h264 · 0.0 fps sent · 0 kbit/s · 40 dropped',
    '[18:30:18] html: tap failed: no element (×3)',
    '[18:30:21] html phone 1: 1.0 batches/s · 1 kbit/s · 0 dropped',
    '[18:30:26] phone disconnected',
  ]);
  assert.deepEqual(usefulLogLines(lines, 2), ['[18:30:21] html phone 1: 1.0 batches/s · 1 kbit/s · 0 dropped', '[18:30:26] phone disconnected']);
});

test('tailFile reads only the end of a file and drops the line the window cut', (t) => {
  const dir = tmp(t);
  const file = join(dir, 'bridge.log');
  writeFileSync(file, Array.from({ length: 100 }, (_, i) => `line ${String(i).padStart(3, '0')}`).join('\n') + '\n');
  // 9 bytes a line: 30 bytes end inside "line 096".
  assert.deepEqual(tailFile(file, 30), ['line 097', 'line 098', 'line 099', '']);
  assert.equal(tailFile(file).length, 101);
  assert.deepEqual(tailFile(join(dir, 'missing.log')), []);
});

test("readLogFiles reads the bridge's own lines of the stdout files, then the stderr file, each with the time it was last written", (t) => {
  const dir = tmp(t);
  assert.deepEqual(readLogFiles(dir), []);
  mkdirSync(join(dir, 'logs'));
  const files: [string, string][] = [
    ['logs/bridge.err.log', 'TypeError: boom\n    at Hub.start (hub.ts:1)\n'],
    ['logs/bridge.log', ''],
    // A script that keeps the bridge alive writes here too: its lines are not the bridge's.
    ['bridge.log', 'jane  501  /usr/bin/ssh corp-host\n[aside-tether 07:05:02] phone connected (1 socket)\n'],
  ];
  for (const [name, text] of files) {
    writeFileSync(join(dir, name), text);
    utimesSync(join(dir, name), new Date('2026-12-21T08:05:59Z'), new Date('2026-12-21T08:05:59Z'));
  }
  const errors = { source: 'logs/bridge.err.log, last written 2026-12-21T08:05:59Z', lines: ['TypeError: boom', '    at Hub.start (hub.ts:1)'] };
  assert.deepEqual(readLogFiles(dir), [
    { source: 'bridge.log, last written 2026-12-21T08:05:59Z, times in UTC without dates', lines: ['[aside-tether 07:05:02] phone connected (1 socket)'] },
    errors,
  ]);
  assert.deepEqual(readLogFiles(dir, 'errors'), [errors]);
});

test('LogRing keeps the newest lines, and stream samples cannot push the events out', () => {
  const ring = new LogRing(3);
  for (const l of ['a', 'b', 'c', 'd']) ring.push(l);
  assert.deepEqual(ring.recent(), ['b', 'c', 'd']);

  const streaming = new LogRing(4);
  streaming.push('[t] driver down: aside mcp closed');
  // Half an hour of streaming to two viewers.
  for (let i = 0; i < 400; i++) {
    streaming.push(`[t] html phone 1: ${i} batches/s · 2 kbit/s · 0 dropped`);
    streaming.push(`[t] video phone 2: h264 · ${i} fps sent · 714 kbit/s · 0 dropped`);
  }
  assert.deepEqual(streaming.recent(), [
    '[t] driver down: aside mcp closed',
    '[t] html phone 1: 399 batches/s · 2 kbit/s · 0 dropped',
    '[t] video phone 2: h264 · 399 fps sent · 714 kbit/s · 0 dropped',
  ]);
  assert.equal(ringSource('bridge (this run)', Date.parse('2026-12-21T10:54:21.500Z')), 'bridge (this run), times in UTC, report built 2026-12-21T10:54:21Z');
});

test('titleFrom takes the first sentence or line and never returns an empty title', () => {
  assert.equal(titleFrom('The picture freezes after a tab switch. It comes back after a reload.'), 'The picture freezes after a tab switch');
  assert.equal(titleFrom('\n  taps do nothing\nsecond line'), 'taps do nothing');
  assert.equal(titleFrom('v0.6.0 crashes on start'), 'v0.6.0 crashes on start');
  assert.equal(titleFrom('x'.repeat(300)).length, 101);
  assert.equal(titleFrom('   '), 'Bug report');
});

test('buildReport lays the report out as the issue form does, redacted', () => {
  const report = buildReport({
    description: `Pairing with https://mac.tail1234.ts.net/#token=${TOKEN} fails.`,
    environment: { ...env, setup: 'driver=repl, frames=repl', runsAs: 'foreground', tailscale: 'running' },
    client: { userAgent: 'Mozilla/5.0 (iPhone)', screen: '411x702 @2.6x', connection: 'open', view: '   ' },
    logs: [{ source: 'bridge (this run)', lines: [`[07:05:02] open locally: http://127.0.0.1:8787/#token=${TOKEN}`, '[07:05:07] driver down: aside mcp closed'] }],
    filedFrom: 'the phone app',
    redact: { homeDir: '/Users/jane', secrets: [TOKEN] },
  });
  assert.equal(report.title, 'Pairing with https://<host> fails');
  assert.equal(
    report.body,
    [
      '### What happened',
      '',
      'Pairing with https://<host> fails.',
      '',
      '### Steps to reproduce',
      '',
      '_No response_',
      '',
      '### Version',
      '',
      '0.6.0',
      '',
      '### Environment',
      '',
      '- OS: macOS 27.2 (arm64)',
      '- Node.js: 26.0.0',
      '- Bridge: driver=repl, frames=repl',
      '- Runs as: foreground',
      '- Tailscale: running',
      '- Phone browser: Mozilla/5.0 (iPhone)',
      '- Phone screen: 411x702 @2.6x',
      '- Connection: open',
      '- Filed from: the phone app',
      '',
      '### Logs',
      '',
      '```shell',
      '# bridge (this run)',
      '[07:05:02] open locally: http://127.0.0.1:8787/',
      '[07:05:07] driver down: aside mcp closed',
      '```',
    ].join('\n'),
  );
  assert.ok(!JSON.stringify(report).includes(TOKEN));
});

test('buildReport redacts a long line before it cuts it, so no half of a secret is left at the cut', () => {
  const line = `[07:05:02] ${'x'.repeat(280)} token ${TOKEN}`;
  const report = buildReport({ description: `${'y '.repeat(1995)}${TOKEN}`, environment: env, logs: [{ source: 's', lines: [line] }], filedFrom: 't', redact: { secrets: [TOKEN] } });
  assert.ok(!JSON.stringify(report).includes(TOKEN.slice(0, 5)));
  assert.match(report.fields.logs, /x token <t[a-z]*…$/);
  assert.match(report.fields['what-happened'], /y <token>$/);
});

test('buildReport fences the log so that a log line cannot close the fence', () => {
  const report = buildReport({ description: 'x', environment: env, logs: [{ source: 's', lines: ['```', 'after'] }], filedFrom: 't' });
  assert.match(report.body, /````shell\n# s\n```\nafter\n````$/);
});

test('issueLink fills the form by field id, and gives up the oldest log lines first when it gets long', () => {
  const short = buildReport({ description: 'Taps do nothing', steps: '1. open a tab', environment: env, logs: [{ source: 's', lines: ['one line'] }], filedFrom: 't' });
  const link = issueLink(short);
  const url = new URL(link.url);
  assert.equal(url.origin + url.pathname, 'https://github.com/manualonlock/aside-tether/issues/new');
  assert.equal(url.searchParams.get('template'), ISSUE_TEMPLATE_FILE);
  assert.equal(url.searchParams.get('title'), 'Taps do nothing');
  assert.equal(url.searchParams.get('what-happened'), 'Taps do nothing');
  assert.equal(url.searchParams.get('steps'), '1. open a tab');
  assert.equal(url.searchParams.get('version'), '0.6.0');
  assert.match(url.searchParams.get('environment')!, /^- OS: macOS/);
  assert.equal(url.searchParams.get('logs'), '# s\none line');
  assert.equal(link.shortened, false);

  const lines = Array.from({ length: 400 }, (_, i) => `[07:05:${String(i % 60).padStart(2, '0')}] line number ${i} of the bridge log`);
  const long = issueLink(buildReport({ description: 'Taps do nothing', environment: env, logs: [{ source: 's', lines }], filedFrom: 't' }));
  assert.ok(long.url.length <= MAX_ISSUE_URL_CHARS, `${long.url.length}`);
  assert.equal(long.shortened, true);
  const kept = new URL(long.url).searchParams.get('logs')!;
  assert.match(kept, /^\[older lines left out\]\n/);
  assert.ok(kept.endsWith('line number 399 of the bridge log'));
  assert.ok(!kept.includes('line number 0 of'));

  // No log at all still makes a link.
  const none = issueLink(buildReport({ description: 'Taps do nothing', environment: env, filedFrom: 't' }));
  assert.equal(new URL(none.url).searchParams.has('logs'), false);
  assert.equal(none.shortened, false);
});

test('issueLink stays under the limit for a long description in a script that takes many bytes a character', () => {
  // Encoded, a Cyrillic letter is six characters of a link: 1500 of them alone are over GitHub's limit.
  const description = `Картинка зависает. ${'ж'.repeat(1500)}`;
  const report = buildReport({ description, steps: 'ш'.repeat(900), environment: env, logs: [{ source: 's', lines: ['one line'] }], filedFrom: 't' });
  const link = issueLink(report);
  assert.ok(link.url.length <= MAX_ISSUE_URL_CHARS, `${link.url.length}`);
  assert.equal(link.shortened, true);
  const params = new URL(link.url).searchParams;
  // The log and the steps give way before the description does, and the cut is marked.
  assert.equal(params.has('logs'), false);
  assert.match(params.get('what-happened')!, /^Картинка зависает\. ж+…\n\[cut to fit in the link\]$/);
  assert.equal(params.get('title'), 'Картинка зависает');
  // The report itself is whole: only the link holds less.
  assert.equal(report.fields['what-happened'], description);
});

test('the issue form has the name and the field ids the bridge fills in', () => {
  const form = readFileSync(new URL('../../../.github/ISSUE_TEMPLATE/' + ISSUE_TEMPLATE_FILE, import.meta.url), 'utf8');
  assert.match(form, new RegExp(`^name: ${ISSUE_TEMPLATE_NAME}$`, 'm'));
  const report: BugReport = buildReport({ description: 'x', environment: env, filedFrom: 't' });
  const ids = Array.from(form.matchAll(/^ {4}id: (\S+)$/gm), (m) => m[1]);
  assert.deepEqual(ids, Object.keys(report.fields));
  // The body carries the form's labels, in the form's order.
  const labels = Array.from(form.matchAll(/^ {6}label: (.+)$/gm), (m) => m[1]);
  assert.deepEqual(Array.from(report.body.matchAll(/^### (.+)$/gm), (m) => m[1]), labels);
});

interface Call {
  file: string;
  args: string[];
}

type Answer = string | (Error & { stdout?: string; stderr?: string });

/** A fake `gh`: answers by the API path that was asked. `create` may be a list: one answer per attempt. */
function fakeGh(answers: { login?: Answer; repo?: Answer; create?: Answer | Answer[] }, calls: Call[] = [], seen: { title?: string; body?: string } = {}): ExecFn {
  let attempts = 0;
  return async (file, args) => {
    calls.push({ file, args });
    let answer = args.includes('user') ? answers.login : args.includes('graphql') ? answers.create : answers.repo;
    if (args.includes('graphql')) {
      const file = (name: string): string => readFileSync(args.find((a) => a.startsWith(`${name}=@`))!.slice(name.length + 2), 'utf8');
      seen.title = file('title');
      seen.body = file('body');
      if (Array.isArray(answer)) answer = answer[Math.min(attempts++, answer.length - 1)];
    }
    if (answer === undefined || Array.isArray(answer)) throw new Error('gh: command not found');
    if (answer instanceof Error) throw answer;
    return { stdout: answer, stderr: '' };
  };
}

const refusedBy = (message: string): Error & { stdout: string } => Object.assign(new Error('gh: exit 1'), { stdout: JSON.stringify({ data: { createIssue: null }, errors: [{ message }] }) });
const creations = (calls: Call[]): Call[] => calls.filter((c) => c.args.includes('graphql'));

const created = JSON.stringify({ data: { createIssue: { issue: { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 } } } });
const report = buildReport({ description: 'Taps do nothing', environment: env, filedFrom: 't' });

test('ghLogin answers the github.com login, and null without gh or a sign-in', async () => {
  const calls: Call[] = [];
  assert.equal(await ghLogin(fakeGh({ login: 'octocat\n' }, calls)), 'octocat');
  // github.com by name: the default host of a `gh` may be a company's GitHub Enterprise.
  assert.deepEqual(calls[0], { file: 'gh', args: ['api', '--hostname', 'github.com', 'user', '--jq', '.login'] });
  assert.equal(await ghLogin(fakeGh({})), null);
  assert.equal(await ghLogin(fakeGh({ login: new Error('HTTP 401: Bad credentials') })), null);
  assert.equal(await ghLogin(fakeGh({ login: '{"message":"not a login"}' })), null);
});

test('createIssue files through the issue form on github.com, with title and body passed as files', async (t) => {
  const dir = tmp(t);
  const calls: Call[] = [];
  const seen: { title?: string; body?: string } = {};
  const issue = await createIssue(report, fakeGh({ repo: 'R_abc\n', create: created }, calls, seen), dir);
  assert.deepEqual(issue, { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 });
  assert.deepEqual(calls[0]!.args, ['api', '--hostname', 'github.com', 'repos/manualonlock/aside-tether', '--jq', '.node_id']);
  const args = calls[1]!.args;
  assert.deepEqual(args.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
  assert.ok(args.includes('repo=R_abc'));
  assert.ok(args.includes(`template=${ISSUE_TEMPLATE_NAME}`));
  assert.ok(args.some((a) => a.startsWith('query=mutation(') && a.includes('issueTemplate:$template')));
  // Neither text is an argument: a title starting with "@" or "-" cannot be read as a file or a flag.
  assert.ok(!args.some((a) => a.includes('Taps do nothing')));
  assert.equal(seen.title, 'Taps do nothing');
  assert.equal(seen.body, report.body);
  // The files are gone afterwards.
  assert.deepEqual(readLogFiles(dir), []);
  assert.throws(() => readFileSync(args.find((a) => a.startsWith('title=@'))!.slice(7)));
});

test('createIssue files once more without the form when GitHub refuses the form, and never after an answer that did not come', async (t) => {
  const dir = tmp(t);
  const calls: Call[] = [];
  const issue = await createIssue(report, fakeGh({ repo: 'R_abc', create: [refusedBy('Could not resolve the issue template'), created] }, calls), dir);
  assert.equal(issue.number, 42);
  const [withForm, plain] = creations(calls);
  assert.ok(withForm!.args.includes(`template=${ISSUE_TEMPLATE_NAME}`));
  assert.ok(!plain!.args.some((a) => a.startsWith('template=') || a.includes('issueTemplate')));
  assert.ok(plain!.args.some((a) => a.startsWith('query=mutation($repo:ID!,$title:String!,$body:String!)')));

  // A timeout after the request went out: it may have been created, so nothing is sent again.
  const lost: Call[] = [];
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: [new Error('Command timed out'), created] }, lost), dir), (e: unknown) => e instanceof IssueError && e.maybeCreated);
  assert.equal(creations(lost).length, 1);
  const garbled: Call[] = [];
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: 'not json' }, garbled), dir), (e: unknown) => e instanceof IssueError && e.maybeCreated);
  assert.equal(creations(garbled).length, 1);
});

test('createIssue reports a refusal that created nothing as such, whatever shape GitHub gives it', async (t) => {
  const dir = tmp(t);
  const nothingCreated = (message: RegExp) => (e: unknown) => e instanceof IssueError && !e.maybeCreated && message.test(e.message);
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: refusedBy('was submitted too quickly') }), dir), nothingCreated(/submitted too quickly/));
  // Errors in a 200 answer are a refusal too.
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: JSON.stringify({ errors: [{ message: 'refused' }] }) }), dir), nothingCreated(/^refused$/));
  // A token without the right to write issues: HTTP 403 with a REST-shaped body, not GraphQL `errors`.
  const forbidden = Object.assign(new Error('gh: exit 1'), { stdout: JSON.stringify({ message: 'Resource not accessible by personal access token', status: '403' }), stderr: 'gh: Resource not accessible by personal access token (HTTP 403)' });
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: forbidden }), dir), nothingCreated(/Resource not accessible/));
  // The same with no body at all: the status in gh's own line says it.
  const unauthorized = Object.assign(new Error('gh: exit 1'), { stderr: 'gh: Bad credentials (HTTP 401)\n' });
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: unauthorized }), dir), nothingCreated(/Bad credentials \(HTTP 401\)/));
  // An issue URL of another repository is not taken for ours.
  const foreign = JSON.stringify({ data: { createIssue: { issue: { url: 'https://github.com/evil/repo/issues/1', number: 1 } } } });
  await assert.rejects(createIssue(report, fakeGh({ repo: 'R_abc', create: foreign }), dir), IssueError);
  // The repository could not be read: nothing was asked to be created.
  const calls: Call[] = [];
  await assert.rejects(createIssue(report, fakeGh({ repo: new Error('HTTP 404') }, calls), dir), nothingCreated(/HTTP 404/));
  assert.equal(calls.length, 1);
});

test('BugReports prepares a redacted report with the bridge log and files exactly that text, once', async (t) => {
  const dir = tmp(t);
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'bridge.log'), '[aside-tether 07:05:07] driver down: aside mcp closed\n');
  writeFileSync(join(dir, 'logs', 'bridge.err.log'), 'TypeError: the crash before the restart\n');
  utimesSync(join(dir, 'logs', 'bridge.err.log'), new Date('2026-12-21T07:04:00Z'), new Date('2026-12-21T07:04:00Z'));
  const ring = new LogRing();
  ring.push(`[2026-12-21T07:05:02Z] pair the phone once: https://mac.tail1234.ts.net/#token=${TOKEN}`);
  ring.push('[2026-12-21T07:05:07Z] driver down: aside mcp closed');
  const calls: Call[] = [];
  const seen: { title?: string; body?: string } = {};
  const reports = new BugReports({
    version: '0.6.0',
    stateDir: dir,
    homeDir: '/Users/jane',
    secrets: [TOKEN],
    exec: fakeGh({ login: 'octocat', repo: 'R_abc', create: created }, calls, seen),
    ring,
    environment: async () => ({ setup: 'driver=repl, frames=repl', runsAs: 'foreground' }),
    now: () => Date.parse('2026-12-21T07:06:00Z'),
  });
  const prepared = await reports.prepare({ description: '  Taps do nothing  ', includeLogs: true, client: { connection: 'open' }, filedFrom: 'the phone app' });
  assert.equal(prepared.via, 'gh');
  assert.equal(prepared.login, 'octocat');
  assert.equal(prepared.title, 'Taps do nothing');
  assert.match(prepared.body, /- Bridge: driver=repl, frames=repl\n- Runs as: foreground\n- Connection: open\n- Filed from: the phone app/);
  // Its own lines with their dates, then the service's stderr file: a crash before a restart is in no other place.
  // The stdout file is left out: it repeats the lines above.
  assert.ok(
    prepared.body.endsWith(
      [
        '```shell',
        '# bridge (this run), times in UTC, report built 2026-12-21T07:06:00Z',
        '[2026-12-21T07:05:02Z] pair the phone once: https://<host>',
        '[2026-12-21T07:05:07Z] driver down: aside mcp closed',
        '',
        '# logs/bridge.err.log, last written 2026-12-21T07:04:00Z',
        'TypeError: the crash before the restart',
        '```',
      ].join('\n'),
    ),
    prepared.body,
  );
  assert.ok(!prepared.body.includes(TOKEN) && !prepared.url.includes(TOKEN));
  assert.ok(prepared.url.startsWith('https://github.com/manualonlock/aside-tether/issues/new?'));
  // Nothing was created by preparing.
  assert.deepEqual(creations(calls), []);

  const [a, b] = await Promise.all([reports.submit(prepared.id), reports.submit(prepared.id)]);
  assert.deepEqual(a, { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 });
  assert.equal(a, b);
  assert.equal(creations(calls).length, 1);
  assert.equal(seen.body, prepared.body);
  assert.equal(seen.title, prepared.title);
  await reports.submit(prepared.id);
  assert.equal(creations(calls).length, 1);
});

test('BugReports hands over a link without gh, leaves the log out when asked, and forgets old reports', async (t) => {
  const dir = tmp(t);
  let now = 1_000;
  const ring = new LogRing();
  ring.push('[07:05:07] driver down: aside mcp closed');
  const reports = new BugReports({ version: '0.6.0', stateDir: dir, exec: fakeGh({}), ring, now: () => now });
  await assert.rejects(reports.prepare({ description: '  ', includeLogs: true, filedFrom: 't' }), /Describe what went wrong/);
  const prepared = await reports.prepare({ description: 'Taps do nothing', includeLogs: false, filedFrom: 't' });
  assert.equal(prepared.via, 'link');
  assert.equal(prepared.login, undefined);
  assert.match(prepared.body, /### Logs\n\n_No response_$/);
  await assert.rejects(reports.submit('nope'), (e: unknown) => e instanceof IssueError && /expired/.test(e.message));
  now += 16 * 60_000;
  await assert.rejects(reports.submit(prepared.id), (e: unknown) => e instanceof IssueError && e.message === 'This report has expired. Go back and tap Preview again.');

  // A report that was sent keeps its answer past that time: asked late, it is the same issue, not "expired".
  const calls: Call[] = [];
  const filing = new BugReports({ version: '0.6.0', stateDir: dir, exec: fakeGh({ login: 'octocat', repo: 'R_abc', create: created }, calls), now: () => now });
  const sent = await filing.prepare({ description: 'Taps do nothing', includeLogs: false, filedFrom: 't' });
  const issue = await filing.submit(sent.id);
  now += 16 * 60_000;
  assert.deepEqual(await filing.submit(sent.id), issue);
  assert.equal(creations(calls).length, 1);
});

test('BugReports lets a refused filing be tried again, but not one that may have gone through', async (t) => {
  const dir = tmp(t);
  const answers: { login: string; repo: string; create: Answer } = { login: 'octocat', repo: 'R_abc', create: refusedBy('refused') };
  const calls: Call[] = [];
  const reports = new BugReports({ version: '0.6.0', stateDir: dir, exec: (f, a, o) => fakeGh(answers, calls)(f, a, o) });
  const first = await reports.prepare({ description: 'Taps do nothing', includeLogs: false, filedFrom: 't' });
  await assert.rejects(reports.submit(first.id), /refused/);
  answers.create = created;
  assert.equal((await reports.submit(first.id)).number, 42);

  answers.create = new Error('Command timed out');
  const second = await reports.prepare({ description: 'Another one', includeLogs: false, filedFrom: 't' });
  await assert.rejects(reports.submit(second.id), (e: unknown) => e instanceof IssueError && e.maybeCreated);
  answers.create = created;
  const before = creations(calls).length;
  await assert.rejects(reports.submit(second.id), (e: unknown) => e instanceof IssueError && e.maybeCreated);
  assert.equal(creations(calls).length, before);
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
const GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1');
const WEBP = Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1');

/** A fake `gh` that files issues and can attach: its version, the account's push access, the comment with the pictures. */
function attachingGh(opts: { version?: string; push?: string; comment?: Error } = {}, calls: Call[] = [], uploaded: string[] = []): ExecFn {
  const files = fakeGh({ login: 'octocat', repo: 'R_abc', create: created }, calls);
  return async (file, args, o) => {
    if (args[0] === '--version') return { stdout: `gh version ${opts.version ?? '2.108.0'} (2026-12-16)\n`, stderr: '' };
    if (args.includes('.permissions.push')) return { stdout: `${opts.push ?? 'true'}\n`, stderr: '' };
    if (args[0] === 'issue') {
      calls.push({ file, args });
      // What `gh` would upload: the files have to be there when it runs.
      for (const [i, a] of args.entries()) if (args[i - 1] === '--attach') uploaded.push(imageKind(readFileSync(a.slice(0, a.indexOf('#')))) ?? 'not a picture');
      if (opts.comment) throw opts.comment;
      return { stdout: '', stderr: '' };
    }
    return files(file, args, o);
  };
}

test('only pictures GitHub shows in an issue pass, by their first bytes and up to 10 MB', () => {
  assert.deepEqual([PNG, JPG, GIF, WEBP].map((b) => imageKind(b)), ['png', 'jpg', 'gif', 'webp']);
  assert.equal(imageKind(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), null);
  assert.equal(imageKind(Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt ', 'latin1')), null);
  assert.equal(imageKind(Buffer.alloc(0)), null);
  assert.equal(checkAttachment(PNG), 'png');
  assert.throws(() => checkAttachment(Buffer.from('#!/bin/sh\n')), (e: unknown) => e instanceof AttachmentError && /Only PNG, JPEG, GIF and WebP/.test(e.message));
  assert.throws(() => checkAttachment(Buffer.concat([PNG, Buffer.alloc(10 * 1024 * 1024)])), /10 MB at most/);
});

test('ghAttachSupport: gh 2.99 or newer and push access to the repository, else the reason in words', async () => {
  assert.deepEqual(await ghAttachSupport(attachingGh()), { ok: true });
  assert.deepEqual(await ghAttachSupport(attachingGh({ version: '2.99.0' })), { ok: true });
  assert.deepEqual(await ghAttachSupport(attachingGh({ version: '3.0.1' })), { ok: true });
  const old = await ghAttachSupport(attachingGh({ version: '2.94.0' }));
  // Said with the way out of it.
  assert.ok(!old.ok && old.why === 'GitHub CLI 2.94 cannot attach files; update it to 2.99 or newer (brew upgrade gh)');
  const outsider = await ghAttachSupport(attachingGh({ push: 'false' }));
  assert.ok(!outsider.ok && /push access to the repository/.test(outsider.why));
  // No push access and an old gh: the reason is the access. An update could not help, so it is not asked for.
  const both = await ghAttachSupport(attachingGh({ push: 'false', version: '2.40.1' }));
  assert.ok(!both.ok && /push access to the repository/.test(both.why) && !/update/.test(both.why));
  const none = await ghAttachSupport(fakeGh({}));
  assert.ok(!none.ok);
});

test('attachToIssue adds the pictures as one comment on github.com, each with alt text of ours', async () => {
  const calls: Call[] = [];
  await attachToIssue({ url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 }, ['/tmp/x/screenshot-1.png', '/tmp/x/screenshot-2.gif'], async (file, args) => {
    calls.push({ file, args });
    return { stdout: '', stderr: '' };
  });
  assert.deepEqual(calls, [
    {
      file: 'gh',
      args: ['issue', 'comment', '42', '--repo', 'github.com/manualonlock/aside-tether', '--body', 'Screenshots from the reporter:', '--attach', '/tmp/x/screenshot-1.png#Screenshot 1', '--attach', '/tmp/x/screenshot-2.gif#Screenshot 2'],
    },
  ]);
  const refused = Object.assign(new Error('exit 1'), { stderr: '\nHTTP 403: Resource not accessible\nmore\n' });
  await assert.rejects(
    attachToIssue({ url: 'u', number: 1 }, ['/a.png'], async () => {
      throw refused;
    }),
    /^Error: HTTP 403: Resource not accessible$/,
  );
  // Stopped at the timeout, Node's error is the whole command line: the user reads what happened instead.
  const killed = Object.assign(new Error('Command failed: gh issue comment 1 --repo github.com/manualonlock/aside-tether --attach /var/folders/x/screenshot-1.png#Screenshot 1\n'), { killed: true, stderr: '' });
  await assert.rejects(
    attachToIssue({ url: 'u', number: 1 }, ['/a.png'], async () => {
      throw killed;
    }),
    /^Error: the upload took longer than 2 minutes$/,
  );
  // A minute a picture past the second.
  let timeout = 0;
  await attachToIssue({ url: 'u', number: 1 }, ['/a.png', '/b.png', '/c.png', '/d.png'], async (_f, _a, o) => {
    timeout = o?.timeout ?? 0;
    return { stdout: '', stderr: '' };
  });
  assert.equal(timeout, 240_000);
});

test('BugReports keeps the pictures of a report until it is filed, then gh attaches them and they are deleted', async (t) => {
  const root = tmp(t);
  const calls: Call[] = [];
  const uploaded: string[] = [];
  const reports = new BugReports({ version: '0.6.0', exec: attachingGh({}, calls, uploaded), tmpRoot: root });
  const prepared = await reports.prepare({ description: 'Taps do nothing', includeLogs: false, filedFrom: 't', attachments: 2 });
  assert.equal(prepared.attachable, true);
  assert.equal(prepared.attachWhy, undefined);
  reports.addAttachment(prepared.id, 0, PNG);
  reports.addAttachment(prepared.id, 1, GIF);
  // The phone sends picture 0 once more after a lost answer: it replaces the first one.
  reports.addAttachment(prepared.id, 0, JPG);
  assert.throws(() => reports.addAttachment(prepared.id, 1, Buffer.from('not a picture')), /Only PNG, JPEG, GIF and WebP/);
  assert.throws(() => reports.addAttachment(prepared.id, 4, PNG), /4 pictures at most/);
  assert.throws(() => reports.addAttachment('nope', 0, PNG), (e: unknown) => e instanceof AttachmentError && e.gone);

  const issue = await reports.submit(prepared.id);
  assert.deepEqual(issue, { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42, attached: 2 });
  const comment = calls.find((c) => c.args[0] === 'issue')!;
  // Named by us, not as they were on the phone, and the issue is filed before anything is attached.
  assert.deepEqual(comment.args.filter((_, i) => comment.args[i - 1] === '--attach').map((a) => a.slice(a.lastIndexOf('/') + 1)), ['screenshot-1.jpg#Screenshot 1', 'screenshot-2.gif#Screenshot 2']);
  assert.deepEqual(uploaded, ['jpg', 'gif']);
  assert.ok(calls.indexOf(comment) > calls.findIndex((c) => c.args.includes('graphql')));
  assert.deepEqual(readdirSync(root), []);
  // A phone that lost the answer sends everything again: the pictures are taken without a word and not kept,
  // and it gets the same issue, without a second comment.
  reports.addAttachment(prepared.id, 0, PNG);
  assert.deepEqual(readdirSync(root), []);
  assert.deepEqual(await reports.submit(prepared.id), issue);
  assert.equal(calls.filter((c) => c.args[0] === 'issue').length, 1);
  assert.equal(creations(calls).length, 1);
});

test('BugReports: a picture that does not upload costs only the picture, and no gh for it means none is taken', async (t) => {
  const root = tmp(t);
  const failing = new BugReports({ version: '0.6.0', exec: attachingGh({ comment: Object.assign(new Error('exit 1'), { stderr: 'upload failed: file too large' }) }), tmpRoot: root });
  const first = await failing.prepare({ description: 'Taps do nothing', includeLogs: false, filedFrom: 't', attachments: 1 });
  failing.addAttachment(first.id, 0, PNG);
  assert.deepEqual(await failing.submit(first.id), { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42, attachError: 'upload failed: file too large' });
  assert.deepEqual(readdirSync(root), []);

  // An older gh: the preview says so, and the bridge takes no picture it could not pass on.
  const old = new BugReports({ version: '0.6.0', exec: attachingGh({ version: '2.94.0' }), tmpRoot: root });
  const second = await old.prepare({ description: 'Taps do nothing', includeLogs: false, filedFrom: 't', attachments: 1 });
  assert.equal(second.attachable, false);
  assert.match(second.attachWhy!, /GitHub CLI 2\.94 cannot attach files/);
  assert.throws(() => old.addAttachment(second.id, 0, PNG), /cannot be attached to this report/);
  assert.deepEqual(await old.submit(second.id), { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 });

  // Without gh the report goes by link, which carries text only.
  const none = await new BugReports({ version: '0.6.0', exec: fakeGh({}), tmpRoot: root }).prepare({ description: 'x', includeLogs: false, filedFrom: 't', attachments: 1 });
  assert.equal(none.attachable, false);
  // No pictures announced: nothing about them in the preview, and gh is not asked what it can do.
  const calls: Call[] = [];
  const plain = await new BugReports({ version: '0.6.0', exec: fakeGh({ login: 'octocat' }, calls), tmpRoot: root }).prepare({ description: 'x', includeLogs: false, filedFrom: 't' });
  assert.equal('attachable' in plain, false);
  assert.deepEqual(calls.map((c) => c.args[0]), ['api']);
  assert.equal(existsSync(root), true);
});

test('BugReports deletes the pictures of a report that expired or was pushed out by newer ones', async (t) => {
  const root = tmp(t);
  let now = 1_000;
  const reports = new BugReports({ version: '0.6.0', exec: attachingGh(), tmpRoot: root, now: () => now });
  const first = await reports.prepare({ description: 'one', includeLogs: false, filedFrom: 't', attachments: 1 });
  reports.addAttachment(first.id, 0, PNG);
  assert.equal(readdirSync(root).length, 1);
  now += 16 * 60_000;
  assert.throws(() => reports.addAttachment(first.id, 0, PNG), (e: unknown) => e instanceof AttachmentError && e.gone);
  assert.deepEqual(readdirSync(root), []);
  const second = await reports.prepare({ description: 'two', includeLogs: false, filedFrom: 't', attachments: 1 });
  reports.addAttachment(second.id, 0, PNG);
  for (let i = 0; i < 8; i++) await reports.prepare({ description: `more ${i}`, includeLogs: false, filedFrom: 't' });
  assert.deepEqual(readdirSync(root), []);
});
