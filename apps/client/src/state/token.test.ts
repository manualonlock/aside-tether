import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenFromHash } from './token.ts';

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
