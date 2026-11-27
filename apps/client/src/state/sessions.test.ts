import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentSessionSummary } from '@aside-tether/protocol';
import { SessionQueries, mergeSessionPage } from './sessions.ts';

const s = (id: string): AgentSessionSummary => ({ id, title: id, status: 'idle', createdAt: '', updatedAt: '' });
const ids = (list: AgentSessionSummary[]) => list.map((x) => x.id);

test('Load more after a newer session arrived appends no card twice', () => {
  // Page one was s30…s1 (newest first); a newer session shifts every row down by one, so the
  // next page (offset 2 here) starts with the last card of page one again.
  const pageOne = [s('s4'), s('s3')];
  const pageTwo = [s('s3'), s('s2')];
  const merged = mergeSessionPage(pageOne, pageTwo, 2);
  assert.deepEqual(ids(merged), ['s4', 's3', 's2']);
  assert.equal(new Set(ids(merged)).size, merged.length);
});

test('the first page replaces the list', () => {
  assert.deepEqual(ids(mergeSessionPage([s('old')], [s('a'), s('b')], 0)), ['a', 'b']);
});

test('a reply for a profile filter that is no longer selected is ignored', () => {
  const q = new SessionQueries();
  q.select('work');
  const work = q.begin();
  q.select('lab');
  const lab = q.begin();
  assert.equal(q.current(lab), true);
  assert.equal(q.current(work), false, 'Work answered after Lab was chosen');
  // Back on Work: the old Work reply still belongs to an earlier selection.
  q.select('work');
  assert.equal(q.current(work), false);
  assert.equal(q.current(q.begin()), true);
});

test('Load more of the current filter stays current', () => {
  const q = new SessionQueries();
  q.select(null);
  const first = q.begin();
  const more = q.begin();
  assert.equal(q.current(first), true);
  assert.equal(q.current(more), true);
});
