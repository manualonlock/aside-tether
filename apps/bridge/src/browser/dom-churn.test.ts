import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHURN_SNAPS, CHURN_WINDOW_MS, ChurnGuard } from './dom-churn.ts';

test('Teams churn guard: unasked snapshots of the same document are logged loudly once, asked ones and new documents are not', () => {
  const lines: string[] = [];
  const g = new ChurnGuard((m) => lines.push(m));
  let now = 0;
  g.take({ k: 'snap', doc: 1 }, true, now);
  // A phone joining (asked) and a navigation (new doc) are normal.
  for (let k = 0; k < 10; k++) g.take({ k: 'snap', doc: 1 }, true, (now += 200));
  for (let d = 2; d < 10; d++) g.take({ k: 'snap', doc: d }, false, (now += 200));
  assert.deepEqual(lines, []);
  // The helper starting over by itself, take after take: one CHURN line, not one per take.
  for (let k = 0; k < CHURN_SNAPS * 3; k++) g.take({ k: 'snap', doc: 9 }, false, (now += 125));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /^html: CHURN 5 snapshots/);
  // Quiet for a window: over, and a new episode is logged again.
  g.take({ k: 'none', doc: 9 }, false, (now += CHURN_WINDOW_MS + 1));
  assert.match(lines[1]!, /churn over/);
  for (let k = 0; k < CHURN_SNAPS; k++) g.take({ k: 'snap', doc: 9 }, false, (now += 100));
  assert.equal(lines.length, 3);
});

test('Teams churn guard: another bridge on the tab is logged when it appears and when it leaves', () => {
  const lines: string[] = [];
  const g = new ChurnGuard((m) => lines.push(m));
  g.take({ k: 'none', doc: 1 }, false, 0);
  g.take({ k: 'none', doc: 1, rv: 1 }, false, 100);
  g.take({ k: 'patch', doc: 1, rv: 1 }, false, 200);
  g.take({ k: 'none', doc: 1 }, false, 300);
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /WARNING another bridge is mirroring this tab/);
  assert.match(lines[1]!, /stopped mirroring/);
});
