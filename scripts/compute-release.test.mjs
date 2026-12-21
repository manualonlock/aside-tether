import assert from 'node:assert/strict';
import test from 'node:test';
import { bumpSemver, parseConventionalCommit, planRelease } from './compute-release.mjs';

test('parseConventionalCommit classifies fix, feat, breaking, and non-releasing commits', () => {
  assert.equal(parseConventionalCommit({ hash: '1111111', subject: 'fix: handle disconnect', body: '' }).bump, 'patch');
  assert.equal(parseConventionalCommit({ hash: '2222222', subject: 'perf(stream): avoid copy', body: '' }).bump, 'patch');
  assert.equal(parseConventionalCommit({ hash: '3333333', subject: 'feat(client): add dark mode', body: '' }).bump, 'minor');
  assert.equal(parseConventionalCommit({ hash: '4444444', subject: 'feat!: drop legacy ws protocol', body: '' }).bump, 'major');
  assert.equal(
    parseConventionalCommit({
      hash: '5555555',
      subject: 'refactor: rewrite config',
      body: 'Details\n\nBREAKING CHANGE: config file moved',
    }).bump,
    'major',
  );
  assert.equal(parseConventionalCommit({ hash: '6666666', subject: 'chore: update docs', body: '' }).bump, 'none');
  assert.equal(parseConventionalCommit({ hash: '7777777', subject: 'ci: add workflow', body: '' }).bump, 'none');
});

test('bumpSemver increments major, minor, and patch correctly', () => {
  assert.equal(bumpSemver('0.7.1', 'patch'), '0.7.2');
  assert.equal(bumpSemver('0.7.1', 'minor'), '0.8.0');
  assert.equal(bumpSemver('0.7.1', 'major'), '1.0.0');
});

test('planRelease skips release when no conventional release commits exist', () => {
  const plan = planRelease('0.7.1', [
    { hash: 'aaaaaaa', subject: 'chore: clean up README', body: '' },
    { hash: 'bbbbbbb', subject: 'docs: add setup note', body: '' },
    { hash: 'ccccccc', subject: 'Merge pull request #12 from user/docs', body: '' },
  ]);
  assert.equal(plan.shouldRelease, false);
  assert.equal(plan.bump, 'none');
});

test('planRelease picks highest bump across commits and formats notes', () => {
  const plan = planRelease('0.7.1', [
    { hash: 'aaaaaaa', subject: 'fix(bridge): reconnect on timeout', body: '' },
    { hash: 'bbbbbbb', subject: 'feat: add bookmarks bar', body: '' },
    { hash: 'ccccccc', subject: 'chore: bump dev dep', body: '' },
  ]);
  assert.equal(plan.shouldRelease, true);
  assert.equal(plan.bump, 'minor');
  assert.equal(plan.version, '0.8.0');
  assert.equal(plan.tag, 'v0.8.0');
  assert.match(plan.notes, /### Features/);
  assert.match(plan.notes, /add bookmarks bar \(bbbbbbb\)/);
  assert.match(plan.notes, /### Fixes/);
  assert.match(plan.notes, /\*\*bridge:\*\* reconnect on timeout \(aaaaaaa\)/);
});
