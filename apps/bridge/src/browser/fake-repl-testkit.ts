import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';

export const viewport = { width: 390, height: 700, dpr: 2, mobile: true };

export function fakeRepl() {
  const dir = mkdtempSync(join(tmpdir(), 'tether-test-repl-'));
  const asideBin = join(dir, 'fake-repl.mjs');
  const trace = join(dir, 'trace');
  copyFileSync(new URL('./fake-repl.mjs', import.meta.url), asideBin);
  chmodSync(asideBin, 0o700);
  return {
    dir,
    asideBin,
    command: (cmd: 'reset' | 'brick' | 'repeat-reset' | 'delete-helper' | 'dialog' | 'dialog-on-shot' | 'fail-shot' | 'timeout-shot' | 'exit-on-list' | 'foreign-navigation' | 'navigate-eval-fails' | 'hang' | 'page-tall' | 'page-long' | 'nav-hang' | 'nav-unready' | 'nav-fail' | 'nav-fail-page' | 'history-back' | 'nav-uncommitted' | 'nav-commit' | 'nav-commit-loading' | 'nav-subframe' | 'nav-invalid' | 'nav-stuck' | 'nav-aged' | 'slow-shot' | 'dom-mutate' | 'dom-navigate' | 'dom-restore' | 'dom-big' | 'dom-large' | 'dom-hang' | 'dom-error' | 'dom-recycle' | 'dom-remove' | 'dom-cover' | 'dom-vault' | 'dom-frame' | 'dom-frame-mutate' | 'dom-frame-canvas' | 'dom-frame-canvas-off' | 'dom-frame-move') => writeFileSync(join(dir, 'control'), cmd),
    count: (entry: string) => existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter((line) => line === entry).length : 0,
    lines: () => existsSync(trace) ? readFileSync(trace, 'utf8').split('\n').filter(Boolean) : [],
    /**
     * Frame capture at the phone's scale: the next scaled capture is refused, Aside's private channel
     * is gone, or it takes captures and does not answer them (until `hang-capture-off`).
     */
    capture: (cmd: 'fail-capture' | 'no-cdp' | 'hang-capture' | 'hang-capture-off') => writeFileSync(join(dir, 'control'), cmd),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export async function waitFor(t: TestContext, condition: () => boolean, message: string, timeoutMs = 750): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    assert.ok(performance.now() < deadline, message);
    await setTimeout(5, undefined, { signal: t.signal });
  }
}
