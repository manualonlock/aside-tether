import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const BUMP_RANK = { none: 0, patch: 1, minor: 2, major: 3 };

/**
 * Parse a Conventional Commit subject + body and return its bump level and metadata.
 * @param {{ hash: string, subject: string, body: string }} commit
 */
export function parseConventionalCommit(commit) {
  const subject = (commit.subject ?? '').trim();
  const body = (commit.body ?? '').trim();

  const match = subject.match(/^([a-z]+)(?:\(([^)]+)\))?(!)?:\s+(.+)$/i);
  const type = match ? match[1].toLowerCase() : null;
  const scope = match?.[2] ?? null;
  const bang = Boolean(match?.[3]);
  const description = match ? match[4].trim() : subject;

  const hasBreakingFooter = /^BREAKING[ -]CHANGE:\s*/m.test(body);
  const breaking = bang || hasBreakingFooter;

  let bump = 'none';
  if (breaking) {
    bump = 'major';
  } else if (type === 'feat') {
    bump = 'minor';
  } else if (type === 'fix' || type === 'perf' || type === 'revert') {
    bump = 'patch';
  }

  return {
    hash: commit.hash,
    subject,
    body,
    type,
    scope,
    description,
    breaking,
    bump,
  };
}

/**
 * Bump a semver string (X.Y.Z) by major/minor/patch.
 */
export function bumpSemver(version, bump) {
  const clean = version.replace(/^v/, '');
  const parts = clean.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  const [major, minor, patch] = parts;
  if (bump === 'major') return `${major + 1}.0.0`;
  if (bump === 'minor') return `${major}.${minor + 1}.0`;
  if (bump === 'patch') return `${major}.${minor}.${patch + 1}`;
  return clean;
}

export function compareSemver(a, b) {
  const pa = a.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10));
  const pb = b.replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/**
 * Determine the next release from a base version and a list of commits.
 */
export function planRelease(baseVersion, commits) {
  const parsed = commits
    .filter((c) => !/^Release v\d+\.\d+\.\d+/i.test((c.subject ?? '').trim()))
    .filter((c) => !/^Merge (pull request|branch) /i.test((c.subject ?? '').trim()))
    .map(parseConventionalCommit);

  let highestBump = 'none';
  for (const c of parsed) {
    if (BUMP_RANK[c.bump] > BUMP_RANK[highestBump]) {
      highestBump = c.bump;
    }
  }

  if (highestBump === 'none') {
    return {
      shouldRelease: false,
      bump: 'none',
      version: baseVersion.replace(/^v/, ''),
      tag: `v${baseVersion.replace(/^v/, '')}`,
      notes: '',
    };
  }

  const nextVersion = bumpSemver(baseVersion, highestBump);
  const notes = formatReleaseNotes(parsed);

  return {
    shouldRelease: true,
    bump: highestBump,
    version: nextVersion,
    tag: `v${nextVersion}`,
    notes,
  };
}

export function formatReleaseNotes(parsedCommits) {
  const breaking = [];
  const features = [];
  const fixes = [];
  const other = [];

  for (const c of parsedCommits) {
    const scopePrefix = c.scope ? `**${c.scope}:** ` : '';
    const shortHash = c.hash ? ` (${c.hash.slice(0, 7)})` : '';
    const line = `- ${scopePrefix}${c.description}${shortHash}`;
    if (c.breaking) {
      breaking.push(line);
    } else if (c.type === 'feat') {
      features.push(line);
    } else if (c.type === 'fix' || c.type === 'perf' || c.type === 'revert') {
      fixes.push(line);
    } else {
      other.push(line);
    }
  }

  const sections = [];
  if (breaking.length) sections.push(`### Breaking Changes\n\n${breaking.join('\n')}`);
  if (features.length) sections.push(`### Features\n\n${features.join('\n')}`);
  if (fixes.length) sections.push(`### Fixes\n\n${fixes.join('\n')}`);
  if (other.length) sections.push(`### Other Changes\n\n${other.join('\n')}`);

  return sections.join('\n\n') || 'Maintenance release.';
}

function git(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function findLastReleaseTag() {
  try {
    return git(['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*', 'HEAD']);
  } catch {
    return null;
  }
}

function readCommitsSince(tag) {
  const range = tag ? `${tag}..HEAD` : 'HEAD';
  const raw = git(['log', range, '--format=%H%x1f%s%x1f%b%x1e']);
  if (!raw) return [];
  return raw
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [hash = '', subject = '', body = ''] = entry.split('\x1f');
      return { hash: hash.trim(), subject: subject.trim(), body: body.trim() };
    });
}

function main() {
  const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8'));
  const pkgVersion = pkg.version;
  const lastTag = findLastReleaseTag();
  const baseVersion =
    lastTag && compareSemver(lastTag, pkgVersion) > 0 ? lastTag.replace(/^v/, '') : pkgVersion;

  const commits = readCommitsSince(lastTag);
  const plan = planRelease(baseVersion, commits);

  const notesPath =
    process.env.RELEASE_NOTES_PATH ||
    join(process.env.RUNNER_TEMP || tmpdir(), 'aside-tether-release-notes.md');
  if (plan.shouldRelease) {
    writeFileSync(notesPath, `${plan.notes}\n`, 'utf8');
  }

  if (process.env.GITHUB_OUTPUT) {
    const lines = [
      `should_release=${plan.shouldRelease}`,
      `bump=${plan.bump}`,
      `version=${plan.version}`,
      `tag=${plan.tag}`,
      `last_tag=${lastTag ?? ''}`,
      `notes_file=${notesPath}`,
    ];
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`, 'utf8');
  }

  console.log(
    JSON.stringify(
      {
        lastTag,
        baseVersion,
        commitCount: commits.length,
        shouldRelease: plan.shouldRelease,
        bump: plan.bump,
        version: plan.version,
        tag: plan.tag,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
