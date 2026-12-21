import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { IssueError, type BugReport } from './bug-report.ts';
import { runBug, type BugDeps } from './bug.ts';
import { BUG_USAGE, CLI_USAGE, CliError, parseCommand, type BugCommand } from './cli.ts';
import type { ExecFn } from './pairing.ts';
import type { PromptIO } from './prompt-ui.ts';

const TOKEN = 'p4irT0ken-abcdefghijklmnop';

function setup(t: TestContext, opts: { gh?: string | null; ghVersion?: string; confirm?: boolean; token?: boolean; interactive?: boolean; attachFails?: string } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'tether-bug-cmd-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const stateDir = join(homeDir, '.aside-tether');
  mkdirSync(stateDir, { recursive: true });
  if (opts.token !== false) writeFileSync(join(stateDir, 'token'), `${TOKEN}\n`);
  const output: string[] = [];
  const prompts: string[] = [];
  const io: PromptIO = {
    write: (s) => output.push(s),
    confirm: async (o) => {
      prompts.push(o.message);
      return opts.confirm ?? o.defaultValue;
    },
    select: async (o) => o.options[o.defaultIndex ?? 0]!.value,
  };
  const execCalls: string[][] = [];
  const exec: ExecFn = async (file, args) => {
    execCalls.push([file, ...args]);
    if (file === 'sw_vers') return { stdout: '27.2\n', stderr: '' };
    if (file === 'gh' && args.includes('user') && opts.gh) return { stdout: `${opts.gh}\n`, stderr: '' };
    if (file === 'gh' && args[0] === '--version' && opts.gh) return { stdout: `gh version ${opts.ghVersion ?? '2.108.0'} (2026-12-16)\n`, stderr: '' };
    if (file === 'gh' && args.includes('.permissions.push') && opts.gh) return { stdout: 'true\n', stderr: '' };
    throw new Error(`${file}: not available`);
  };
  const opened: string[] = [];
  const filed: BugReport[] = [];
  /** The file names `gh` was handed, each seen to exist at that moment. */
  const attached: string[][] = [];
  const deps: BugDeps = {
    attachToIssue: async (_issue, files) => {
      attached.push(files.map((f) => (existsSync(f) ? basename(f) : `missing ${f}`)));
      if (opts.attachFails) throw new Error(opts.attachFails);
    },
    env: {},
    homeDir,
    stateDir,
    launchAgentsDir: join(homeDir, 'LaunchAgents'),
    platform: 'darwin',
    io,
    exec,
    ask: async () => null,
    interactive: opts.interactive ?? true,
    isBridge: async () => true,
    fetchBridgeLogs: async () => null,
    now: () => Date.parse('2026-12-21T07:06:00Z'),
    openUrl: async (url) => {
      opened.push(url);
      return true;
    },
    createIssue: async (report) => {
      filed.push(report);
      return { url: 'https://github.com/manualonlock/aside-tether/issues/42', number: 42 };
    },
  };
  return { deps, stateDir, homeDir, text: () => output.join(''), prompts, opened, filed, attached, execCalls };
}

const cmd = (over: Partial<BugCommand> = {}): BugCommand => ({ command: 'bug', description: 'Taps do nothing', attach: [], logs: true, web: false, print: false, yes: false, help: false, ...over });

test('parseCommand: bug takes the description quoted or as loose words, and its options', () => {
  assert.deepEqual(parseCommand(['bug', 'Taps do nothing']), cmd());
  assert.deepEqual(parseCommand(['bug', 'Taps', 'do', 'nothing', '--no-logs', '--web']), cmd({ logs: false, web: true }));
  assert.deepEqual(parseCommand(['bug', '--steps=1. open a tab', '-y', 'Taps do nothing']), cmd({ steps: '1. open a tab', yes: true }));
  assert.deepEqual(parseCommand(['bug', '--print']), cmd({ description: '', print: true }));
  assert.equal((parseCommand(['bug', '-h']) as BugCommand).help, true);
  assert.throws(() => parseCommand(['bug', '--web', '--yes', 'x']), CliError);
  assert.throws(() => parseCommand(['bug', '--nope']), CliError);
  assert.match(CLI_USAGE, /^ {2}bug {2,}Report a bug/m);
  for (const flag of ['--steps', '--no-logs', '--web', '--print', '--yes']) assert.ok(BUG_USAGE.includes(flag), flag);
});

test('bug --help prints the usage and asks nothing', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  assert.equal(await runBug(cmd({ help: true }), s.deps), 0);
  assert.match(s.text(), /Usage: aside-tether bug/);
  assert.deepEqual(s.execCalls, []);
});

test('bug shows the whole report, asks, and files it with gh under the signed-in account', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  mkdirSync(join(s.stateDir, 'logs'));
  writeFileSync(join(s.stateDir, 'logs', 'bridge.log'), `[aside-tether 07:05:02] open locally: http://127.0.0.1:8787/#token=${TOKEN}\n[aside-tether 07:05:07] driver down: aside mcp closed\n`);
  assert.equal(await runBug(cmd({ steps: '1. open a tab' }), s.deps), 0);
  assert.deepEqual(s.prompts, ['File this issue through GitHub CLI as @octocat?']);
  assert.equal(s.filed.length, 1);
  const report = s.filed[0]!;
  assert.equal(report.title, 'Taps do nothing');
  assert.match(report.body, /### Steps to reproduce\n\n1\. open a tab/);
  assert.match(report.body, /- OS: macOS 27\.2 \(/);
  assert.match(report.body, /- Bridge: no bridge answered; saved settings: driver=repl, frames=repl\n- Runs as: foreground\n- Tailscale: not running\n- Filed from: `aside-tether bug`/);
  assert.match(report.body, /# logs\/bridge\.log, last written \S+Z, times in UTC without dates\n\[aside-tether 07:05:02\] open locally: http:\/\/127\.0\.0\.1:8787\/\n\[aside-tether 07:05:07\] driver down: aside mcp closed/);
  const text = s.text();
  // What is filed was printed first, and the token is in neither.
  assert.ok(text.indexOf('driver down: aside mcp closed') < text.indexOf('Filed issue #42'));
  assert.match(text, /manualonlock\/aside-tether, where anyone can read it/);
  // How it is sent is said before the question, in the order it is tried.
  assert.ok(text.indexOf('filed through your GitHub CLI (gh)') < text.indexOf('you get a link that opens the issue form'));
  assert.ok(text.indexOf('you get a link that opens the issue form') < text.indexOf('Title: Taps do nothing'));
  assert.match(text, /https:\/\/github\.com\/manualonlock\/aside-tether\/issues\/42/);
  assert.ok(!text.includes(TOKEN) && !report.body.includes(TOKEN));
  assert.deepEqual(s.opened, []);
});

test('bug sends nothing after a no', async (t) => {
  const s = setup(t, { gh: 'octocat', confirm: false });
  assert.equal(await runBug(cmd(), s.deps), 0);
  assert.deepEqual(s.filed, []);
  assert.deepEqual(s.opened, []);
  assert.match(s.text(), /Nothing was sent\./);
});

test('bug --yes files without asking', async (t) => {
  const s = setup(t, { gh: 'octocat', confirm: false });
  assert.equal(await runBug(cmd({ yes: true }), s.deps), 0);
  assert.deepEqual(s.prompts, []);
  assert.equal(s.filed.length, 1);
});

test('bug without a terminal files nothing and opens nothing unless --yes says so', async (t) => {
  // `aside-tether bug "x" </dev/null` in a script: an empty stdin is not a yes.
  const silent = setup(t, { gh: 'octocat', interactive: false, confirm: true });
  assert.equal(await runBug(cmd(), silent.deps), 2);
  assert.deepEqual(silent.filed, []);
  assert.deepEqual(silent.opened, []);
  assert.deepEqual(silent.prompts, []);
  assert.match(silent.text(), /Nothing was sent: there is no terminal to ask on\./);
  assert.match(silent.text(), /Pass --yes to file it, --web for the filled-in form, or --print for the text\./);

  const noGh = setup(t, { gh: null, interactive: false, confirm: true });
  assert.equal(await runBug(cmd(), noGh.deps), 0);
  assert.deepEqual(noGh.opened, []);
  assert.deepEqual(noGh.prompts, []);
  assert.match(noGh.text(), /Open this link, review the form and press "Create":\n\s+https:\/\/github\.com\/manualonlock\/aside-tether\/issues\/new\?/);

  const yes = setup(t, { gh: 'octocat', interactive: false });
  assert.equal(await runBug(cmd({ yes: true }), yes.deps), 0);
  assert.equal(yes.filed.length, 1);
});

test('bug without a signed-in gh says so and asks before it opens the filled-in form; it files nothing itself', async (t) => {
  const s = setup(t, { gh: null });
  assert.equal(await runBug(cmd(), s.deps), 0);
  assert.deepEqual(s.filed, []);
  assert.deepEqual(s.prompts, ['Open the filled-in issue form in your browser?']);
  assert.equal(s.opened.length, 1);
  const url = new URL(s.opened[0]!);
  assert.equal(url.searchParams.get('template'), 'bug_report.yml');
  assert.equal(url.searchParams.get('what-happened'), 'Taps do nothing');
  assert.match(s.text(), /GitHub CLI \(`gh`\) is not installed or not signed in to github\.com/);
  assert.match(s.text(), /The issue form is open in your browser/);

  // A no: the browser stays closed, the link is shown.
  const no = setup(t, { gh: null, confirm: false });
  assert.equal(await runBug(cmd(), no.deps), 0);
  assert.deepEqual(no.opened, []);
  assert.match(no.text(), /Open this link, review the form and press "Create":/);

  // --yes was the answer already.
  const yes = setup(t, { gh: null });
  assert.equal(await runBug(cmd({ yes: true }), yes.deps), 0);
  assert.deepEqual(yes.prompts, []);
  assert.equal(yes.opened.length, 1);
});

test('bug --web opens the form even with gh, and prints the link when no browser opens', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  s.deps.openUrl = async () => false;
  assert.equal(await runBug(cmd({ web: true }), s.deps), 0);
  assert.deepEqual(s.filed, []);
  assert.deepEqual(s.prompts, []);
  // gh was not even asked who is signed in.
  assert.ok(!s.execCalls.some((c) => c[0] === 'gh'));
  assert.match(s.text(), /Open this link, review the form and press "Create":\n\s+https:\/\/github\.com\/manualonlock\/aside-tether\/issues\/new\?/);
});

test('bug says when the link holds less than the report', async (t) => {
  const s = setup(t, { gh: null });
  assert.equal(await runBug(cmd({ description: `Картинка зависает. ${'ж'.repeat(1500)}`, web: true }), s.deps), 0);
  assert.ok(s.opened[0]!.length <= 6000);
  assert.match(s.text(), /The report is too long for a link, so the form opens with less/);
});

test('bug --print prints the report alone and sends nothing', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  assert.equal(await runBug(cmd({ print: true, logs: false }), s.deps), 0);
  assert.match(s.text(), /^# Taps do nothing\n\n### What happened\n\nTaps do nothing\n/);
  assert.match(s.text(), /### Logs\n\n_No response_\n$/);
  assert.deepEqual(s.filed, []);
  assert.deepEqual(s.opened, []);
  assert.deepEqual(s.prompts, []);
});

test('bug asks for the description when none was given, and stops with 2 when there is none', async (t) => {
  const asked = setup(t, { gh: 'octocat' });
  asked.deps.ask = async (q) => {
    assert.equal(q, 'What went wrong? ');
    return '  The picture freezes  ';
  };
  assert.equal(await runBug(cmd({ description: '', yes: true }), asked.deps), 0);
  assert.equal(asked.filed[0]!.title, 'The picture freezes');

  const silent = setup(t, { gh: 'octocat' });
  assert.equal(await runBug(cmd({ description: '  ' }), silent.deps), 2);
  assert.deepEqual(silent.filed, []);
  assert.match(silent.text(), /describe the bug/);
});

test("bug takes a running bridge's own lines and settings, adds the stderr file, and takes neither with --no-logs", async (t) => {
  const s = setup(t, { gh: 'octocat' });
  writeFileSync(join(s.stateDir, 'bridge-8799.pid'), `${process.pid}\n`);
  mkdirSync(join(s.stateDir, 'logs'));
  writeFileSync(join(s.stateDir, 'logs', 'bridge.log'), '[aside-tether 07:05:07] from the stdout file\n');
  writeFileSync(join(s.stateDir, 'logs', 'bridge.err.log'), 'TypeError: the crash before the restart\n');
  const asked: [number, string][] = [];
  s.deps.fetchBridgeLogs = async (port, token) => {
    asked.push([port, token]);
    return { lines: ['[2026-12-21T07:05:07Z] from the running bridge'], setup: 'driver=repl, frames=cdp, port 8799' };
  };
  assert.equal(await runBug(cmd({ yes: true }), s.deps), 0);
  assert.deepEqual(asked, [[8799, TOKEN]]);
  const body = s.filed[0]!.body;
  // What the bridge runs with, not what is saved.
  assert.match(body, /- Bridge: driver=repl, frames=cdp, port 8799\n/);
  assert.match(body, /# bridge on port 8799 \(running\), times in UTC, report built 2026-12-21T07:06:00Z\n\[2026-12-21T07:05:07Z\] from the running bridge\n\n# logs\/bridge\.err\.log, last written \S+Z\nTypeError: the crash before the restart\n```$/);
  assert.ok(!body.includes('from the stdout file'));

  const none = setup(t, { gh: 'octocat' });
  writeFileSync(join(none.stateDir, 'bridge-8799.pid'), `${process.pid}\n`);
  none.deps.fetchBridgeLogs = async () => ({ lines: ['[2026-12-21T07:05:07Z] from the running bridge'], setup: 'driver=repl' });
  assert.equal(await runBug(cmd({ yes: true, logs: false }), none.deps), 0);
  assert.match(none.filed[0]!.body, /### Logs\n\n_No response_$/);
  assert.match(none.filed[0]!.body, /- Bridge: driver=repl\n/);
});

test('bug sends the pairing token only to a process that is verified as a bridge of this state dir', async (t) => {
  // A bridge crashed, its PID file stayed, and another program took the port.
  const s = setup(t, { gh: 'octocat' });
  writeFileSync(join(s.stateDir, 'bridge-8799.pid'), '999999\n');
  mkdirSync(join(s.stateDir, 'logs'));
  writeFileSync(join(s.stateDir, 'logs', 'bridge.log'), '[aside-tether 07:05:07] from the stdout file\n');
  // The real check: the PID is not alive.
  delete s.deps.isBridge;
  s.deps.fetchBridgeLogs = async () => assert.fail('the token was sent to an unverified port');
  assert.equal(await runBug(cmd({ yes: true }), s.deps), 0);
  assert.match(s.filed[0]!.body, /\[aside-tether 07:05:07\] from the stdout file/);
});

test('bug falls back to the form when gh refuses, and files nothing twice when gh did not confirm', async (t) => {
  const refused = setup(t, { gh: 'octocat' });
  refused.deps.createIssue = async () => {
    throw new IssueError('Could not resolve to a node', false);
  };
  assert.equal(await runBug(cmd({ yes: true }), refused.deps), 0);
  assert.equal(refused.opened.length, 1);
  assert.deepEqual(refused.prompts, []);
  assert.match(refused.text(), /GitHub CLI could not file the issue \(Could not resolve to a node\); nothing was created\. The filled-in issue form is next\./);

  const unsure = setup(t, { gh: 'octocat' });
  unsure.deps.createIssue = async () => {
    throw new IssueError('Command timed out', true);
  };
  assert.equal(await runBug(cmd({ yes: true }), unsure.deps), 1);
  assert.deepEqual(unsure.opened, []);
  assert.match(unsure.text(), /It may have been filed\. Look before trying again:/);
});

test('bug never creates a pairing token', async (t) => {
  const s = setup(t, { gh: 'octocat', token: false });
  assert.equal(await runBug(cmd({ yes: true }), s.deps), 0);
  assert.equal(existsSync(join(s.stateDir, 'token')), false);
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

test('bug --attach: gh adds the pictures once the issue is filed, under names of ours', async (t) => {
  assert.deepEqual(parseCommand(['bug', 'Taps do nothing', '--attach', 'a.png', '--attach=b #1.gif']), cmd({ attach: ['a.png', 'b #1.gif'] }));
  assert.match(BUG_USAGE, /--attach=FILE/);
  const s = setup(t, { gh: 'octocat' });
  const shot = join(s.homeDir, 'Jira board #2.png');
  writeFileSync(shot, PNG);
  assert.equal(await runBug(cmd({ attach: [shot, shot] }), s.deps), 0);
  const text = s.text();
  // Said before the yes: what goes, that nothing in it is removed, and how it gets there.
  assert.ok(text.indexOf('Pictures: Jira board #2.png, Jira board #2.png') < text.indexOf('Filed issue #42'));
  assert.match(text, /Nothing in a picture is removed, and the issue is public/);
  assert.match(text, /gh adds them to the issue as a comment once it is filed/);
  assert.equal(s.filed.length, 1);
  assert.deepEqual(s.attached, [['screenshot-1.png', 'screenshot-2.png']]);
  assert.match(text, /Attached 2 pictures/);
});

test('bug --attach: where gh cannot attach, the issue is filed and the pictures are left to add by hand', async (t) => {
  const old = setup(t, { gh: 'octocat', ghVersion: '2.94.0' });
  const shot = join(old.homeDir, 'shot.png');
  writeFileSync(shot, PNG);
  assert.equal(await runBug(cmd({ attach: [shot] }), old.deps), 0);
  const said = old.text();
  // Before the yes: why, how to fix it, and that the pictures come after. No "issue page" yet: there is none.
  assert.match(said, /gh cannot attach them here \(GitHub CLI 2\.94 cannot attach files; update it to 2\.99 or newer \(brew upgrade gh\)\)\. After filing, you add them on the issue page by hand\./);
  assert.equal(old.filed.length, 1);
  assert.deepEqual(old.attached, []);
  // After it: the step that is left is the last thing said, with the page and the file. The page is offered to be opened.
  const end = said.slice(said.indexOf('Filed issue #42'));
  assert.match(end, /Thank you\. One step is left: add your pictures to the issue \(drag them into a comment\):/);
  assert.ok(end.includes('https://github.com/manualonlock/aside-tether/issues/42') && end.includes(shot));
  assert.deepEqual(old.prompts.slice(-1), ['Open the issue in your browser to add the pictures?']);
  assert.deepEqual(old.opened, ['https://github.com/manualonlock/aside-tether/issues/42']);

  const failing = setup(t, { gh: 'octocat', attachFails: 'HTTP 403' });
  const other = join(failing.homeDir, 'shot.png');
  writeFileSync(other, PNG);
  assert.equal(await runBug(cmd({ attach: [other] }), failing.deps), 0);
  assert.match(failing.text(), /Filed issue #42/);
  assert.match(failing.text(), /gh did not attach all the pictures \(HTTP 403\)\./);
  assert.match(failing.text(), /One step is left: add your pictures to the issue/);
  assert.ok(failing.text().includes(other));

  // The filled-in form carries text only: the paths are named for adding them there.
  const web = setup(t, { gh: 'octocat' });
  const third = join(web.homeDir, 'shot.png');
  writeFileSync(third, PNG);
  assert.equal(await runBug(cmd({ attach: [third], web: true }), web.deps), 0);
  // The form's Logs field is a code block and takes no pictures: the field that does is named.
  assert.match(web.text(), /Add your pictures in the form by hand \(drag them into "What happened"\):/);
  assert.ok(web.text().includes(third));
  // --web never goes through gh, and does not say it does.
  assert.doesNotMatch(web.text(), /It is filed through your GitHub CLI/);
  assert.match(web.text(), /It opens as a filled-in issue form in your browser, and you press Create there\./);
  assert.deepEqual(web.filed, []);
});

test('bug --attach refuses what is not a picture, a missing file and a fifth picture before anything is sent', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  const notes = join(s.homeDir, 'notes.png');
  writeFileSync(notes, 'just text');
  assert.equal(await runBug(cmd({ attach: [notes] }), s.deps), 2);
  assert.match(s.text(), /notes\.png: Only PNG, JPEG, GIF and WebP pictures can be attached/);
  assert.equal(await runBug(cmd({ attach: [join(s.homeDir, 'nope.png')] }), s.deps), 2);
  assert.match(s.text(), /nope\.png: no such file/);
  const shot = join(s.homeDir, 'shot.png');
  writeFileSync(shot, PNG);
  assert.equal(await runBug(cmd({ attach: [shot, shot, shot, shot, shot] }), s.deps), 2);
  assert.match(s.text(), /a report takes 4 pictures at most/);
  assert.deepEqual(s.filed, []);
});

test('bug --attach=~/shot.png finds the file in the home directory: no shell expands a ~ after the =', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  writeFileSync(join(s.homeDir, 'shot.png'), PNG);
  assert.equal(await runBug(cmd({ attach: ['~/shot.png'], yes: true }), s.deps), 0);
  assert.deepEqual(s.attached, [['screenshot-1.png']]);
  assert.match(s.text(), /Attached the picture/);
  // Attached: nothing is left to do, and nothing is asked.
  assert.doesNotMatch(s.text(), /One step is left/);
  assert.deepEqual(s.prompts, []);
});

test('bug: Ctrl-C at the question sends nothing and says so in its own words', async (t) => {
  const s = setup(t, { gh: 'octocat' });
  s.deps.io!.confirm = async () => {
    throw new Error('Setup cancelled.');
  };
  assert.equal(await runBug(cmd(), s.deps), 130);
  assert.match(s.text(), /Nothing was sent\./);
  assert.deepEqual(s.filed, []);
});
