/**
 * Markdown for agent answers: paragraphs, line breaks, headings, (nested) bullet and numbered lists,
 * block quotes, rules, GitHub tables, fenced code blocks, **bold**, *italic*, ~~strike~~, `code` and
 * [links](https://...). Input is HTML-escaped first, so the output is safe for dangerouslySetInnerHTML;
 * only http(s) links are produced. Code blocks and tables carry `data-act` buttons (copy, open in the
 * reader) that the Markdown component handles.
 */
export function renderMarkdown(src: string): string {
  // Reserve NUL delimiters for placeholders created by the renderer.
  src = src.replace(/\u0000/g, '');
  return blocks(escapeHtml(stripCitations(src)).split('\n'));
}

/**
 * Aside wraps cited text in <citation refs="…">…</citation>; keep the text, drop the tag. Fenced code
 * and `code` spans keep the tags literally: they are the code's own text.
 */
export function stripCitations(src: string): string {
  if (!src.includes('<citation')) return src;
  const citation = new RegExp(`${CODE_SPAN.source}|<citation\\b[^>]*>([\\s\\S]*?)<\\/citation>`, 'g');
  return chunks(src)
    .map((c) => (c.code ? c.text : c.text.replace(citation, (all, _ticks?: string, text?: string) => text ?? all)))
    .join('\n');
}

/** An inline `code` span: a backtick run, text, and a closing run of the same length (```a``` too). */
const CODE_SPAN = /(?<!`)(`+)(?!`)[^\n]+?(?<!`)\1(?!`)/;

/** `src` as runs of prose lines and fenced-code lines, the fences found by the renderer's own scanner. */
function chunks(src: string): { code: boolean; text: string }[] {
  const lines = src.split('\n');
  const code = lines.map(() => false);
  blocks(
    lines.map((l) => escapeHtml(l.replace(/\u0000/g, ''))),
    (from, to) => code.fill(true, from, to + 1),
  );
  const out: { code: boolean; text: string }[] = [];
  lines.forEach((line, i) => {
    const last = out[out.length - 1];
    if (last && last.code === code[i]) last.text += `\n${line}`;
    else out.push({ code: code[i]!, text: line });
  });
  return out;
}

interface ListItem {
  tag: 'ul' | 'ol';
  indent: number;
  start: number;
  /** Column where the item's text starts (`1. x` at indent 0 -> 3). */
  content: number;
  text: string;
  /** Blocks nested in the item after its text (a fenced code block indented under it). */
  html?: string;
}

// A backtick fence's info string cannot hold a backtick: ```code``` at a line start is inline code.
const FENCE = /^\s{0,3}(`{3,}(?=[^`]*$)|~{3,})\s*([^\s`]*)/;
const LIST_FENCE = /^\s{4,}(`{3,}(?=[^`]*$)|~{3,})\s*([^\s`]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}&gt;\s?(.*)$/;
const BULLET = /^(\s*)[-*+•]\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** Leading indent in columns; a tab advances to the next multiple of 4 (CommonMark tab stops). */
function indentCols(line: string): number {
  return cols(/^[ \t]*/.exec(line)![0]);
}

/** Width of `s` in columns from column 0 (tab stops every 4). */
function cols(s: string): number {
  let col = 0;
  for (const ch of s) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return col;
}

/** `line` without up to `n` columns of leading indent; a tab that crosses column `n` leaves its rest as spaces. */
function stripCols(line: string, n: number): string {
  let col = 0;
  let k = 0;
  for (; k < line.length && col < n; k++) {
    if (line[k] === ' ') col++;
    else if (line[k] === '\t') {
      const next = col + 4 - (col % 4);
      if (next > n) return ' '.repeat(next - n) + line.slice(k + 1);
      col = next;
    } else break;
  }
  return line.slice(k);
}

/** Block structure of already-escaped lines. `codeAt` gets each fenced block's line range (opener to closer). */
function blocks(lines: string[], codeAt?: (from: number, to: number) => void, base = 0): string {
  const out: string[] = [];
  let list: ListItem[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list.length) out.push(renderList(list));
    list = [];
  };
  const flush = () => {
    flushPara();
    flushList();
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    // A fence indented 4+ columns is still a fence under a list item, up to the item's content column + 3.
    // Indents are columns throughout (a tab = next 4-column stop): opener, closer and the item's dedent.
    const item = list[list.length - 1];
    const top = FENCE.exec(line);
    const fence = top ?? (item ? LIST_FENCE.exec(line) : null);
    const pad = fence ? indentCols(line) : 0;
    const nested = !!item && pad > 3 && pad <= item.content + 3;
    if (fence && (top || nested)) {
      const mark = fence[1]!;
      const body: string[] = [];
      let j = i + 1;
      // Under a list item the closer may sit anywhere up to the item's content column + 3, and an unclosed
      // fence ends where the item does: at a non-blank line indented less than the item's text. A top-level
      // closer may be indented up to 3 columns or as far as its opener (a tab-indented opener and closer).
      const fenceRun = new RegExp(`^[ \\t]*${mark[0] === '`' ? '`' : '~'}{${mark.length},}\\s*$`);
      const closes = (l: string) => fenceRun.test(l) && indentCols(l) <= (nested ? item!.content + 3 : Math.max(3, pad));
      while (j < lines.length && !closes(lines[j]!)) {
        if (nested && lines[j]!.trim() && indentCols(lines[j]!) < item!.content) break;
        body.push(lines[j++]!);
      }
      // Strip the fence's own indent from the code (a fence nested in a list item), in columns.
      const code = codeBlock(fence[2]!, body.map((l) => stripCols(l, pad)).join('\n'));
      if (nested) {
        flushPara();
        item!.html = (item!.html ?? '') + code;
      } else {
        flush();
        out.push(code);
      }
      // A closed fence skips its closer; an unclosed nested one hands the dedented line back.
      const end = j < lines.length && closes(lines[j]!) ? j : j - 1;
      codeAt?.(base + i, base + end);
      i = end;
      continue;
    }
    if (line.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]!) && lines[i + 1]!.includes('-')) {
      const head = cells(line);
      const aligns = cells(lines[i + 1]!).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
      if (head.length > 1 || line.trim().startsWith('|')) {
        flush();
        const rows: string[][] = [];
        let j = i + 2;
        while (j < lines.length && lines[j]!.includes('|') && lines[j]!.trim()) rows.push(cells(lines[j++]!));
        out.push(table(head, aligns, rows));
        i = j - 1;
        continue;
      }
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      const level = Math.min(6, heading[1]!.length + 2);
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      continue;
    }
    if (RULE.test(line)) {
      flush();
      out.push('<hr>');
      continue;
    }
    if (QUOTE.test(line)) {
      flush();
      const inner: string[] = [];
      const from = i;
      while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(QUOTE.exec(lines[i++]!)![1]!);
      i--;
      out.push(`<blockquote>${blocks(inner, codeAt, base + from)}</blockquote>`);
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      flushPara();
      list.push(
        bullet
          ? { tag: 'ul', indent: indentOf(bullet[1]!), start: 1, content: cols(line.slice(0, line.length - bullet[2]!.length)), text: bullet[2]! }
          : { tag: 'ol', indent: indentOf(numbered![1]!), start: Number(numbered![2]), content: cols(line.slice(0, line.length - numbered![3]!.length)), text: numbered![3]! },
      );
    } else if (!line.trim()) {
      // A blank line ends a paragraph, not a list: items of a loose list stay in one list.
      flushPara();
    } else if (list.length && /^\s{2,}\S/.test(line)) {
      // An indented line under a list item continues that item (after a nested block, as its own paragraph).
      const last = list[list.length - 1]!;
      if (last.html) last.html += `<p>${inline(line.trim())}</p>`;
      else last.text += `\n${line.trim()}`;
    } else {
      flushList();
      para.push(line);
    }
  }
  flush();
  return out.join('');
}

const indentOf = (ws: string) => ws.replace(/\t/g, '    ').length;

/** Flat items with indents -> nested lists; a deeper item nests under the item above it. */
function renderList(items: ListItem[]): string {
  let i = 0;
  const level = (): string => {
    const { tag, indent, start } = items[i]!;
    let html = `<${tag}${tag === 'ol' && start !== 1 ? ` start="${start}"` : ''}>`;
    while (i < items.length && items[i]!.indent >= indent) {
      const it = items[i]!;
      if (it.indent > indent) {
        html = `${html.slice(0, -'</li>'.length)}${level()}</li>`;
        continue;
      }
      if (it.tag !== tag) break;
      html += `<li>${it.text.split('\n').map(inline).join('<br>')}${it.html ?? ''}</li>`;
      i++;
    }
    return `${html}</${tag}>`;
  };
  let out = '';
  while (i < items.length) out += level();
  return out;
}

/** `| a | b |` -> ['a', 'b']; `\|` stays a literal pipe. */
function cells(row: string): string[] {
  let s = row.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
}

function table(head: string[], aligns: string[], rows: string[][]): string {
  const cell = (tag: 'th' | 'td', text: string, col: number) => {
    const align = aligns[col];
    return `<${tag}${align ? ` style="text-align:${align}"` : ''}>${inline(text)}</${tag}>`;
  };
  const thead = `<tr>${head.map((c, col) => cell('th', c, col)).join('')}</tr>`;
  const tbody = rows.map((r) => `<tr>${head.map((_, col) => cell('td', r[col] ?? '', col)).join('')}</tr>`).join('');
  return (
    `<div class="md-table"><div class="table-scroll"><table><thead>${thead}</thead><tbody>${tbody}</tbody></table></div>` +
    `<div class="block-bar">${actButton('copy', 'Copy table', ICON_COPY)}${actButton('open', 'Open table in reader', ICON_EXPAND)}</div></div>`
  );
}

/** A fenced block: language label, copy and reader buttons, then the (already escaped) code. */
function codeBlock(lang: string, code: string): string {
  const label = lang.replace(/[^\w#+.-]/g, '').slice(0, 24);
  return (
    `<div class="code-block"${label ? ` data-lang="${label}"` : ''}><div class="code-head"><span class="code-lang">${label || 'code'}</span>` +
    `${actButton('copy', 'Copy code', ICON_COPY)}${actButton('open', 'Open code in reader', ICON_EXPAND)}</div>` +
    `<pre><code>${code}</code></pre></div>`
  );
}

const actButton = (act: 'copy' | 'open', label: string, icon: string) =>
  `<button type="button" class="block-act" data-act="${act}" aria-label="${label}" title="${label}">${icon}</button>`;

const svg = (d: string) =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
export const ICON_COPY = svg('<rect x="8.5" y="8.5" width="11" height="11" rx="2.5"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>');
export const ICON_EXPAND = svg('<path d="M14 4.5h5.5V10M10 19.5H4.5V14M19.5 4.5l-6 6M4.5 19.5l6-6"/>');

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Session-local image path -> `<sessionId>/<tmp|artifacts>/<file>` for /media, else null. */
export function mediaPathOf(src: string): string | null {
  const m = /\/sessions\/[^/]+_([A-Za-z0-9_-]{6,64})\/(tmp|artifacts)\/([A-Za-z0-9._-]+)$/.exec(src);
  return m ? `${m[1]}/${m[2]}/${m[3]}` : null;
}

/** Image files an answer already shows inline (so thumbnails can skip them); a path quoted in code is not shown. */
export function inlineImageNames(src: string): Set<string> {
  const out = new Set<string>();
  if (!src.includes('](')) return out;
  const spans = new RegExp(CODE_SPAN.source, 'g');
  for (const c of chunks(src)) {
    if (c.code) continue;
    for (const m of c.text.replace(spans, '').matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
      const p = mediaPathOf(m[1]!);
      if (p) out.add(p.split('/').pop()!);
    }
  }
  return out;
}

function inline(s: string): string {
  // Park finished HTML as placeholders so later rules only see Markdown text.
  const placeholder = /\u0000(\d+)\u0000/g;
  const parked: string[] = [];
  const codeSources: string[] = [];
  const park = (html: string) => `\u0000${parked.push(html) - 1}\u0000`;
  return s
    .replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (source, _ticks: string, c: string) => {
      codeSources.push(source);
      return park(`<code>${c}</code>`);
    })
    // ![alt](/…/sessions/<date>_<id>/tmp/x.png): an image the agent saved; loaded later with auth.
    .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (all, alt: string, src: string) => {
      const media = mediaPathOf(src);
      if (!media) return all;
      // Image alt text is already escaped. Restore the literal source for any parked code spans.
      const escapedAlt = alt.replace(placeholder, (token, i: string) => codeSources[Number(i)] ?? token);
      return park(`<button type="button" class="inline-img" data-media="${escapeHtml(media)}" aria-label="Open image ${escapedAlt}"><span class="muted small">${escapedAlt || 'image'}</span></button>`);
    })
    // A URL may hold balanced parentheses: [Foo](https://en.wikipedia.org/wiki/Foo_(bar)).
    .replace(/\[([^\]]+)\]\((https?:\/\/(?:[^\s()]|\([^\s()]*\))+)\)/g, (_, text: string, href: string) => {
      const label = text.replace(placeholder, (token, i: string) => parked[Number(i)] ?? token);
      return park(link(href, label));
    })
    // Bare URLs become short links (host + path) and stop at parked fragments.
    .replace(/https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<\u0000])+/g, (url: string, at: number, all: string) => {
      // Trailing punctuation is not part of the URL; a `)` is, while it closes a `(` of the URL. Nor is a
      // closing emphasis run (`**https://x**`, `_https://x_`, `~~https://x~~`, `**see https://x**`) when the
      // same run opened earlier in the text and is still open (B-072); other marker characters stay in the
      // link (`~https://x/~`, `_https://x/Foo__` -> `Foo_`, `word_ https://x/k_`).
      const prefix = all.slice(0, at);
      let href = url;
      let closed = false;
      for (;;) {
        const m = /[.,;:!?)\]]$/.exec(href);
        if (m && !(m[0] === ')' && href.split('(').length >= href.split(')').length)) {
          href = href.slice(0, -1);
          continue;
        }
        const closer = closed ? 0 : openEmphasisRun(prefix, href);
        if (closer) {
          href = href.slice(0, -closer);
          closed = true;
          continue;
        }
        break;
      }
      const trail = url.slice(href.length);
      return park(link(href, shortUrl(href))) + trail;
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^\w])__(?!\s)([^_]+?)__(?![\w])/g, '$1<strong>$2</strong>')
    .replace(/(^|[^\w*])\*(?![\s*])([^*]+?)\*(?![\w*])/g, (all, pre: string, t: string) => (/\s$/.test(t) ? all : `${pre}<em>${t}</em>`))
    .replace(/(^|[^\w])_(?![\s_])([^_]+?)_(?![\w])/g, (all, pre: string, t: string) => (/\s$/.test(t) ? all : `${pre}<em>${t}</em>`))
    .replace(/~~(?!\s)([^~]+?)~~/g, '<del>$1</del>')
    .replace(placeholder, (_, i: string) => parked[Number(i)]!);
}

/**
 * Length of the emphasis run at the end of a bare URL that closes a run still open in the text before
 * it, or 0. The opener is the same run (`*`, `**`, `***`, `_`, `__`, `~~`), not part of a longer one,
 * followed by a non-space (the URL itself counts); a single `*` or `_` also needs no word character before it. An odd count of
 * that run before the URL means the last one is still open.
 */
function openEmphasisRun(prefix: string, href: string): number {
  const tail = /([*_~])\1*$/.exec(href);
  if (!tail) return 0;
  const ch = tail[1]!;
  const max = ch === '~' ? 2 : Math.min(3, tail[0].length);
  for (let n = Math.min(tail[0].length, max); n >= (ch === '~' ? 2 : 1); n--) {
    if (href.length - n <= 'https://'.length) continue;
    const c = `\\${ch}`;
    const runs = [...prefix.matchAll(new RegExp(`(?<!${c})${c}{${n}}(?!${c})`, 'g'))];
    if (runs.length % 2 === 0) continue;
    const at = runs[runs.length - 1]!.index!;
    // Nothing after it in `prefix`: the URL follows right away.
    if (/\s/.test(prefix[at + n] ?? 'h')) continue;
    if (n === 1 && at > 0 && /\w/.test(prefix[at - 1]!)) continue;
    return n;
  }
  return 0;
}

const link = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** `https://www.nshift.app/carrierconsole/login` -> `nshift.app/carrierconsole/login`, capped at 42 chars. */
export function shortUrl(href: string): string {
  const s = href.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  return s.length > 42 ? `${s.slice(0, 41)}…` : s;
}
