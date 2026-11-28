import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DESKTOP_UA_RESET, mobileUaParams, needsMobileUa } from './mobile-ua.ts';

test('needsMobileUa matches Google Search hosts and skips Google workspace subdomains', () => {
  assert.equal(needsMobileUa('https://www.google.com/'), true);
  assert.equal(needsMobileUa('https://google.com/search?q=test'), true);
  assert.equal(needsMobileUa('https://www.google.pl/search?q=pogoda'), true);
  assert.equal(needsMobileUa('https://google.co.uk/'), true);
  assert.equal(needsMobileUa('https://google.com.ua/'), true);

  assert.equal(needsMobileUa('https://mail.google.com/mail/u/0/'), false);
  assert.equal(needsMobileUa('https://docs.google.com/document/d/1'), false);
  assert.equal(needsMobileUa('https://drive.google.com/'), false);
  assert.equal(needsMobileUa('https://teams.cloud.microsoft/'), false);
  assert.equal(needsMobileUa('about:blank'), false);
  assert.equal(needsMobileUa(''), false);
  assert.equal(needsMobileUa(undefined), false);
});

test('mobileUaParams sets mobile Android UA and Client Hints metadata', () => {
  const p = mobileUaParams('137.0.1.2');
  assert.match(p.userAgent, /Android 14.*Chrome\/137\.0\.1\.2 Mobile Safari/);
  assert.equal(p.userAgentMetadata.mobile, true);
  assert.equal(p.userAgentMetadata.platform, 'Android');
  assert.equal(p.userAgentMetadata.brands[0]?.version, '137');
  assert.deepEqual(DESKTOP_UA_RESET, { userAgent: '' });
});
