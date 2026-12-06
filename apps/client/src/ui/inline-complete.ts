import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { acceptedCompletion, inlineCompletion, type SuggestRow } from '../state/url-bar.ts';

/**
 * Inline completion for an address field (top bar, tab panel): what was typed, then the rest of the
 * best row's address, selected so the next keystroke or Backspace replaces it. `text` is the field's
 * state and `setText` its setter.
 */
export function useInlineCompletion(inputRef: { current: HTMLInputElement | null }, text: string, setText: (v: string) => void) {
  const selection = useRef<[number, number] | null>(null);
  const composing = useRef(false);
  // Bumped with each completion: one that ends equal to the previous text (typing `b.` over the
  // completion `b.test`) does not change `text`, yet its selection must still be drawn (B-036, B-043).
  const [drawn, setDrawn] = useState(0);
  // The field text a completion drew and the address accepting it opens (B-075): what was typed is
  // shown as typed, but Enter opens the suggestion in its own letter case.
  const accepted = useRef<{ shown: string; opens: string } | null>(null);

  // Heard on the document: inputs have no `oncompositionstart` property, so a JSX handler would
  // listen for `CompositionStart`; the tab panel's field also comes and goes with its mode.
  useEffect(() => {
    const on = (e: Event) => {
      if (e.target === inputRef.current) composing.current = e.type === 'compositionstart';
    };
    document.addEventListener('compositionstart', on, true);
    document.addEventListener('compositionend', on, true);
    return () => {
      document.removeEventListener('compositionstart', on, true);
      document.removeEventListener('compositionend', on, true);
    };
  }, []);

  useLayoutEffect(() => {
    const r = selection.current;
    selection.current = null;
    const el = inputRef.current;
    if (r && el && document.activeElement === el) el.setSelectionRange(r[0], r[1]);
  }, [text, drawn]);

  /** Show `value` followed by the rest of the best row's address, selected. */
  const complete = (value: string, best: SuggestRow | undefined) => {
    const el = inputRef.current;
    const rest = best ? inlineCompletion(value, best.url) : null;
    // A reply can arrive late: complete only the focused field, outside a keyboard composition.
    if (!rest || !el || composing.current || document.activeElement !== el) return;
    const live = el.value;
    const opens = (best && acceptedCompletion(value, best.url)) ?? value + rest;
    if (live === value + rest) {
      accepted.current = { shown: live, opens };
      return; // nothing new: the selection is already there
    }
    // ...and only while it still holds what was typed with the caret at its end, or that followed by
    // a completion that is still selected (the caret moved away, or more was typed: leave it).
    const [from, to] = [el.selectionStart, el.selectionEnd];
    const atEnd = live === value && from === value.length && to === value.length;
    const overCompletion = live.length > value.length && live.startsWith(value) && from === value.length && to === live.length;
    if (!atEnd && !overCompletion) return;
    selection.current = [value.length, value.length + rest.length];
    accepted.current = { shown: value + rest, opens };
    setText(value + rest);
    setDrawn((n) => n + 1);
  };

  return {
    complete,
    /** A completion not drawn yet must not select part of what was just typed; an edit drops the accepted one. */
    forget: () => {
      selection.current = null;
      accepted.current = null;
    },
    /** What submitting `text` opens: the suggestion's own address while the field holds its completion unchanged. */
    opens: (text: string) => (accepted.current && text === accepted.current.shown ? accepted.current.opens : text),
  };
}
