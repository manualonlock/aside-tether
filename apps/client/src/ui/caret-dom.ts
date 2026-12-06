// Test-only helper (imported by the component tests, never by the app).

/** linkedom has no focus, caret or selection: give the field the browser's behaviour for those. */
export function withCaret(document: Document, el: HTMLInputElement) {
  let value = '';
  let sel: [number, number] = [0, 0];
  let focused = false;
  Object.defineProperty(el, 'value', {
    configurable: true,
    get: () => value,
    // Setting the value from script puts the caret at the end, as in a browser.
    set: (v: string) => {
      if (v === value) return;
      value = String(v);
      sel = [value.length, value.length];
    },
  });
  Object.defineProperty(el, 'selectionStart', { configurable: true, get: () => sel[0] });
  Object.defineProperty(el, 'selectionEnd', { configurable: true, get: () => sel[1] });
  el.setSelectionRange = (a: number | null, b: number | null) => void (sel = [a ?? 0, b ?? 0]);
  el.select = () => void (sel = [0, value.length]);
  Object.defineProperty(document, 'activeElement', { configurable: true, get: () => (focused ? el : document.body) });
  return {
    focus: () => (focused = true),
    sel: () => sel,
    /** Type one character the way a keyboard does: it replaces the selection. */
    type: (ch: string) => {
      const v = value.slice(0, sel[0]) + ch + value.slice(sel[1]);
      const caret = sel[0] + ch.length;
      value = v;
      sel = [caret, caret];
    },
    backspace: () => {
      const from = sel[0] === sel[1] ? Math.max(0, sel[0] - 1) : sel[0];
      value = value.slice(0, from) + value.slice(sel[1]);
      sel = [from, from];
    },
  };
}
