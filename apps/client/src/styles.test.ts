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
  assert.match(landscape, /\.approval-banner \{[^}]*right: calc\(var\(--peek\) \+ env\(safe-area-inset-right\) \+ 2 \* var\(--float\) \+ 8px\)/);
  assert.match(landscape, /\.approval-banner ~ \.chat \{[^}]*max-height: none/);
  assert.ok(!/\.approval-banner ~ \.chat(\.peek)? \{[^}]*top:/.test(landscape), 'only the open panel moves down');
});

test('B-099 the open-panel offset needs a tall enough landscape screen: with the keyboard up the panel keeps its full height', () => {
  const at = css.indexOf('.approval-banner ~ .chat.open {');
  assert.ok(at > 0, 'styles.css has the open-panel offset');
  const mediaAt = css.lastIndexOf('@media', at);
  assert.ok(mediaAt > 0 && css.indexOf('\n}', mediaAt) > at, 'the offset is inside an @media block');
  const query = css.slice(mediaAt, css.indexOf('{', mediaAt));
  assert.match(query, /\(orientation: landscape\) and \(max-height: 560px\)/, 'same landscape query as the side panel');
  // Below the 76 px offset the panel needs its header (54 px), the log's 12 px and the composer (116 px) = 258 px.
  // The phone keyboard shrinks the page (interactive-widget=resizes-content) to about 150-210 px: no offset there.
  const min = /\(min-height: (\d+)px\)/.exec(query);
  assert.ok(min, `the offset is gated on min-height, got "${query.trim()}"`);
  assert.ok(Number(min[1]) >= 258, `a page shorter than 258 px has no room for the offset and the composer, gate is ${min[1]}`);
  assert.ok(Number(min[1]) <= 280, `a phone on its side without the keyboard (280 px and up) keeps the offset, gate is ${min[1]}`);
  assert.equal(css.indexOf('.approval-banner ~ .chat.open {', at + 1), -1, 'no second, ungated copy of the rule');
});

test('B-038 a page dialog stacks above the Screenshot overlay, so OK/Cancel stay tappable while it is open', () => {
  const modal = readFileSync(new URL('./ui/DialogModal.tsx', import.meta.url), 'utf8');
  const scrim = /<div class="(scrim[^"]*)">/.exec(modal);
  assert.ok(scrim, 'the page dialog sits on a scrim');
  const classes = new Set(scrim[1]!.split(/\s+/));
  // The z-index the dialog scrim gets: the most specific rule made only of its classes (later wins a tie).
  let dialog = { n: 0, z: -1 };
  for (const m of css.matchAll(/^\s*((?:\.[a-z-]+)+) \{[^}]*z-index: (\d+)/gm)) {
    const sel = m[1]!.split('.').filter(Boolean);
    if (sel.every((c) => classes.has(c)) && sel.length >= dialog.n) dialog = { n: sel.length, z: Number(m[2]) };
  }
  assert.ok(dialog.z >= 0, 'the dialog scrim has a z-index');
  const overlay = [...css.matchAll(/\.shot-overlay \{[^}]*z-index: (\d+)/g)].map((m) => Number(m[1]));
  assert.ok(overlay.length > 0, 'the screenshot overlay has a z-index');
  for (const z of overlay) assert.ok(dialog.z > z, `dialog z-index ${dialog.z} must be above the screenshot overlay's ${z}`);
});
