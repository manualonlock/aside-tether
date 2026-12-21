/**
 * Bug reports: `aside-tether bug` and the phone's "Report a bug" build the same GitHub issue from a
 * description, facts about this install and the bridge's recent log lines.
 *
 * Everything in a report is public once filed, so it is redacted here (pairing token, hosts, home
 * directory, e-mail addresses) and shown in full before anything is sent. With a signed-in `gh` the
 * issue is created through the "Bug report" issue form; otherwise the report is handed over as a link
 * to that form with its fields filled in, and the user submits it in the browser.
 *
 * Pictures (screenshots) can go with a report. Nothing in a picture can be removed here, so they are
 * only ever the ones the user picked. `gh` attaches them after the issue is filed, where it can (see
 * `ghAttachSupport`); where it cannot, the user adds them on GitHub by hand.
 */
import { randomBytes } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { arch, homedir, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BugReportClient, BugReportFiled, BugReportPreview } from '@aside-tether/protocol';
import type { ExecFn } from './pairing.ts';

export const ISSUE_REPO = 'manualonlock/aside-tether';
/** `.github/ISSUE_TEMPLATE/<file>`: the form a link fills in. */
export const ISSUE_TEMPLATE_FILE = 'bug_report.yml';
/** The `name:` of that form: `createIssue` takes its labels from it. */
export const ISSUE_TEMPLATE_NAME = 'Bug report';
export const ISSUES_URL = `https://github.com/${ISSUE_REPO}/issues`;

/** GitHub answers 414 a little above 8 KB; browsers and proxies in between take less. */
export const MAX_ISSUE_URL_CHARS = 6000;
export const MAX_DESCRIPTION_CHARS = 4000;
export const MAX_TITLE_CHARS = 100;
/** Log lines kept per source, after the periodic stream numbers are thinned out. */
export const MAX_LOG_LINES = 100;
/** Lines of the service's stderr file (crashes, stack traces) that go in next to the bridge's own lines. */
export const MAX_ERROR_LOG_LINES = 30;
const MAX_LOG_LINE_CHARS = 300;
/** Bytes read from the end of a log file. */
const LOG_TAIL_BYTES = 64 * 1024;

export interface RedactOptions {
  homeDir?: string;
  /** Values that must never leave this Mac as they are (the pairing token). */
  secrets?: string[];
}

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/i;
/** Last labels of the file names a bridge logs: `bridge.log` and `config.json` are not host names. */
const FILE_EXTENSIONS = new Set(
  'js mjs cjs ts tsx json ndjson log pid db bad tmp png jpg jpeg webp gif svg html css md yml yaml txt sh plist lock map wasm woff2 mp4 pdf zip sock sqlite'.split(' '),
);

/**
 * Removes what a public issue must not carry. Hosts go, loopback ones stay (they say which local
 * port something used); a URL's path and query go with its host, since they name the page a user had open.
 * A host name written without a scheme goes too (`ENOTFOUND intranet.corp.example`); names with a capital
 * are left, since that is how code reads in an error (`Target.closeTarget`).
 */
export function redact(text: string, opts: RedactOptions = {}): string {
  // URLs first: what the later rules put in place of a value must not end up glued to a host.
  let out = text.replace(/\b([a-z][a-z0-9+.-]*):\/\/([^\s/?#'"`()<>]+)([^\s'"`()<>]*)/gi, (_all, scheme: string, authority: string, rest: string) => {
    const host = authority.replace(/^[^@]*@/, '').replace(/:\d+$/, '');
    if (!LOOPBACK.test(host)) return `${scheme}://<host>`;
    return `${scheme}://${authority.replace(/^[^@]*@/, '')}${rest.replace(/[?#].*$/, '')}`;
  });
  for (const secret of opts.secrets ?? []) {
    if (secret.length >= 6) out = out.split(secret).join('<token>');
  }
  out = out
    .replace(/\b(token|access_token|key|secret|password|passwd|pwd)=[^\s&#'"`)]+/gi, '$1=<redacted>')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/g, '$1 <redacted>')
    // A routine's name and the reason it was paused are the user's own words and the agent's answer.
    .replace(/\broutine ".*": (?=could not stop the run|run did not start|Paused after)/g, 'routine "<name>": ')
    .replace(/\b(Paused after \d+ failed runs): .*/g, '$1: <reason left out>')
    // An alphabetic last label: `werift@0.19.1` is a package, not an address.
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)*\.[a-z]{2,}\b/gi, '<email>')
    .replace(/\b[\w-]+(\.[\w-]+)*\.ts\.net\b/gi, '<tailnet-host>')
    // Tailscale's CGNAT range, 100.64.0.0/10.
    .replace(/\b100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g, '<tailnet-ip>')
    // Private IPv4 ranges. Not every dotted number: `Chrome/131.0.0.0` is a version.
    .replace(/(?<![\d.])(?:10\.\d{1,3}|192\.168|169\.254|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?!\.?\d)/g, '<lan-ip>')
    .replace(/\b([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '$1…')
    .replace(/(?<![\w.@/-])(?:[a-z0-9-]+\.)+([a-z]{2,24})(?![\w-])/g, (host: string, last: string) => (FILE_EXTENSIONS.has(last) ? host : '<host>'));
  const home = opts.homeDir;
  if (home && home.length > 1) out = out.split(home).join('~');
  return out.replace(/(\/(?:Users|home)\/)[^/\s'"`]+/g, '$1<user>');
}

/** The stream numbers the bridge logs every few seconds, by viewer ("html phone 1"). */
const STAT = /\b((?:html|video) phone \d+): .*kbit\/s/;
const statOf = (line: string): string | null => STAT.exec(line)?.[1] ?? null;

/**
 * Before a stream sample is added: drop the same viewer's older sample when only samples stand
 * between the two. One sample per viewer stays before each event, enough to see "0 fps, 40 dropped",
 * and hours of steady streaming do not push the events out.
 */
function dropOlderSample(lines: string[], viewer: string): void {
  for (let i = lines.length - 1; i >= 0; i--) {
    const other = statOf(lines[i]!);
    if (other === null) return;
    if (other === viewer) return void lines.splice(i, 1);
  }
}

const withoutTime = (line: string): string => line.replace(/^\[[^\]]*\]\s*/, '');

/**
 * The last lines worth reading of a log, at most `max`: stream samples thinned to the latest one
 * before each event, and a line that repeats is shown once with its count.
 */
export function usefulLogLines(lines: string[], max = MAX_LOG_LINES): string[] {
  const kept: string[] = [];
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (line === '') continue;
    const viewer = statOf(line);
    if (viewer !== null) dropOlderSample(kept, viewer);
    kept.push(line);
  }
  const out: { line: string; times: number }[] = [];
  for (const line of kept) {
    const last = out[out.length - 1];
    if (last && statOf(line) === null && withoutTime(last.line) === withoutTime(line)) last.times++;
    else out.push({ line, times: 1 });
  }
  return out.slice(-max).map((e) => (e.times > 1 ? `${e.line} (×${e.times})` : e.line));
}

/** The end of a text file, as lines. A first line cut by the byte window is dropped. Never throws. */
export function tailFile(path: string, maxBytes = LOG_TAIL_BYTES): string[] {
  try {
    const { size } = statSync(path);
    if (size === 0) return [];
    const length = Math.min(size, maxBytes);
    const buf = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buf, 0, length, size - length);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n');
    if (length < size) lines.shift();
    return lines;
  } catch {
    return [];
  }
}

/** The bridge's own recent log lines, kept in memory: a foreground bridge has no log file. */
export class LogRing {
  private lines: string[] = [];
  private readonly max: number;

  constructor(max = 400) {
    this.max = max;
  }

  push(line: string): void {
    // Stream samples come every few seconds: kept as they are, they alone would fill the ring.
    const viewer = statOf(line);
    if (viewer !== null) dropOlderSample(this.lines, viewer);
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.splice(0, this.lines.length - this.max);
  }

  recent(): string[] {
    return [...this.lines];
  }
}

/** A point in time as log sections name it: UTC, to the second. */
export const utcStamp = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** The heading of the running bridge's own lines: they carry UTC dates, and the reader sees how old the newest is. */
export const ringSource = (name: string, builtAt: number): string => `${name}, times in UTC, report built ${utcStamp(builtAt)}`;

export interface LogSection {
  /** Where the lines come from, as the report names it. */
  source: string;
  lines: string[];
}

/**
 * The log files of a bridge in `stateDir`, newest lines last. `errors`: only the service's stderr
 * file, which holds what the bridge's own lines never do (a crash and its stack trace, also of the
 * run before a restart). It comes last, so a link that has to drop lines drops it last.
 */
export function readLogFiles(stateDir: string, which: 'all' | 'errors' = 'all'): LogSection[] {
  const sections: LogSection[] = [];
  // `logs/` is where the login service writes; a bridge kept alive by hand often logs next to it.
  const files = [
    { name: 'logs/bridge.log', errors: false },
    { name: 'bridge.log', errors: false },
    { name: 'logs/bridge.err.log', errors: true },
  ];
  for (const { name, errors } of files) {
    if (which === 'errors' && !errors) continue;
    const path = join(stateDir, name);
    let written: number;
    try {
      written = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    // Of a stdout file only the bridge's own lines: a script that restarts the bridge may write there too.
    const own = errors ? tailFile(path) : tailFile(path).filter((l) => l.startsWith('[aside-tether '));
    const lines = usefulLogLines(own, errors ? MAX_ERROR_LOG_LINES : MAX_LOG_LINES);
    // The file's lines carry a time of day only.
    if (lines.length > 0) sections.push({ source: `${name}, last written ${utcStamp(written)}${errors ? '' : ', times in UTC without dates'}`, lines });
  }
  return sections;
}

/** What the phone says about itself. Every value is free text from a paired client: it is cut and redacted. */
export type ClientFacts = BugReportClient;

export interface EnvironmentFacts {
  version: string;
  os: string;
  node: string;
  /** How the bridge gets its frames and drives the browser, e.g. "driver=repl, frames=repl, html on". */
  setup?: string;
  /** "running" / "not running" / "not installed". */
  tailscale?: string;
  /** "service" (launchd) or "foreground". */
  runsAs?: string;
}

export interface ReportInput {
  description: string;
  steps?: string;
  environment: EnvironmentFacts;
  client?: ClientFacts;
  logs?: LogSection[];
  /** "aside-tether bug" or "the phone app". */
  filedFrom: string;
  redact?: RedactOptions;
}

export interface BugReport {
  title: string;
  /** The form's fields, by the ids of `.github/ISSUE_TEMPLATE/bug_report.yml`. */
  fields: { 'what-happened': string; steps: string; version: string; environment: string; logs: string };
  /** The issue body as GitHub renders a submitted form: one `### <label>` per field. */
  body: string;
}

const oneLine = (s: string): string => s.replace(/\s+/g, ' ').trim();

function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = max;
  // Never half of a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** The first sentence or line of the description, as the issue title. */
export function titleFrom(description: string): string {
  const first = oneLine(description.split('\n').find((l) => l.trim() !== '') ?? '');
  const sentence = /^(.{12,}?[.!?])\s/.exec(`${first} `)?.[1] ?? first;
  return cut(sentence.replace(/[.!?]+$/, ''), MAX_TITLE_CHARS) || 'Bug report';
}

export function describeOs(platform: NodeJS.Platform = process.platform, productVersion?: string): string {
  const name = platform === 'darwin' ? 'macOS' : platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : platform;
  return `${name} ${productVersion || release()} (${arch()})`;
}

/** The OS line of a report; on a Mac with the product version (`sw_vers`), which the kernel release does not say. */
export async function osFacts(exec: ExecFn, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (platform !== 'darwin') return describeOs(platform);
  try {
    const { stdout } = await exec('sw_vers', ['-productVersion'], { timeout: 3000 });
    return describeOs(platform, stdout.trim() || undefined);
  } catch {
    return describeOs(platform);
  }
}

/** How a bridge is set up, in one line. No token, no profile, no host. */
export function describeSetup(cfg: { driver?: string; frames?: string; maxFps?: number; h264?: boolean; rtc?: boolean; dom?: boolean; port?: number }): string {
  return [
    cfg.driver && `driver=${cfg.driver}`,
    cfg.frames && `frames=${cfg.frames}`,
    cfg.maxFps !== undefined && `max ${cfg.maxFps} fps`,
    cfg.h264 !== undefined && `h264 ${cfg.h264 ? 'on' : 'off'}`,
    cfg.rtc !== undefined && `rtc ${cfg.rtc ? 'on' : 'off'}`,
    cfg.dom !== undefined && `html ${cfg.dom ? 'on' : 'off'}`,
    cfg.port !== undefined && `port ${cfg.port}`,
  ]
    .filter(Boolean)
    .join(', ');
}

export function buildReport(input: ReportInput): BugReport {
  const clean = (s: string): string => redact(s, input.redact);
  // Redacted before it is cut, here and below: half a token at a cut would match no rule.
  const description = cut(clean(input.description.trim()), MAX_DESCRIPTION_CHARS);
  const steps = cut(clean((input.steps ?? '').trim()), MAX_DESCRIPTION_CHARS);
  const env = input.environment;
  const envLines: (string | false | undefined)[] = [
    `- OS: ${env.os}`,
    `- Node.js: ${env.node}`,
    env.setup && `- Bridge: ${env.setup}`,
    env.runsAs && `- Runs as: ${env.runsAs}`,
    env.tailscale && `- Tailscale: ${env.tailscale}`,
  ];
  const c = input.client;
  if (c) {
    const fact = (label: string, value: string | undefined): string | false => !!value && oneLine(value) !== '' && `- ${label}: ${cut(clean(oneLine(value)), 240)}`;
    envLines.push(
      fact('Phone browser', c.userAgent),
      fact('Phone screen', c.screen),
      fact('Opened as', c.display),
      fact('Connection', c.connection),
      fact('Driver', c.driver),
      fact('View', c.view),
      fact('Video', c.video),
    );
  }
  envLines.push(`- Filed from: ${input.filedFrom}`);
  const environment = clean(envLines.filter(Boolean).join('\n'));
  const logs = (
    (input.logs ?? [])
      .filter((s) => s.lines.length > 0)
      .map((s) => `# ${s.source}\n${s.lines.map((l) => cut(clean(l), MAX_LOG_LINE_CHARS)).join('\n')}`)
      .join('\n\n')
  );
  const fields = { 'what-happened': description, steps, version: clean(env.version), environment, logs };
  return { title: titleFrom(description), fields, body: renderBody(fields) };
}

/** The same sections, in the same order, as the issue form renders them. */
function renderBody(fields: BugReport['fields']): string {
  const section = (label: string, value: string): string => `### ${label}\n\n${value || '_No response_'}`;
  // A fence longer than any run of backticks in the log, so a log line cannot close it.
  const fence = '`'.repeat(Math.max(3, ...Array.from(fields.logs.matchAll(/`+/g), (m) => m[0].length + 1)));
  return [
    section('What happened', fields['what-happened']),
    section('Steps to reproduce', fields.steps),
    section('Version', fields.version),
    section('Environment', fields.environment),
    section('Logs', fields.logs ? `${fence}shell\n${fields.logs}\n${fence}` : ''),
  ].join('\n\n');
}

export interface IssueLink {
  url: string;
  /** The report did not fit in the link in full: the form opens with less than the report holds. */
  shortened: boolean;
}

const LINK_CUT_NOTE = '[cut to fit in the link]';

/**
 * A link that opens the issue form with every field filled in. Whoever opens it reviews the text and
 * submits it under their own GitHub account. A link has a length limit, so a long report gives way:
 * the oldest log lines first, then the end of the steps, then the end of the description.
 */
export function issueLink(report: BugReport, maxChars = MAX_ISSUE_URL_CHARS): IssueLink {
  const fields = { ...report.fields };
  const build = (): string => {
    const params = new URLSearchParams({ template: ISSUE_TEMPLATE_FILE, title: report.title });
    for (const [id, value] of Object.entries(fields)) if (value) params.set(id, value);
    return `${ISSUES_URL}/new?${params.toString()}`;
  };
  let url = build();
  let lines = fields.logs.split('\n');
  while (url.length > maxChars && lines.length > 0) {
    // Oldest lines first; the newest are the ones around the bug.
    lines = lines.slice(Math.max(1, Math.ceil(lines.length / 4)));
    fields.logs = lines.length > 0 ? `[older lines left out]\n${lines.join('\n')}` : '';
    url = build();
  }
  // Encoded, a character takes up to nine in the link (Cyrillic, emoji), so the texts can be too long alone.
  for (const [id, least] of [['steps', 0], ['what-happened', 80]] as const) {
    let keep = report.fields[id].length;
    while (url.length > maxChars && keep > least) {
      keep = Math.max(least, Math.floor(keep * 0.75));
      fields[id] = keep > 0 ? `${cut(report.fields[id], keep)}\n${LINK_CUT_NOTE}` : '';
      url = build();
    }
  }
  return { url, shortened: Object.entries(report.fields).some(([id, value]) => fields[id as keyof typeof fields] !== value) };
}

const GH_TIMEOUT_MS = 20_000;

/** The github.com login `gh` is signed in with, or null (no `gh`, signed out, or github.com unreachable). */
export async function ghLogin(exec: ExecFn): Promise<string | null> {
  try {
    const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', 'user', '--jq', '.login'], { timeout: GH_TIMEOUT_MS });
    const login = stdout.trim();
    return /^[A-Za-z0-9-]{1,39}$/.test(login) ? login : null;
  } catch {
    return null;
  }
}

/** Pictures per report, and GitHub's own limit for one picture in an issue. */
export const MAX_ATTACHMENTS = 4;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** The first `gh` with `--attach`. */
const GH_ATTACH_VERSION = [2, 99] as const;
/** Uploading pictures takes longer than an API call: two minutes, and a minute a picture past the second. */
const attachTimeoutMs = (files: number): number => Math.max(120_000, files * 60_000);

/**
 * What went wrong with a `gh` call, in one line for the user: the first line `gh` printed. A call that
 * was stopped at its timeout, or that printed nothing, has only Node's "Command failed: gh <every
 * argument>" to show, which is never shown.
 */
function ghError(e: unknown, timedOut: string): string {
  const err = e as { stderr?: string; message?: string; killed?: boolean };
  if (err.killed) return timedOut;
  const said = (err.stderr || '').split('\n').find((l) => l.trim() !== '');
  if (said) return oneLine(said);
  const message = err.message ?? String(e);
  return /^Command failed:/.test(message) ? 'gh failed' : oneLine(message.split('\n').find((l) => l.trim() !== '') ?? 'gh failed');
}

export type ImageKind = 'png' | 'jpg' | 'gif' | 'webp';

/** The picture format its first bytes say, whatever the file is called: only these are attached. */
export function imageKind(data: Uint8Array): ImageKind | null {
  const starts = (bytes: number[], at = 0): boolean => bytes.every((b, i) => data[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'png';
  if (starts([0xff, 0xd8, 0xff])) return 'jpg';
  if (starts([0x47, 0x49, 0x46, 0x38]) && (data[4] === 0x37 || data[4] === 0x39) && data[5] === 0x61) return 'gif';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'webp';
  return null;
}

/** A picture that cannot go in a report. `gone`: its report is no longer waiting. */
export class AttachmentError extends Error {
  readonly gone: boolean;
  constructor(message: string, gone = false) {
    super(message);
    this.gone = gone;
  }
}

/** Refuses what GitHub would refuse anyway, before anything is uploaded. */
export function checkAttachment(data: Uint8Array): ImageKind {
  if (data.length > MAX_ATTACHMENT_BYTES) throw new AttachmentError('A picture can be 10 MB at most.');
  const kind = imageKind(data);
  if (!kind) throw new AttachmentError('Only PNG, JPEG, GIF and WebP pictures can be attached.');
  return kind;
}

/**
 * Writes a picture into `dir` under a name of ours: the name it had on the phone or the Mac is not
 * published, and a `#` in a path would be read by `gh` as the start of its alt text.
 */
export function stageAttachment(dir: string, index: number, data: Uint8Array): string {
  const kind = checkAttachment(data);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `screenshot-${index + 1}.${kind}`);
  writeFileSync(path, data, { mode: 0o600 });
  return path;
}

/**
 * Can `gh` attach pictures to an issue here? Only `gh` 2.99 or newer has `--attach`, and GitHub takes
 * the upload only from accounts with push access to the repository. Otherwise: why not, in words for the user.
 */
export async function ghAttachSupport(exec: ExecFn): Promise<{ ok: true } | { ok: false; why: string }> {
  try {
    // Push access first: without it no version of `gh` can attach, and "update gh" would send the user nowhere.
    const push = (await exec('gh', ['api', '--hostname', 'github.com', `repos/${ISSUE_REPO}`, '--jq', '.permissions.push'], { timeout: GH_TIMEOUT_MS })).stdout.trim();
    if (push !== 'true') return { ok: false, why: 'GitHub lets the GitHub CLI attach files only for accounts with push access to the repository' };
    const version = /gh version (\d+)\.(\d+)/.exec((await exec('gh', ['--version'], { timeout: GH_TIMEOUT_MS })).stdout);
    if (!version) return { ok: false, why: 'the GitHub CLI did not say its version' };
    const [major, minor] = [Number(version[1]), Number(version[2])];
    if (major < GH_ATTACH_VERSION[0] || (major === GH_ATTACH_VERSION[0] && minor < GH_ATTACH_VERSION[1])) {
      return { ok: false, why: `GitHub CLI ${major}.${minor} cannot attach files; update it to 2.99 or newer (brew upgrade gh)` };
    }
    return { ok: true };
  } catch {
    return { ok: false, why: 'the GitHub CLI did not answer' };
  }
}

/**
 * Adds the pictures to a filed issue as one comment (`gh issue comment --attach`). The issue is filed
 * first and stays whatever happens here, so a picture that does not upload costs only the picture.
 */
export async function attachToIssue(issue: CreatedIssue, files: string[], exec: ExecFn): Promise<void> {
  const args = ['issue', 'comment', String(issue.number), '--repo', `github.com/${ISSUE_REPO}`, '--body', files.length === 1 ? 'Screenshot from the reporter:' : 'Screenshots from the reporter:'];
  files.forEach((file, i) => args.push('--attach', `${file}#Screenshot ${i + 1}`));
  const timeout = attachTimeoutMs(files.length);
  try {
    await exec('gh', args, { timeout });
  } catch (e) {
    throw new Error(ghError(e, `the upload took longer than ${timeout / 60_000} minutes`));
  }
}

export type CreatedIssue = BugReportFiled;

/** `createIssue` failed. `maybeCreated`: the request may have reached GitHub, so look before filing again. */
export class IssueError extends Error {
  readonly maybeCreated: boolean;
  constructor(message: string, maybeCreated: boolean) {
    super(message);
    this.maybeCreated = maybeCreated;
  }
}

const createIssueMutation = (withForm: boolean): string =>
  `mutation($repo:ID!,${withForm ? '$template:String!,' : ''}$title:String!,$body:String!){createIssue(input:{repositoryId:$repo,${withForm ? 'issueTemplate:$template,' : ''}title:$title,body:$body}){issue{url number}}}`;

/**
 * Files the report with `gh` as the signed-in user. Through the issue form's name, so the form's labels
 * are applied for every reporter (`gh issue create --label` needs triage rights on the repository). If
 * GitHub refuses that, once more without the form: the same issue, without the label.
 * Title and body travel in files: no shell and no argument parser ever reads their text.
 */
export async function createIssue(report: BugReport, exec: ExecFn, tmpRoot: string = tmpdir()): Promise<CreatedIssue> {
  const firstLine = (e: unknown): string => ghError(e, 'gh did not answer in time');
  let repoId: string;
  try {
    repoId = (await exec('gh', ['api', '--hostname', 'github.com', `repos/${ISSUE_REPO}`, '--jq', '.node_id'], { timeout: GH_TIMEOUT_MS })).stdout.trim();
  } catch (e) {
    throw new IssueError(firstLine(e), false);
  }
  if (!repoId) throw new IssueError(`gh did not find ${ISSUE_REPO}`, false);

  const dir = mkdtempSync(join(tmpRoot, 'aside-tether-bug-'));
  try {
    const titleFile = join(dir, 'title');
    const bodyFile = join(dir, 'body');
    writeFileSync(titleFile, report.title, { mode: 0o600 });
    writeFileSync(bodyFile, report.body, { mode: 0o600 });
    const attempt = async (withForm: boolean): Promise<CreatedIssue> => {
      const args = ['api', '--hostname', 'github.com', 'graphql', '-f', `repo=${repoId}`];
      if (withForm) args.push('-f', `template=${ISSUE_TEMPLATE_NAME}`);
      args.push('-F', `title=@${titleFile}`, '-F', `body=@${bodyFile}`, '-f', `query=${createIssueMutation(withForm)}`);
      let stdout: string;
      try {
        ({ stdout } = await exec('gh', args, { timeout: GH_TIMEOUT_MS }));
      } catch (e) {
        // GitHub said no (gh exits 1 and prints the answer): nothing was created.
        const err = e as { stdout?: string; stderr?: string };
        const refusal = parseCreateIssue(err.stdout ?? '').error ?? (/\(HTTP 4\d\d\)/.test(err.stderr ?? '') ? firstLine(e) : undefined);
        // Anything else (a timeout, a lost connection): the request may have arrived.
        throw new IssueError(refusal ?? firstLine(e), refusal === undefined);
      }
      const parsed = parseCreateIssue(stdout);
      if (parsed.issue) return parsed.issue;
      throw new IssueError(parsed.error ?? 'GitHub did not answer with the new issue', !parsed.error);
    };
    try {
      return await attempt(true);
    } catch (e) {
      if (!(e instanceof IssueError) || e.maybeCreated) throw e;
      return await attempt(false);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseCreateIssue(stdout: string): { issue?: CreatedIssue; error?: string } {
  let data: { data?: { createIssue?: { issue?: { url?: unknown; number?: unknown } } | null }; errors?: { message?: unknown }[]; message?: unknown };
  try {
    data = JSON.parse(stdout);
  } catch {
    return {};
  }
  const issue = data.data?.createIssue?.issue;
  if (issue && typeof issue.url === 'string' && typeof issue.number === 'number' && issue.url.startsWith(`${ISSUES_URL}/`)) {
    return { issue: { url: issue.url, number: issue.number } };
  }
  // GraphQL refuses with `errors`; a 401 or 403 (token scope, SSO) answers `{ message }`, as the REST API does.
  const message = data.errors?.find((e) => typeof e.message === 'string')?.message ?? data.message;
  return typeof message === 'string' && message.trim() !== '' ? { error: oneLine(message) } : {};
}

/** A report that was shown and waits for a yes. */
interface Pending {
  report: BugReport;
  at: number;
  /** Set while it is being filed, and after: the same report is never filed twice. */
  result?: Promise<CreatedIssue>;
  /** Pictures may be sent for it (`gh` can attach them). */
  attachable: boolean;
  /** Where its pictures wait, and their paths by index. */
  dir?: string;
  files: (string | undefined)[];
}

export type PreparedReport = BugReportPreview;

export interface BugReportDeps {
  version: string;
  stateDir?: string;
  homeDir?: string;
  secrets?: string[];
  exec: ExecFn;
  /** The running bridge's own log lines. */
  ring?: LogRing;
  /** Facts about the bridge that only the caller knows (`setup`, `runsAs`, `tailscale`, the OS version). */
  environment?: () => Promise<Partial<EnvironmentFacts>>;
  now?: () => number;
  /** Where pictures wait for their report (tests). */
  tmpRoot?: string;
}

export interface PrepareRequest {
  description: string;
  steps?: string;
  includeLogs: boolean;
  client?: ClientFacts;
  filedFrom: string;
  /** How many pictures are to follow. */
  attachments?: number;
}

const PENDING_TTL_MS = 15 * 60_000;
/** Said for a report that waited too long, and for one a restarted bridge no longer knows. */
const EXPIRED = 'This report has expired. Go back and tap Preview again.';
const MAX_PENDING = 8;

/**
 * Two steps, so that nothing is posted that was not shown first: `prepare` builds the report and keeps
 * it under an id, `submit` files exactly that text.
 */
export class BugReports {
  private readonly deps: BugReportDeps;
  private readonly pending = new Map<string, Pending>();

  constructor(deps: BugReportDeps) {
    this.deps = deps;
  }

  /** Forgets a report, and deletes the pictures that waited with it. */
  private drop(id: string): void {
    const p = this.pending.get(id);
    this.pending.delete(id);
    if (p?.dir) rmSync(p.dir, { recursive: true, force: true });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  async prepare(req: PrepareRequest): Promise<PreparedReport> {
    const description = req.description.trim();
    if (!description) throw new Error('Describe what went wrong first.');
    const homeDir = this.deps.homeDir ?? homedir();
    const [extra, login] = await Promise.all([this.deps.environment?.().catch(() => ({})) ?? {}, ghLogin(this.deps.exec)]);
    const wantsPictures = (req.attachments ?? 0) > 0;
    const attach = !wantsPictures ? null : login ? await ghAttachSupport(this.deps.exec) : { ok: false as const, why: 'the laptop has no signed-in GitHub CLI' };
    const now = this.now();
    const logs: LogSection[] = [];
    if (req.includeLogs) {
      const ring = usefulLogLines(this.deps.ring?.recent() ?? []);
      if (ring.length > 0) logs.push({ source: ringSource('bridge (this run)', now), lines: ring });
      // The service's stdout file holds the same lines as the ring; its stderr file holds what the ring never does.
      if (this.deps.stateDir) logs.push(...readLogFiles(this.deps.stateDir, ring.length > 0 ? 'errors' : 'all'));
    }
    const report = buildReport({
      description,
      steps: req.steps,
      environment: { version: this.deps.version, os: describeOs(), node: process.versions.node, ...extra },
      client: req.client,
      logs,
      filedFrom: req.filedFrom,
      redact: { homeDir, secrets: this.deps.secrets },
    });
    const link = issueLink(report);
    const id = randomBytes(12).toString('hex');
    for (const [key, p] of this.pending) if (now - p.at > PENDING_TTL_MS) this.drop(key);
    while (this.pending.size >= MAX_PENDING) this.drop(this.pending.keys().next().value!);
    this.pending.set(id, { report, at: now, attachable: attach?.ok === true, files: [] });
    return {
      id,
      title: report.title,
      body: report.body,
      via: login ? 'gh' : 'link',
      ...(login ? { login } : {}),
      url: link.url,
      shortened: link.shortened,
      ...(attach ? { attachable: attach.ok, ...(attach.ok ? {} : { attachWhy: attach.why }) } : {}),
    };
  }

  /**
   * Keeps picture number `index` for the report `id` until it is filed. Sent twice, the later one
   * replaces the earlier: a phone that retries an upload does not double it.
   */
  addAttachment(id: string, index: number, data: Uint8Array): void {
    const p = this.pending.get(id);
    if (!p || this.now() - p.at > PENDING_TTL_MS) {
      this.drop(id);
      throw new AttachmentError(EXPIRED, true);
    }
    // Being filed, or filed: a phone that lost the answer sends everything again, and `submit` answers it as before.
    if (p.result) return;
    if (!p.attachable) throw new AttachmentError('Pictures cannot be attached to this report.');
    if (!Number.isInteger(index) || index < 0 || index >= MAX_ATTACHMENTS) throw new AttachmentError(`A report takes ${MAX_ATTACHMENTS} pictures at most.`);
    checkAttachment(data);
    p.dir ??= mkdtempSync(join(this.deps.tmpRoot ?? tmpdir(), 'aside-tether-bug-files-'));
    if (p.files[index]) rmSync(p.files[index], { force: true });
    p.files[index] = stageAttachment(p.dir, index, data);
  }

  /** Files the report `prepare` returned under `id`. Asked twice, it answers with the same issue. */
  submit(id: string): Promise<CreatedIssue> {
    const p = this.pending.get(id);
    // Asked again about a report that was sent: the same answer, however late.
    if (p?.result) return p.result;
    if (!p || this.now() - p.at > PENDING_TTL_MS) {
      this.drop(id);
      return Promise.reject(new IssueError(EXPIRED, false));
    }
    if (!p.result) {
      p.result = createIssue(p.report, this.deps.exec).then(async (issue) => {
        const files = p.files.filter((f): f is string => !!f);
        if (files.length === 0) return issue;
        try {
          await attachToIssue(issue, files, this.deps.exec);
          return { ...issue, attached: files.length };
        } catch (e) {
          // The issue is there; only its pictures are not.
          return { ...issue, attachError: (e as Error).message };
        } finally {
          if (p.dir) rmSync(p.dir, { recursive: true, force: true });
          p.dir = undefined;
          p.files = [];
        }
      });
      // A refusal that created nothing may be tried again; anything else stays answered as it was.
      p.result.catch((e) => {
        if (e instanceof IssueError && !e.maybeCreated) p.result = undefined;
      });
    }
    return p.result;
  }
}
