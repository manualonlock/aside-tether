import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ClientEvent, RequestParams, RequestType } from './messages.ts';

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

test('B-095 view.start round-trips with `rejoin` (an automatic start of a page that viewed before) and without it (a first join, an older client)', () => {
  const viewport = { width: 390, height: 700, dpr: 2, mobile: true };
  const starts: RequestParams<'view.start'>[] = [
    { tabId: 'A', viewport, join: true, rejoin: true },
    { tabId: 'A', viewport, join: true },
    { tabId: 'A', viewport },
  ];
  for (const p of starts) assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
  assert.equal('rejoin' in JSON.parse(JSON.stringify(starts[1])), false, 'the field is optional: an older client sends none');
});

test('no request has a parameter called `id`: the request envelope sets its own and would overwrite it (M17)', () => {
  // Checked by `npm run typecheck`: a request type with an `id` parameter makes this `false`.
  type Clash = { [T in RequestType]: 'id' extends keyof RequestParams<T> ? T : never }[RequestType];
  const none: [Clash] extends [never] ? true : false = true;
  assert.equal(none, true);
});
