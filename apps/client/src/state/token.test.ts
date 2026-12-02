import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OLD_LINK_NOTICE, forgetToken, pairWithLink, rejected, tokenFromHash, unpaired, welcomed } from './token.ts';

test('B-040: a well-formed #token= hash is decoded', () => {
  assert.deepEqual(tokenFromHash('#token=abc%20def'), { found: true, token: 'abc def' });
  assert.deepEqual(tokenFromHash('#x=1&token=t0k'), { found: true, token: 't0k' });
});

test('B-040: a malformed #token= hash (URIError) is ignored instead of throwing', () => {
  assert.deepEqual(tokenFromHash('#token=%E0%A4%A'), { found: true, token: null });
});

test('no token in the hash', () => {
  assert.deepEqual(tokenFromHash(''), { found: false, token: null });
  assert.deepEqual(tokenFromHash('#other=1'), { found: false, token: null });
});

function storage(value?: string) {
  const items = new Map<string, string>(value === undefined ? [] : [['k', value]]);
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, v: string) => void items.set(key, v),
    removeItem: (key: string) => void items.delete(key),
    stored: () => items.get('k') ?? null,
  };
}

test('B-020: a rejected token leaves a newer stored token alone and returns it', () => {
  const s = storage('tok-2');
  assert.equal(forgetToken(s, 'k', 'tok-1'), 'tok-2');
  assert.equal(s.stored(), 'tok-2');
});

test('B-020: a rejected token that is the stored one is removed', () => {
  const s = storage('tok-1');
  assert.equal(forgetToken(s, 'k', 'tok-1'), null);
  assert.equal(s.stored(), null);
});

test('B-020: nothing stored, or an empty value: nothing to connect with', () => {
  assert.equal(forgetToken(storage(), 'k', 'tok-1'), null);
  const empty = storage('');
  assert.equal(forgetToken(empty, 'k', 'tok-1'), null);
  assert.equal(empty.stored(), null);
});

test('G-014: a pairing link opened while another token is stored is used, and stored only once the bridge takes it', () => {
  const s = storage('A');
  const link = pairWithLink(s, 'k', 'B');
  assert.deepEqual(link, { token: 'B', unproven: true });
  assert.equal(s.stored(), 'A', 'before welcome the working token stays stored');
  assert.deepEqual(welcomed(s, 'k', link), { token: 'B', unproven: false });
  assert.equal(s.stored(), 'B', 'after welcome the link token is the stored one');
});

test('G-014: a pairing link with nothing stored, or with the stored token itself, is stored at once (as before)', () => {
  const none = storage();
  assert.deepEqual(pairWithLink(none, 'k', 'B'), { token: 'B', unproven: false });
  assert.equal(none.stored(), 'B');
  const same = storage('A');
  assert.deepEqual(pairWithLink(same, 'k', 'A'), { token: 'A', unproven: false });
  assert.equal(same.stored(), 'A');
});

test('G-014: welcome changes nothing for a token that is not on trial', () => {
  const s = storage('A');
  const p = { token: 'A', unproven: false };
  assert.equal(welcomed(s, 'k', p), p);
  assert.equal(s.stored(), 'A');
});

test('G-014: a refused pairing link goes back to the stored token and says so', () => {
  const s = storage('A');
  assert.deepEqual(rejected(s, 'k', pairWithLink(s, 'k', 'B')), { token: 'A', unproven: false, notice: OLD_LINK_NOTICE });
  assert.equal(OLD_LINK_NOTICE, 'This pairing link is old — still paired.');
  assert.equal(s.stored(), 'A');
});

test('G-014: a refused pairing link with no previous token ends unpaired, without a notice', () => {
  const s = storage();
  assert.deepEqual(rejected(s, 'k', pairWithLink(s, 'k', 'B')), { token: null, unproven: false });
  assert.equal(s.stored(), null);
});

test('G-014: the stored token refused: a newer one from another tab is taken without a notice, else unpaired (B-020)', () => {
  const newer = storage('tok-2');
  assert.deepEqual(rejected(newer, 'k', { token: 'tok-1', unproven: false }), { token: 'tok-2', unproven: false });
  assert.equal(newer.stored(), 'tok-2');
  const own = storage('tok-1');
  assert.deepEqual(rejected(own, 'k', { token: 'tok-1', unproven: false }), { token: null, unproven: false });
  assert.equal(own.stored(), null);
});

test('G-014: a link on trial is refused after another tab stored a newer token: that one is taken', () => {
  const s = storage('A');
  const link = pairWithLink(s, 'k', 'B');
  s.setItem('k', 'C');
  assert.deepEqual(rejected(s, 'k', link), { token: 'C', unproven: false, notice: OLD_LINK_NOTICE });
  assert.equal(s.stored(), 'C');
});

test('G-008: unpairing removes the stored token, also while a link is on trial', () => {
  const s = storage('A');
  pairWithLink(s, 'k', 'B');
  assert.deepEqual(unpaired(s, 'k'), { token: null, unproven: false });
  assert.equal(s.stored(), null);
});
