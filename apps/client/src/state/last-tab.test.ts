import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLastTab, startTab } from './last-tab.ts';

test('parseLastTab reads what was saved and rejects junk', () => {
  assert.deepEqual(parseLastTab('{"tabId":"T1","profile":"p"}'), { tabId: 'T1', profile: 'p' });
  assert.deepEqual(parseLastTab('{"tabId":"T1","profile":null}'), { tabId: 'T1', profile: null });
  assert.deepEqual(parseLastTab('{"tabId":"T1"}'), { tabId: 'T1', profile: null });
  for (const raw of [null, '', 'nope', '[]', 'null', '{"tabId":""}', '{"tabId":5}', '"T1"']) assert.equal(parseLastTab(raw), null, String(raw));
});

test('startTab: a ?tab= deep link wins, else the remembered tab, else the active tab', () => {
  const saved = { tabId: 'T1', profile: 'p' };
  assert.deepEqual(startTab('?tab=L', saved), { tabId: 'L', profile: null, restored: false });
  assert.deepEqual(startTab('', saved), { tabId: 'T1', profile: 'p', restored: true });
  assert.deepEqual(startTab('?x=1', null), { tabId: null, profile: null, restored: false });
});
