import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forgetToken, tokenFromHash } from './token.ts';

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
