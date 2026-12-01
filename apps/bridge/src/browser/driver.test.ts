import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeUrl } from './driver.ts';

test('normalizeUrl treats host:port as an address, not as a URL scheme (B-044)', () => {
  assert.equal(normalizeUrl('localhost:47102/x'), 'https://localhost:47102/x');
  assert.equal(normalizeUrl('example.com:8080/a'), 'https://example.com:8080/a');
  assert.equal(normalizeUrl('myhost.local:3000'), 'https://myhost.local:3000');

  assert.equal(normalizeUrl('localhost:3000'), 'https://localhost:3000');
  assert.equal(normalizeUrl('  Example.COM:8080  '), 'https://Example.COM:8080');
  assert.equal(normalizeUrl('sub.example.com:8443/a/b?c=1#d'), 'https://sub.example.com:8443/a/b?c=1#d');
  assert.equal(normalizeUrl('example.com:8080?x=1'), 'https://example.com:8080?x=1');
  assert.equal(normalizeUrl('example.com:8080#top'), 'https://example.com:8080#top');
});

test('normalizeUrl leaves real schemes unchanged', () => {
  for (const url of [
    'http://example.com:8080/a',
    'https://example.com/',
    'HTTPS://Example.com/',
    'about:blank',
    'chrome://version',
    'file:///tmp/a.html',
    'data:text/html,<p>1</p>',
    'javascript:1',
    'javascript:void(0)',
    'mailto:someone@example.com',
    'tel:12345',
    'sms:5550100',
    'view-source:https://example.com/',
    'blob:https://example.com/0f8a',
    'localhost:abc',
    'example.com:8080x',
    'example.com:123456',
  ]) assert.equal(normalizeUrl(url), url);
});

test('normalizeUrl keeps the bare host and search rules', () => {
  assert.equal(normalizeUrl('example.com'), 'https://example.com');
  assert.equal(normalizeUrl(' example.com/a?b=1 '), 'https://example.com/a?b=1');
  assert.equal(normalizeUrl('localhost'), 'https://localhost');
  assert.equal(normalizeUrl('192.168.1.5:8080'), 'https://192.168.1.5:8080');
  assert.equal(normalizeUrl('127.0.0.1:47102/x'), 'https://127.0.0.1:47102/x');
  assert.equal(normalizeUrl('weather tomorrow'), 'https://www.google.com/search?q=weather%20tomorrow');
  assert.equal(normalizeUrl('cats'), 'https://www.google.com/search?q=cats');
});
