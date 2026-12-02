import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientEvent } from './messages.ts';

test('G-020 view.resize round-trips with `take` (a Display/Sharp tap), with `take: false` (layout) and without it (older client)', () => {
  const viewport = { width: 390, height: 700, dpr: 1.3, mobile: false, desktop: true };
  const events: ClientEvent[] = [
    { t: 'view.resize', viewport, take: true },
    { t: 'view.resize', viewport, take: false },
    { t: 'view.resize', viewport },
  ];
  for (const e of events) assert.deepEqual(JSON.parse(JSON.stringify(e)), e);
  assert.equal('take' in JSON.parse(JSON.stringify(events[2])), false, 'the field is optional: an older client sends none');
});
