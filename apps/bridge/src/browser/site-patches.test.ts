import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadSitePatches, matchSitePatch, type SitePatches } from './site-patches.ts';

test('loadSitePatches: reads <host>.css and <host>.js, skips other files; a missing dir is empty', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tether-patches-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'teams.microsoft.com.css'), 'a{}');
  writeFileSync(join(dir, 'teams.microsoft.com.js'), 'x()');
  writeFileSync(join(dir, 'Example.COM.css'), 'b{}');
  writeFileSync(join(dir, 'README.md'), 'docs');
  writeFileSync(join(dir, 'nodot.css'), 'c{}');
  assert.deepEqual(loadSitePatches(dir), { 'teams.microsoft.com': { css: 'a{}', js: 'x()' }, 'example.com': { css: 'b{}' } });
  assert.deepEqual(loadSitePatches(join(dir, 'missing')), {});
  assert.deepEqual(loadSitePatches(null), {});
});

const patches: SitePatches = { 'example.com': { css: 'root' }, 'app.example.com': { css: 'app' } };

for (const [name, match] of [
  ['the bridge', matchSitePatch],
  // The REPL gets the function as source text: it must still work once types are stripped.
  ['the REPL copy', new Function(`return ${matchSitePatch.toString()}`)() as typeof matchSitePatch],
] as const) {
  test(`matchSitePatch (${name}): host and subdomains, most specific wins, no partial names`, () => {
    assert.equal(match(patches, 'https://example.com/x')?.css, 'root');
    assert.equal(match(patches, 'https://www.example.com/')?.css, 'root');
    assert.equal(match(patches, 'https://app.example.com/a')?.css, 'app');
    assert.equal(match(patches, 'https://deep.app.example.com/')?.css, 'app');
    assert.equal(match(patches, 'https://notexample.com/'), null);
    assert.equal(match(patches, 'about:blank'), null);
    assert.equal(match(patches, 'not a url'), null);
  });
}
