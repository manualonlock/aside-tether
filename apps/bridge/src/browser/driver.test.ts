import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeUrl } from './driver.ts';

test('normalizeUrl treats host:port as an address, not as a URL scheme (B-044)', () => {
  assert.equal(normalizeUrl('localhost:47102/x'), 'http://localhost:47102/x');
  assert.equal(normalizeUrl('example.com:8080/a'), 'https://example.com:8080/a');
  assert.equal(normalizeUrl('myhost.local:3000'), 'http://myhost.local:3000');

  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('  Example.COM:8080  '), 'https://Example.COM:8080');
  assert.equal(normalizeUrl('sub.example.com:8443/a/b?c=1#d'), 'https://sub.example.com:8443/a/b?c=1#d');
  assert.equal(normalizeUrl('example.com:8080?x=1'), 'https://example.com:8080?x=1');
  assert.equal(normalizeUrl('example.com:8080#top'), 'https://example.com:8080#top');
});

// The bridge cannot fall back from https to http as Chrome's address bar does, so it picks the
// scheme up front: a dev server on this machine or on the home network speaks plain http.
test('normalizeUrl opens local hosts over http, with or without a port or path (B-044)', () => {
  const local = [
    // localhost and *.localhost
    'localhost',
    'localhost/lh',
    'localhost:47102/lh',
    'LOCALHOST:3000',
    'dev.localhost',
    'dev.localhost:5173',
    'app.dev.localhost:5173/a?b=1#c',
    // 127.0.0.0/8
    '127.0.0.1',
    '127.0.0.1:47102/x',
    '127.1.2.3:8080',
    '127.255.255.255/a',
    // [::1]
    '[::1]',
    '[::1]/a',
    '[::1]:3000',
    '[::1]:8080/a/b.html?c=1#d',
    // 10.0.0.0/8
    '10.0.0.2',
    '10.0.0.2:8080',
    '10.255.255.255/a',
    // 172.16.0.0/12
    '172.16.0.1',
    '172.20.1.1',
    '172.31.255.255:9000/a',
    // 192.168.0.0/16
    '192.168.1.5',
    '192.168.1.5:8080',
    '192.168.0.1/admin',
    // 169.254.0.0/16
    '169.254.1.1',
    '169.254.169.254:80/latest',
    // *.local
    'myhost.local',
    'myhost.local:3000',
    'printer.office.local/status',
    'MyHost.Local:3000',
  ];
  for (const typed of local) assert.equal(normalizeUrl(typed), `http://${typed}`, typed);
  assert.equal(normalizeUrl('  localhost:3000  '), 'http://localhost:3000');
});

test('normalizeUrl keeps https for every host that is not local', () => {
  const remote = [
    'example.com',
    'example.com:8080/a',
    'sub.example.com:8443/a/b?c=1#d',
    'localhost.example.com',
    'local.example.com:3000',
    'mylocal.dev',
    'notlocalhost.com',
    'example.com/localhost',
    'example.com/?next=192.168.1.5',
    // Public addresses next to each private range.
    '8.8.8.8',
    '126.255.255.255',
    '128.0.0.1:8080',
    '9.255.255.255',
    '11.0.0.1:8080',
    '172.15.255.255',
    '172.32.0.1:8080',
    '192.167.1.1',
    '192.169.1.1:8080',
    '169.253.1.1',
    '169.255.1.1',
    '1.10.0.1',
    '1.192.168.1',
  ];
  for (const typed of remote) assert.equal(normalizeUrl(typed), `https://${typed}`, typed);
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
  assert.equal(normalizeUrl('localhost'), 'http://localhost');
  assert.equal(normalizeUrl('192.168.1.5:8080'), 'http://192.168.1.5:8080');
  assert.equal(normalizeUrl('127.0.0.1:47102/x'), 'http://127.0.0.1:47102/x');
  assert.equal(normalizeUrl('[::2]:3000'), 'https://www.google.com/search?q=%5B%3A%3A2%5D%3A3000');
  assert.equal(normalizeUrl('weather tomorrow'), 'https://www.google.com/search?q=weather%20tomorrow');
  assert.equal(normalizeUrl('cats'), 'https://www.google.com/search?q=cats');
});
