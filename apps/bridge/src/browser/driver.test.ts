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
  assert.equal(normalizeUrl('[::2]:3000'), 'https://[::2]:3000');
  assert.equal(normalizeUrl('weather tomorrow'), 'https://www.google.com/search?q=weather%20tomorrow');
  assert.equal(normalizeUrl('cats'), 'https://www.google.com/search?q=cats');
});

const search = (typed: string) => `https://www.google.com/search?q=${encodeURIComponent(typed)}`;

// B-103: what people type for a dev server over Tailscale or on the home network. The 35 checked
// cases of the finding, then the cases it listed for information.
test('normalizeUrl opens Tailscale, 0.0.0.0, rooted, single-label and IPv6 addresses over http (B-103)', () => {
  const cases: Array<[typed: string, url: string]> = [
    // Tailscale 100.64.0.0/10: plain http. Next to the range and *.ts.net: https.
    ['100.64.0.1', 'http://100.64.0.1'],
    ['100.101.102.103:8787', 'http://100.101.102.103:8787'],
    ['100.127.255.254:3000/x', 'http://100.127.255.254:3000/x'],
    ['100.63.0.1', 'https://100.63.0.1'],
    ['100.128.0.1', 'https://100.128.0.1'],
    ['mac.tail1234.ts.net', 'https://mac.tail1234.ts.net'],
    ['mac.tail1234.ts.net:8443/a', 'https://mac.tail1234.ts.net:8443/a'],
    // 0.0.0.0: this host (what Vite prints).
    ['0.0.0.0', 'http://0.0.0.0'],
    ['0.0.0.0:5173', 'http://0.0.0.0:5173'],
    ['0.0.0.0:5173/app', 'http://0.0.0.0:5173/app'],
    // A trailing (root) dot.
    ['localhost.', 'http://localhost.'],
    ['localhost.:3000', 'http://localhost.:3000'],
    ['localhost.:3000/x', 'http://localhost.:3000/x'],
    // A single-label host with a port (LAN or MagicDNS short name), or with a closing slash.
    ['myhost:3000', 'http://myhost:3000'],
    ['myhost:3000/path?q=1', 'http://myhost:3000/path?q=1'],
    ['macbook:8787', 'http://macbook:8787'],
    ['raspberrypi:80', 'http://raspberrypi:80'],
    ['my-box:8080/', 'http://my-box:8080/'],
    ['myhost/', 'http://myhost/'],
    // Already right before B-103.
    ['10.0.0.5', 'http://10.0.0.5'],
    ['172.16.0.1:9000', 'http://172.16.0.1:9000'],
    ['169.254.1.1', 'http://169.254.1.1'],
    ['[::1]:3000', 'http://[::1]:3000'],
    // IPv6 unique local (Tailscale's fd7a:115c:a1e0::/48) and link-local.
    ['[fd7a:115c:a1e0::1]:8080', 'http://[fd7a:115c:a1e0::1]:8080'],
    ['[fe80::1]', 'http://[fe80::1]'],
    // localhost in any case.
    ['LOCALHOST:3000', 'http://LOCALHOST:3000'],
    ['Localhost', 'http://Localhost'],
    ['foo.localhost:3000', 'http://foo.localhost:3000'],
    ['printer.local', 'http://printer.local'],
    // Schemes, public hosts.
    ['mailto:a@b.c', 'mailto:a@b.c'],
    ['example.com', 'https://example.com'],
    ['1.1.1.1', 'https://1.1.1.1'],
    ['tel:123', 'tel:123'],
    ['about:blank', 'about:blank'],
    ['http://100.64.0.1', 'http://100.64.0.1'],
    // Listed for information: unchanged.
    ['user@example.com', 'https://user@example.com'],
    ['what is 100.64.0.0/10', search('what is 100.64.0.0/10')],
    ['a.b', search('a.b')],
    ['node.js', 'https://node.js'],
    ['3.14', 'https://3.14'],
    ['javascript:alert(1)', 'javascript:alert(1)'],
    ['file:///etc/passwd', 'file:///etc/passwd'],
    ['chrome://settings', 'chrome://settings'],
    ['host name:80', search('host name:80')],
  ];
  for (const [typed, url] of cases) assert.equal(normalizeUrl(typed), url, typed);
});

test('normalizeUrl keeps http to the local ranges only (B-103)', () => {
  const cases: Array<[typed: string, url: string]> = [
    // The edges of 100.64.0.0/10.
    ['100.64.0.0', 'http://100.64.0.0'],
    ['100.127.255.255:80', 'http://100.127.255.255:80'],
    ['100.63.255.255', 'https://100.63.255.255'],
    ['100.128.0.0:8080', 'https://100.128.0.0:8080'],
    ['0.0.0.1', 'https://0.0.0.1'],
    // A rooted name is the same host as the unrooted one.
    ['myhost.local.', 'http://myhost.local.'],
    ['10.0.0.5.:8080', 'http://10.0.0.5.:8080'],
    ['example.com.', 'https://example.com.'],
    ['example.com.:8080/a', 'https://example.com.:8080/a'],
    // IPv6: fc00::/7 and fe80::/10 are local, any other valid literal is a public address (B-068).
    ['[fc00::1]', 'http://[fc00::1]'],
    ['[fd00::1]/a?b=1', 'http://[fd00::1]/a?b=1'],
    ['[FD7A:115C:A1E0::1]:8080', 'http://[FD7A:115C:A1E0::1]:8080'],
    ['[fe80::1]:3000/x', 'http://[fe80::1]:3000/x'],
    ['[febf::1]:3000', 'http://[febf::1]:3000'],
    ['[::1]', 'http://[::1]'],
    ['[fec0::1]', 'https://[fec0::1]'],
    ['[fb00::1]:80', 'https://[fb00::1]:80'],
    ['[2001:db8::1]:8080', 'https://[2001:db8::1]:8080'],
    ['[::2]:3000', 'https://[::2]:3000'],
    ['[fe80::zz]', search('[fe80::zz]')],
    // localhost in any case, with a path.
    ['Localhost/a', 'http://Localhost/a'],
    ['LocalHost.:3000', 'http://LocalHost.:3000'],
    // A single label.
    ['MacBook:8787', 'http://MacBook:8787'],
    ['pi4:80?x=1', 'http://pi4:80?x=1'],
    ['nas:5000#top', 'http://nas:5000#top'],
    ['Myhost/', 'http://Myhost/'],
    ['myhost./', 'http://myhost./'],
    ['myhost.:3000', 'http://myhost.:3000'],
  ];
  for (const [typed, url] of cases) assert.equal(normalizeUrl(typed), url, typed);
});

test('normalizeUrl: a port over 65535 is not an address, it stays as typed like other invalid input (B-103)', () => {
  for (const typed of [
    'localhost:99999',
    'localhost:65536',
    'myhost:70000/x',
    'example.com:99999',
    '1.2.3.4:99999',
    '100.64.0.1:65536',
    '[::1]:99999',
    'example.com:123456',
  ]) assert.equal(normalizeUrl(typed), typed, typed);
  assert.equal(normalizeUrl('localhost:65535'), 'http://localhost:65535');
  assert.equal(normalizeUrl('myhost:65535/x'), 'http://myhost:65535/x');
  assert.equal(normalizeUrl('example.com:65535'), 'https://example.com:65535');
});

test('normalizeUrl: `name:digits` of a real scheme stays a URL, words and ratios stay a search (B-103)', () => {
  for (const url of [
    'mailto:a@b.c',
    'tel:123',
    'tel:12345',
    'TEL:112',
    'sms:5550',
    'javascript:1',
    'about:blank',
    'chrome://settings',
    'data:1',
    'http:8080',
  ]) assert.equal(normalizeUrl(url), url, url);
  for (const typed of [
    'cats',
    'myhost',
    'localhosts',
    'Localhost is down',
    'localhost is down',
    'weather tomorrow',
    '12:30',
    '16:9',
    '1:99999',
    'and/or',
    '24/7',
    '7/',
    '-x/',
    '-x:80',
    // Only a closing slash marks a single label as a host: `word/word` is a phrase.
    'myhost/admin',
    'my host:3000',
  ]) assert.equal(normalizeUrl(typed), search(typed), typed);
});

test('normalizeUrl: `word:` phrases are a search, only schemes the address bar loads (or `://`) stay a URL (B-037)', () => {
  for (const typed of [
    'site:reddit.com tether review',
    'Re: hello',
    'Re: meeting notes',
    'define:word',
    'define: serendipity',
    'error: cannot find module',
    'zoom: meeting link',
    'note:todo',
  ]) assert.equal(normalizeUrl(typed), search(typed), typed);
  for (const url of ['http://x', 'https://x', 'about:blank', 'file:///tmp/a.html', 'chrome://version', 'data:text/html,1', 'view-source:https://x.test/', 'myapp://open/x', 'chrome:version']) assert.equal(normalizeUrl(url), url, url);
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('100.64.0.1:8080'), 'http://100.64.0.1:8080');
  assert.equal(normalizeUrl('example.com:8080'), 'https://example.com:8080');
});

test('normalizeUrl: an unknown scheme with a dot after it, or a known one followed by prose, is a search (B-037)', () => {
  for (const typed of ['site:reddit.com', 'define:node.js', 'file: not found', 'about: something', 'http: error 404']) assert.equal(normalizeUrl(typed), search(typed), typed);
  for (const url of ['about:blank', 'file:///tmp/a.html', 'chrome://version', 'mailto:a@b']) assert.equal(normalizeUrl(url), url, url);
  for (const [typed, url] of [
    ['localhost:3000', 'http://localhost:3000'],
    ['127.0.0.1:8080', 'http://127.0.0.1:8080'],
    ['[::1]:3000', 'http://[::1]:3000'],
    ['example.com', 'https://example.com'],
    ['reddit.com/r/node', 'https://reddit.com/r/node'],
  ] as const) assert.equal(normalizeUrl(typed), url, typed);
});

test('normalizeUrl: a user name (and password) before a host is an address, never a search (B-064)', () => {
  for (const [typed, url] of [
    ['user:pass@host.com', 'https://user:pass@host.com'],
    ['admin:s3cret@192.168.1.1/setup', 'http://admin:s3cret@192.168.1.1/setup'],
    ['user@host:22', 'http://user@host:22'],
    ['admin@192.168.0.1', 'http://admin@192.168.0.1'],
    ['user:pass@localhost:3000/x', 'http://user:pass@localhost:3000/x'],
    ['bob@localhost', 'http://bob@localhost'],
    ['user:pass@[2001:db8::1]:8080', 'https://user:pass@[2001:db8::1]:8080'],
    ['user@example.com', 'https://user@example.com'],
    ['deploy@build.example.com:2222/repo', 'https://deploy@build.example.com:2222/repo'],
    // A colon before the @ always makes it an address, whatever the host.
    ['user:pass@host', 'http://user:pass@host'],
  ] as const) assert.equal(normalizeUrl(typed), url, typed);
  // A password never goes to a search engine: what cannot be opened is left as typed.
  for (const typed of ['user:pass@host.com:99999', 'user:pass@[zz]', 'user:pass@host.com:']) assert.ok(!normalizeUrl(typed).includes('google.com'), typed);
  // Real schemes with an @ stay as they are; a user name before a one-label host without a port is a search.
  for (const url of ['mailto:a@b.c', 'mailto:a@b', 'http://user:pass@host.com/', 'sms:+1@x']) assert.equal(normalizeUrl(url), url, url);
  for (const typed of ['user@host', 'meet me @ noon', 'hi @bob', 'Re: meet me @ noon', 'Re: hi @bob']) assert.equal(normalizeUrl(typed), search(typed), typed);
  // A space in the user name, the password or a pasted path does not let a password through to a
  // search either: it opens as an address or is left as typed (classification only, no navigation).
  for (const typed of [
    'my user:pass@host.com',
    'user:my pass@host.com',
    'user:pass@host.com/my file.html',
    'user:pass@host.com/a b?q=c d',
    'admin:s3cret@192.168.1.1/setup page',
    'user:pass@host.com and more words',
    'user:pa ss@host',
    'user:pass@host.com:99999/a b',
  ]) {
    const url = normalizeUrl(typed);
    assert.ok(!url.includes('google.com') && !url.includes('search?'), `${typed} -> ${url}`);
  }
});

test('normalizeUrl: any bracketed IPv6 literal is an address, with a port or a zone id (B-068)', () => {
  for (const [typed, url] of [
    ['[2001:db8::1]:8080', 'https://[2001:db8::1]:8080'],
    ['[2001:db8::1]', 'https://[2001:db8::1]'],
    ['[2001:db8::1]/a?b=1', 'https://[2001:db8::1]/a?b=1'],
    ['[fe80::1%25en0]', 'http://[fe80::1%25en0]'],
    ['[fe80::1%25en0]:3000/x', 'http://[fe80::1%25en0]:3000/x'],
    ['[::1]', 'http://[::1]'],
  ] as const) assert.equal(normalizeUrl(typed), url, typed);
  for (const typed of ['[fe80::zz]', '[not an address]', '[1]']) assert.equal(normalizeUrl(typed), search(typed), typed);
});

test('normalizeUrl: a user name and password with no host yet is left as typed, never searched (B-076)', () => {
  for (const typed of ['admin:pass@', 'user:pw@ ', 'admin:s3cret@/setup', 'my user:pa ss@', 'admin:pass@ localhost', 'admin:pass@ /setup', 'user:pw@ more words']) {
    const url = normalizeUrl(typed);
    assert.ok(!url.includes('google.com') && !url.includes('search?'), `${typed} -> ${url}`);
    assert.equal(url, typed.trim(), typed);
  }
  // The B-037 phrases and real schemes are unchanged.
  for (const typed of ['Re: hello', 'site:reddit.com tether review', 'meet me @ noon', 'hi @bob']) assert.equal(normalizeUrl(typed), search(typed), typed);
  for (const url of ['mailto:a@b', 'mailto:a@']) assert.equal(normalizeUrl(url), url, url);
});
