import { readFile, unlink } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

/**
 * Aside cuts a REPL call's text output at 32 KB ("[Output truncated to 32KB. ...]", since Aside
 * 2.26.1215). An HTML snapshot of a real page, a REPL screenshot or a fetched resource is bigger,
 * and a cut line is lost JSON: the mirror never got its first snapshot (B-110). So every call's
 * console.log lines are collected in the REPL and, when they are over this many bytes, written to a
 * file in the REPL session's own folder (`pwd`, on this machine): the output is one SPILL_MARK line
 * with its path, and the bridge reads the lines back from the file (and deletes it).
 */
export const REPL_SPILL_BYTES = 30_000;
export const SPILL_MARK = '@@TETHER-SPILL@@';
const SPILL_FILE = /^tether-out-[A-Za-z0-9_-]+\.txt$/;

/**
 * The call's code in a block whose `console` collects the lines. Block scope changes nothing for
 * the bridge's snippets: the REPL keeps state on globalThis, never in top-level declarations.
 * A REPL without `fs`/`pwd` (or a write that fails) prints the lines as before.
 */
export function wrapForSpill(code: string): string {
  return `{ const __tetherLines = [];
  const console = { ...globalThis.console, log: (...a) => { __tetherLines.push(a.map((x) => typeof x === 'string' ? x : String(x)).join(' ')); } };
  try {
${code}
  } finally {
    const s = __tetherLines.join('\\n');
    const n = typeof Buffer !== 'undefined' ? Buffer.byteLength(s) : s.length * 3;
    let spilled = false;
    if (n > ${REPL_SPILL_BYTES} && typeof fs !== 'undefined' && typeof pwd === 'string' && typeof path !== 'undefined') {
      try {
        const f = path.join(pwd, 'tether-out-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + '.txt');
        await fs.writeFile(f, s);
        globalThis.console.log('${SPILL_MARK}' + f);
        spilled = true;
      } catch {}
    }
    if (!spilled && __tetherLines.length) globalThis.console.log(s);
  } }`;
}

/** The call's text with each SPILL_MARK line replaced by the lines its file holds. */
export async function restoreSpilled(text: string): Promise<string> {
  if (!text.includes(SPILL_MARK)) return text;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.startsWith(SPILL_MARK)) continue;
    const file = line.slice(SPILL_MARK.length).trim();
    // Only a file this wrapper names (never any path a line could carry).
    if (!isAbsolute(file) || !SPILL_FILE.test(basename(file))) continue;
    try {
      lines[i] = await readFile(file, 'utf8');
    } catch {
      lines[i] = '';
    }
    void unlink(file).catch(() => {});
  }
  return lines.join('\n');
}
