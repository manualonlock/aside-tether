/**
 * `aside-tether bug`: file a bug report as a GitHub issue (see bug-report.ts). The report is printed
 * in full and nothing is sent before a yes.
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AttachmentError,
  attachToIssue,
  buildReport,
  checkAttachment,
  createIssue,
  describeSetup,
  ghAttachSupport,
  ghLogin,
  IssueError,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  stageAttachment,
  ISSUE_REPO,
  ISSUES_URL,
  issueLink,
  osFacts,
  readLogFiles,
  ringSource,
  usefulLogLines,
  type BugReport,
  type CreatedIssue,
  type LogSection,
} from './bug-report.ts';
import type { BugCommand } from './cli.ts';
import { BUG_USAGE } from './cli.ts';
import { verifyBridgePid } from './commands.ts';
import { findPackageRoot, readPackageVersion } from './install.ts';
import { isLaunchdInstalled } from './launchd.ts';
import type { ExecFn } from './pairing.ts';
import { checkTailscale } from './preflight.ts';
import { createTerminalPromptIO, PromptPrinter, type PromptIO } from './prompt-ui.ts';
import { listPidFiles, readSavedConfig, resolveStateDir, tokenFilePath, type PidFileEntry } from './saved-config.ts';

const defaultExec: ExecFn = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));

export interface BugDeps {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  stateDir?: string;
  launchAgentsDir?: string;
  packageRoot?: string;
  platform?: NodeJS.Platform;
  io?: PromptIO;
  exec?: ExecFn;
  /** Ask for one line of text; null when there is nobody to ask (stdin is not a terminal). */
  ask?: (question: string) => Promise<string | null>;
  /** Somebody is at the terminal to answer a question. Without that, nothing is filed or opened unasked. */
  interactive?: boolean;
  /** Is the process a PID file names a running bridge of this state dir? Only such a bridge is sent the token (tests). */
  isBridge?: (entry: PidFileEntry) => Promise<boolean>;
  /** The recent log lines of the bridge on `port` and how it runs, or null when it does not answer (tests). */
  fetchBridgeLogs?: (port: number, token: string) => Promise<BridgeLogs | null>;
  /** Open a URL in the browser; false when that did not work (tests). */
  openUrl?: (url: string) => Promise<boolean>;
  createIssue?: (report: BugReport) => Promise<CreatedIssue>;
  /** Put the staged pictures on the filed issue (tests). */
  attachToIssue?: (issue: CreatedIssue, files: string[]) => Promise<void>;
  now?: () => number;
}

export interface BridgeLogs {
  lines: string[];
  /** The bridge's own account of its settings (`describeSetup`). */
  setup?: string;
}

async function askOnTerminal(question: string): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

/** `GET /bug-report/logs` of a bridge on this Mac: the lines it keeps in memory, and its settings. */
async function fetchBridgeLogs(port: number, token: string): Promise<BridgeLogs | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/bug-report/logs`, {
      headers: { Authorization: `Bearer ${token}` },
      // The token goes to this port only.
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (!r.ok) return null;
    const body = (await r.json()) as { lines?: unknown; setup?: unknown };
    if (!Array.isArray(body.lines)) return null;
    return { lines: body.lines.filter((l): l is string => typeof l === 'string'), ...(typeof body.setup === 'string' ? { setup: body.setup } : {}) };
  } catch {
    return null;
  }
}

/**
 * A PID file can outlive its bridge, and another program can take the port: the token is sent only
 * where the PID is alive and is verified as the bridge that wrote the file.
 */
async function isRunningBridge(entry: PidFileEntry, exec: ExecFn): Promise<boolean> {
  if (entry.pid === null) return false;
  try {
    process.kill(entry.pid, 0);
    return (await verifyBridgePid(entry.pid, entry.file, exec)) === 'owned';
  } catch {
    return false;
  }
}

/** The pairing token, read only: this command never creates one. */
function readToken(env: NodeJS.ProcessEnv, stateOpts: { env: NodeJS.ProcessEnv; homeDir: string; stateDir?: string }): string | null {
  if (env.TETHER_TOKEN) return env.TETHER_TOKEN;
  try {
    const file = tokenFilePath(stateOpts);
    return existsSync(file) ? readFileSync(file, 'utf8').trim() || null : null;
  } catch {
    return null;
  }
}

export async function runBug(cmd: BugCommand, deps: BugDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? homedir();
  const platform = deps.platform ?? process.platform;
  const exec = deps.exec ?? defaultExec;
  const io = deps.io ?? createTerminalPromptIO();
  const ui = new PromptPrinter(io);
  if (cmd.help) {
    ui.info(BUG_USAGE);
    return 0;
  }
  const stateOpts = { env, homeDir, stateDir: deps.stateDir };
  const stateDir = resolveStateDir(stateOpts);

  // `--print` is for pasting somewhere: the report alone, no frame around it.
  if (!cmd.print) ui.intro('Aside Tether — report a bug');
  let description = cmd.description.trim();
  if (!description) {
    description = ((await (deps.ask ?? askOnTerminal)('What went wrong? ')) ?? '').trim();
    if (!description) {
      io.write('aside-tether: describe the bug, e.g. `aside-tether bug "the picture freezes after a tab switch"`\n');
      return 2;
    }
  }

  // Pictures are read before anything else is done: a wrong path should not surface after the issue is filed.
  const pictures: { file: string; data: Buffer }[] = [];
  if (cmd.attach.length > MAX_ATTACHMENTS) {
    io.write(`aside-tether: a report takes ${MAX_ATTACHMENTS} pictures at most\n`);
    return 2;
  }
  for (const given of cmd.print ? [] : cmd.attach) {
    // `--attach=~/Desktop/shot.png`: no shell expands a `~` after the `=`.
    const file = given === '~' || given.startsWith('~/') ? join(homeDir, given.slice(1)) : given;
    try {
      if (!existsSync(file)) throw new AttachmentError('no such file');
      if (statSync(file).size > MAX_ATTACHMENT_BYTES) throw new AttachmentError('A picture can be 10 MB at most.');
      const data = readFileSync(file);
      checkAttachment(data);
      pictures.push({ file, data });
    } catch (e) {
      io.write(`aside-tether: ${given}: ${e instanceof AttachmentError ? e.message : 'cannot be read'}\n`);
      return 2;
    }
  }

  const now = (deps.now ?? Date.now)();
  const token = readToken(env, stateOpts);
  const logs: LogSection[] = [];
  /** What a running bridge says about its own settings: flags of its start are in no file. */
  let runningSetup: string | undefined;
  let running = 0;
  if (token) {
    // A running bridge first: its memory holds the lines of a foreground run too, which no file has.
    const seen = new Set<number>();
    for (const entry of listPidFiles(stateOpts)) {
      if (entry.port === null || seen.has(entry.port)) continue;
      if (!(await (deps.isBridge ?? ((e) => isRunningBridge(e, exec)))(entry))) continue;
      seen.add(entry.port);
      const answer = await (deps.fetchBridgeLogs ?? fetchBridgeLogs)(entry.port, token);
      if (!answer) continue;
      running++;
      runningSetup ??= answer.setup;
      const lines = cmd.logs ? usefulLogLines(answer.lines) : [];
      if (lines.length > 0) logs.push({ source: ringSource(`bridge on port ${entry.port} (running)`, now), lines });
    }
  }
  // The stdout file repeats a running bridge's lines; the stderr file holds what they never do (a crash before a restart).
  if (cmd.logs) logs.push(...readLogFiles(stateDir, logs.length > 0 ? 'errors' : 'all'));

  const saved = readSavedConfig(stateOpts);
  const savedSetup = describeSetup({ driver: env.TETHER_DRIVER || 'repl', frames: saved?.frames ?? (env.TETHER_FRAMES || 'repl'), maxFps: saved?.maxFps, port: saved?.port });
  const [os, tailscale, login] = await Promise.all([
    osFacts(exec, platform),
    checkTailscale(exec),
    cmd.web || cmd.print ? Promise.resolve(null) : ghLogin(exec),
  ]);
  const report = buildReport({
    description,
    steps: cmd.steps,
    environment: {
      version: readPackageVersion(deps.packageRoot ?? findPackageRoot(here)),
      os,
      node: process.versions.node,
      setup: runningSetup ?? `${running > 0 ? '' : 'no bridge answered; '}saved settings: ${savedSetup}`,
      runsAs: platform === 'darwin' && isLaunchdInstalled({ homeDir, launchAgentsDir: deps.launchAgentsDir }) ? 'login service' : 'foreground',
      tailscale: tailscale.running ? 'running' : 'not running',
    },
    logs,
    filedFrom: '`aside-tether bug`',
    redact: { homeDir, secrets: token ? [token] : [] },
  });

  if (cmd.print) {
    io.write(`# ${report.title}\n\n${report.body}\n`);
    return 0;
  }

  ui.step(`This goes to ${ISSUE_REPO}, where anyone can read it`);
  ui.info(
    cmd.web
      ? 'It opens as a filled-in issue form in your browser, and you press Create there.'
      : 'It is filed through your GitHub CLI (gh), under your account. If gh is missing, signed out or\nGitHub refuses, you get a link that opens the issue form with everything filled in.',
  );
  ui.gap();
  ui.info(`Title: ${report.title}\n\n${report.body}`);
  ui.gap();
  if (cmd.logs && logs.length === 0) ui.info('No bridge log lines were found; the report has none.');
  /** Can `gh` put the pictures on the issue? Asked only when there are pictures and a `gh` to file with. */
  const attach = pictures.length > 0 && login && !cmd.web ? await ghAttachSupport(exec) : null;
  if (pictures.length > 0) {
    ui.info(`Pictures: ${pictures.map((p) => basename(p.file)).join(', ')}\nNothing in a picture is removed, and the issue is public: look at what they show.`);
    if (attach?.ok) ui.info('gh adds them to the issue as a comment once it is filed.');
    else if (attach) ui.warn(`gh cannot attach them here (${attach.why}). After filing, you add them on the issue page by hand.`);
    ui.gap();
  }
  /** Ctrl-C at a question: nothing was sent, said in this command's words. */
  const confirm = async (o: Parameters<typeof ui.confirm>[0]): Promise<boolean | null> => {
    try {
      return await ui.confirm(o);
    } catch {
      return null;
    }
  };

  const interactive = deps.interactive ?? (Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY));
  const link = issueLink(report);
  const short = link.shortened ? ['', 'The report is too long for a link, so the form opens with less (older log lines first, then the end', 'of the texts). Copy what is missing from the report above.'] : [];
  /** The filled-in form. Opening it hands the report to GitHub, so that is asked first unless it was asked for. */
  const viaLink = async (asked: boolean, why?: string): Promise<number> => {
    if (why) ui.warn(why);
    let open = asked;
    if (!open && interactive) open = (await confirm({ message: 'Open the filled-in issue form in your browser?', yesLabel: 'Yes, open it', noLabel: 'No, just show the link', defaultValue: true })) === true;
    const opened = open && (await (deps.openUrl ?? ((url) => openInBrowser(url, platform, exec)))(link.url));
    // A link carries text only.
    const own = pictures.length > 0 ? ['', 'Add your pictures in the form by hand (drag them into "What happened"):', ...pictures.map((p) => `  ${p.file}`)] : [];
    ui.outro(opened ? 'The issue form is open in your browser. Review it and press "Create".' : 'Open this link, review the form and press "Create":', [link.url, ...short, ...own]);
    return 0;
  };

  if (cmd.web) return viaLink(true);
  if (!login) return viaLink(cmd.yes, 'GitHub CLI (`gh`) is not installed or not signed in to github.com (`gh auth login`), so the report goes through the filled-in issue form instead.');

  if (!cmd.yes) {
    // No terminal, nobody to say yes: an empty stdin must not read as one.
    if (!interactive) {
      ui.fail('Nothing was sent: there is no terminal to ask on.');
      ui.outro('Pass --yes to file it, --web for the filled-in form, or --print for the text.');
      return 2;
    }
    const ok = await confirm({
      message: `File this issue through GitHub CLI as @${login}?`,
      yesLabel: 'Yes, file it',
      noLabel: 'No',
      defaultValue: true,
    });
    if (ok === null) {
      ui.outro('Nothing was sent.');
      return 130;
    }
    if (!ok) {
      ui.outro('Nothing was sent.', [`To review and submit it in the browser instead: aside-tether bug --web ${JSON.stringify(description)}`]);
      return 0;
    }
  }

  try {
    const issue = await (deps.createIssue ?? ((r) => createIssue(r, exec)))(report);
    ui.ok(`Filed issue #${issue.number}`);
    /** The pictures still have to be added by the user. */
    let left = pictures.length > 0;
    if (attach?.ok) {
      const dir = mkdtempSync(join(tmpdir(), 'aside-tether-bug-files-'));
      try {
        const staged = pictures.map((p, i) => stageAttachment(dir, i, p.data));
        await (deps.attachToIssue ?? ((to, files) => attachToIssue(to, files, exec)))(issue, staged);
        ui.ok(pictures.length === 1 ? 'Attached the picture' : `Attached ${pictures.length} pictures`);
        left = false;
      } catch (e) {
        // The issue is filed; only the pictures are missing, or some of them.
        ui.warn(`gh did not attach all the pictures (${e instanceof Error ? e.message : String(e)}).`);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    if (!left) {
      ui.outro('Thank you.', [issue.url]);
      return 0;
    }
    // The last step is the user's: say it at the end, with the page and the files it needs.
    if (interactive && !cmd.yes && (await confirm({ message: 'Open the issue in your browser to add the pictures?', yesLabel: 'Yes, open it', noLabel: 'No', defaultValue: true }))) {
      await (deps.openUrl ?? ((url) => openInBrowser(url, platform, exec)))(issue.url);
    }
    ui.outro('Thank you. One step is left: add your pictures to the issue (drag them into a comment):', [issue.url, ...pictures.map((p) => `  ${p.file}`)]);
    return 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof IssueError && e.maybeCreated) {
      ui.fail(`gh did not confirm the issue: ${message}`);
      ui.outro('It may have been filed. Look before trying again:', [`${ISSUES_URL}?q=is%3Aissue+author%3A%40me`]);
      return 1;
    }
    // The yes above was to publish this report; the form is the same report, still to be submitted by hand.
    return viaLink(true, `GitHub CLI could not file the issue (${message}); nothing was created. The filled-in issue form is next.`);
  }
}

async function openInBrowser(url: string, platform: NodeJS.Platform, exec: ExecFn): Promise<boolean> {
  const opener = platform === 'darwin' ? 'open' : platform === 'linux' ? 'xdg-open' : null;
  if (!opener) return false;
  try {
    await exec(opener, [url], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}
