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
  const out: string[] = [];
  let prose: string[] = [];
  let close: RegExp | null = null;
  const flush = () => {
    if (prose.length) out.push(prose.join('\n').replace(/`[^`\n]+`|<citation\b[^>]*>([\s\S]*?)<\/citation>/g, (all, text?: string) => text ?? all));
    prose = [];
  };
  for (const line of src.split('\n')) {
    if (close) {
      out.push(line);
      if (close.test(line)) close = null;
      continue;
    }
    const fence = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      flush();
      out.push(line);
      close = new RegExp(`^\\s*${fence[1]![0] === '`' ? '`' : '~'}{${fence[1]!.length},}\\s*$`);
      continue;
    }
    prose.push(line);
  }
  flush();
  return out.join('\n');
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

const FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const LIST_FENCE = /^\s{4,}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}&gt;\s?(.*)$/;
const BULLET = /^(\s*)[-*+•]\s+(.*)$/;
const NUMBERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;

/** Leading indent in columns; a tab advances to the next multiple of 4 (CommonMark tab stops). */
function indentCols(line: string): number {
  let col = 0;
  for (const ch of /^[ \t]*/.exec(line)![0]) col = ch === '\t' ? col + 4 - (col % 4) : col + 1;
  return col;
}

/** Block structure of already-escaped lines. */
function blocks(lines: string[]): string {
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
      // Strip the fence's own indent from the code (a fence nested in a list item).
      const code = codeBlock(fence[2]!, body.map((l) => l.replace(new RegExp(`^ {0,${pad}}`), '')).join('\n'));
      if (nested) {
        flushPara();
        item!.html = (item!.html ?? '') + code;
      } else {
        flush();
        out.push(code);
      }
      // A closed fence skips its closer; an unclosed nested one hands the dedented line back.
      i = j < lines.length && closes(lines[j]!) ? j : j - 1;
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
      while (i < lines.length && QUOTE.test(lines[i]!)) inner.push(QUOTE.exec(lines[i++]!)![1]!);
      i--;
      out.push(`<blockquote>${blocks(inner)}</blockquote>`);
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      flushPara();
      list.push(
        bullet
          ? { tag: 'ul', indent: indentOf(bullet[1]!), start: 1, content: line.length - bullet[2]!.length, text: bullet[2]! }
          : { tag: 'ol', indent: indentOf(numbered![1]!), start: Number(numbered![2]), content: line.length - numbered![3]!.length, text: numbered![3]! },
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

/** Image files an answer already shows inline (so thumbnails can skip them). */
export function inlineImageNames(src: string): Set<string> {
  const out = new Set<string>();
  for (const m of src.matchAll(/!\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const p = mediaPathOf(m[1]!);
    if (p) out.add(p.split('/').pop()!);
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
    .replace(/`([^`]+)`/g, (source, c: string) => {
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
    .replace(/https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<\u0000])+/g, (url: string) => {
      // Trailing punctuation is not part of the URL; a `)` is, while it closes a `(` of the URL.
      let href = url;
      for (let m = /[.,;:!?)\]]$/.exec(href); m; m = /[.,;:!?)\]]$/.exec(href)) {
        if (m[0] === ')' && href.split('(').length >= href.split(')').length) break;
        href = href.slice(0, -1);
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

const link = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** `https://www.nshift.app/carrierconsole/login` -> `nshift.app/carrierconsole/login`, capped at 42 chars. */
export function shortUrl(href: string): string {
  const s = href.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  return s.length > 42 ? `${s.slice(0, 41)}…` : s;
}
