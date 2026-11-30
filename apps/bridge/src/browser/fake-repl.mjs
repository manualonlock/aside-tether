#!/usr/bin/env node
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import { createContext, runInContext, runInNewContext } from 'node:vm';

const trace = (line) => appendFileSync(new URL('./trace', import.meta.url), line + '\n');
if (process.argv[2] === 'host') {
  writeFileSync(1, readFileSync(new URL('./profiles.json', import.meta.url)));
  process.exit(0);
}
const profile = process.argv[4];
if (profile) trace('mcp ' + profile);
const control = new URL('./control', import.meta.url);
const tabs = ['a', 'b'].map((targetId) => ({
  targetId,
  title: profile ? `${profile}:${targetId}` : targetId,
  url: 'https://' + targetId + '.test',
  windowId: 1,
  active: targetId === 'a',
  // 'a' is a fresh tab (one history entry); 'b' sits on the second of three same-origin entries.
  history: targetId === 'a' ? { length: 1, index: 0 } : { length: 3, index: 1 },
}));
let output = [];
let context = newIsolate();
let broken = false;
let resetAfterSetup = false;
let dialogOnShot = false;
let failShot = false;
let slowShotMs = 0;

function newIsolate() {
  const pages = tabs.map((tab) => Object.assign(new EventEmitter(), {
    targetId: tab.targetId,
    pending: false,
    url: () => tab.url,
    async title() {
      if (tab.hang) return new Promise(() => {});
      if (this.pending) throw new Error('page.title timed out');
      return tab.title;
    },
    size: null,
    viewportSize() { return this.size; },
    async setViewportSize(size) {
      if (this.pending) throw new Error('page.setViewportSize timed out');
      this.size = size;
      trace(`viewport ${this.targetId} ${size.width}x${size.height}`);
    },
    async screenshot(opts = {}) {
      if (dialogOnShot) {
        dialogOnShot = false;
        openDialog(this);
      }
      if (failShot) {
        failShot = false;
        throw new Error('page.screenshot synthetic failure');
      }
      if (this.pending) throw new Error('page.screenshot timed out');
      // The picture shows the size the page had when the shot started.
      const size = this.size ? `${this.size.width}x${this.size.height}` : '?';
      if (slowShotMs) {
        const ms = slowShotMs;
        slowShotMs = 0;
        trace('slow shot ' + size);
        await sleep(ms);
      }
      if (opts?.type === 'png') {
        const clip = opts.clip ? `${opts.clip.x},${opts.clip.y},${opts.clip.width}x${opts.clip.height}` : 'none';
        trace(`png ${this.targetId} ${size} full=${!!opts.fullPage} clip=${clip}`);
      }
      trace('picture ' + this.targetId);
      return Buffer.from(`${this.targetId} ${size}`);
    },
    async evaluate(fn) {
      if (String(fn).includes('navigation')) trace('history ' + this.targetId);
      if (tab.hang) return new Promise(() => {});
      if (this.pending) throw new Error('page.evaluate timed out');
      if (tab.evalFails) throw new Error('page.evaluate: Execution context was destroyed');
      const { length, index } = tab.history;
      // A page may define its own global `navigation` (a classic-script `var navigation = ...`).
      const navigation = tab.foreignNavigation ? { mine: true } : { canGoBack: index > 0, canGoForward: index < length - 1, entries: () => Array.from({ length }) };
      // Unemulated, the page is the laptop window's content area (1520x1008).
      return runInNewContext(`(${fn})()`, { history: { length }, navigation, window: {}, innerWidth: this.size?.width ?? 1520, innerHeight: this.size?.height ?? 1008 });
    },
    async reload() {
      trace('reload ' + this.targetId);
      if (this.pending) throw new Error('page.reload timed out');
    },
  }));
  return createContext({
    console: { log: (line) => output.push(String(line)) },
    setTimeout,
    clearTimeout,
    listBrowserTabs: async () => tabs,
    attachBrowserTab: async (id) => {
      const pg = pages.find((page) => page.targetId === id);
      if (!pg) throw new Error('Tab not found');
      return pg;
    },
    chrome: { tabs: { query: async () => tabs } },
  });
}

function openDialog(pg) {
  pg.pending = true;
  const answer = () => { pg.pending = false; };
  trace('listeners ' + pg.listenerCount('dialog'));
  pg.emit('dialog', {
    type: () => 'confirm',
    message: () => 'Continue?',
    defaultValue: () => '',
    accept: answer,
    dismiss: answer,
  });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === 'initialize' && profile === 'slow-work') {
    const release = new URL('./release-bootstrap', import.meta.url);
    const deadline = Date.now() + 4500;
    while (!existsSync(release) && Date.now() < deadline) await sleep(5);
  }
  if (method === 'tools/call') {
    const { title, code } = params.arguments;
    trace('call ' + title);
    const command = existsSync(control) ? readFileSync(control, 'utf8') : null;
    if (command && (command !== 'exit-on-list' || title === 'List tabs')) {
      unlinkSync(control);
      if (command === 'exit-on-list') process.exit(1);
      if (command === 'delete-helper') runInContext('delete globalThis.__tether', context);
      if (command === 'reset' || command === 'brick' || command === 'repeat-reset') context = newIsolate();
      if (command === 'brick') broken = true;
      if (command === 'repeat-reset') resetAfterSetup = true;
      if (command === 'dialog') openDialog(context.__tether.pg);
      if (command === 'dialog-on-shot') dialogOnShot = true;
      if (command === 'fail-shot') failShot = true;
      if (command === 'slow-shot') slowShotMs = 300;
      const current = tabs.find((tab) => tab.targetId === context.__tether?.pg?.targetId);
      // The streamed tab opens a site with its own global `navigation`, one history entry behind it.
      if (command === 'foreign-navigation') Object.assign(current, { url: current.url + '/foreign', history: { length: 2, index: 1 }, foreignNavigation: true });
      // The streamed tab moves to another document and history reads fail there.
      if (command === 'navigate-eval-fails') Object.assign(current, { url: current.url + '/next', evalFails: true });
      if (command === 'hang') current.hang = true;
    }
    output = [];
    try {
      if (broken && title === 'Aside Tether bridge setup') throw new Error('setup failed');
      await runInContext(`(async () => { ${code}\n })()`, context);
      if (resetAfterSetup && title === 'Aside Tether bridge setup') context = newIsolate();
      result = { content: [{ type: 'text', text: output.join('\n') }] };
    } catch (err) {
      const error = err.name === 'ReferenceError' ? `ReferenceError: '${err.message.split(' ')[0]}' is not defined` : `Error: ${err.message}`;
      result = { isError: true, content: [{ type: 'text', text: error }] };
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
