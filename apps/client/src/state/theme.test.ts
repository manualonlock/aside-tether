import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { THEME_COLOR, applyTheme, parseTheme } from './theme.ts';

test('Appearance follows the phone unless light or dark was stored', () => {
  assert.equal(parseTheme('light'), 'light');
  assert.equal(parseTheme('dark'), 'dark');
  assert.equal(parseTheme(null), 'system');
  assert.equal(parseTheme('sepia'), 'system');
});

const page = () =>
  parseHTML(
    '<html><head><meta name="theme-color" content="x" media="(prefers-color-scheme: light)"><meta name="theme-color" content="y" media="(prefers-color-scheme: dark)"></head><body></body></html>',
  ).document;

test('Appearance: a forced theme sets data-theme and both theme-color metas to that theme', () => {
  const doc = page();
  applyTheme(doc, 'dark');
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  assert.deepEqual([...doc.querySelectorAll('meta')].map((m) => m.getAttribute('content')), [THEME_COLOR.dark, THEME_COLOR.dark]);
});

test('Appearance: System removes data-theme and gives each meta its own scheme colour back', () => {
  const doc = page();
  applyTheme(doc, 'light');
  applyTheme(doc, 'system');
  assert.equal(doc.documentElement.hasAttribute('data-theme'), false);
  assert.deepEqual([...doc.querySelectorAll('meta')].map((m) => m.getAttribute('content')), [THEME_COLOR.light, THEME_COLOR.dark]);
});
