/**
 * Tiny Markdown subset for agent answers: paragraphs, line breaks, bullet and numbered lists,
 * **bold**, `code`, and [links](https://...). Input is HTML-escaped first, so the output is safe
 * for dangerouslySetInnerHTML; only http(s) links are produced.
 */
export function renderMarkdown(src: string): string {
  // Reserve NUL delimiters for placeholders created by the renderer.
  src = src.replace(/\u0000/g, '');
  // Aside wraps cited text in <citation refs="…">…</citation>; keep the text, drop the tag.
  src = src.replace(/<citation\b[^>]*>([\s\S]*?)<\/citation>/g, '$1');
  const esc = escapeHtml(src);
  const out: string[] = [];
  let list = null as { tag: 'ul' | 'ol'; items: string[] } | null;
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  for (const line of esc.split('\n')) {
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (list?.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list!.items.push((bullet ?? numbered)![1]!);
    } else if (!line.trim()) {
      // A blank line ends a paragraph, not a list: items of a loose list stay in one list.
      flushPara();
    } else {
      flushList();
      para.push(line);
    }
  }
  flushPara();
  flushList();
  return out.join('');
}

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
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text: string, href: string) => {
      const label = text.replace(placeholder, (token, i: string) => parked[Number(i)] ?? token);
      return park(link(href, label));
    })
    // Bare URLs become short links (host + path) and stop at parked fragments.
    .replace(/https?:\/\/(?:(?!&(?:quot|#39|lt|gt);)[^\s<\u0000])+/g, (url: string) => {
      const trail = /[.,;:!?)\]]+$/.exec(url)?.[0] ?? '';
      const href = url.slice(0, url.length - trail.length);
      return park(link(href, shortUrl(href))) + trail;
    })
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(placeholder, (_, i: string) => parked[Number(i)]!);
}

const link = (href: string, text: string) => `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

/** `https://www.nshift.app/carrierconsole/login` -> `nshift.app/carrierconsole/login`, capped at 42 chars. */
export function shortUrl(href: string): string {
  const s = href.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  return s.length > 42 ? `${s.slice(0, 41)}…` : s;
}
