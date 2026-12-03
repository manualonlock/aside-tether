import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');
const landscapeAt = css.indexOf('@media (orientation: landscape)');
const landscape = css.slice(landscapeAt);

test('B-099 landscape: the open side panel starts below the approval banner, so the banner does not cover Stop', () => {
  assert.ok(landscapeAt > 0, 'styles.css has the landscape block');
  // The banner is fixed at the top (z-index 15, above the chat's 10) and reaches over the open panel's header.
  const banner = /\.approval-banner \{[^}]*top: calc\(env\(safe-area-inset-top\) \+ (\d+)px\)/.exec(landscape);
  assert.ok(banner, 'the landscape banner sits at the top of the screen');
  const open = /\.approval-banner ~ \.chat\.open \{[^}]*top: calc\(env\(safe-area-inset-top\) \+ (\d+)px\)/.exec(landscape);
  assert.ok(open, 'with the banner shown the open side panel has a top offset');
  assert.ok(Number(open[1]) >= Number(banner[1]) + 60, `the panel must start below a two-line banner (${banner[1]} + 60 px), got ${open[1]}`);
  // The rule has to win over the landscape `.chat { top: 0 }` that comes before it.
  assert.ok(landscape.indexOf('.approval-banner ~ .chat.open {') > landscape.indexOf('  .chat {'), 'the offset comes after the panel rule');
});

test('B-099 the collapsed landscape strip keeps its full height: the banner ends before it', () => {
  assert.match(landscape, /\.approval-banner \{[^}]*right: calc\(var\(--peek\) \+ env\(safe-area-inset-right\) \+ 8px\)/);
  assert.match(landscape, /\.approval-banner ~ \.chat \{[^}]*max-height: none/);
  assert.ok(!/\.approval-banner ~ \.chat(\.peek)? \{[^}]*top:/.test(landscape), 'only the open panel moves down');
});
