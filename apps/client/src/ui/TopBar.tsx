import type { PageState, TabInfo, UrlSuggestion } from '@aside-tether/protocol';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import {
  barLabel,
  inlineCompletion,
  navButtons,
  navLoading,
  navSettled,
  navStarted,
  rowLabel,
  settleNav,
  shownUrl,
  submitNav,
  suggestRows,
  type PendingNav,
  type SuggestRow,
} from '../state/url-bar.ts';
import { longPress } from '../state/long-press.ts';
import { preserveKeyboardFocus } from '../viewport/keyboard-toggle.ts';
import { IconBack, IconClock, IconForward, IconKeyboard, IconMore, IconReload, IconSearch, IconStar, IconTab } from './icons.tsx';

/** Wait this long after a keystroke before asking the bridge, so fast typing sends one request. */
const SUGGEST_DEBOUNCE_MS = 90;

interface Props {
  page: PageState | null;
  tabCount: number;
  status: { tone: 'ok' | 'warn' | 'bad'; label: string };
  keyboardOpen: boolean;
  /** Settles (never rejects) once the navigation completed or failed. */
  onNav: (action: 'back' | 'forward' | 'reload' | 'goto', url?: string) => Promise<unknown> | void;
  onTabs: () => void;
  /** Press and hold the tab count (Settings → Hold Tabs for bookmarks); undefined: a hold is a tap. */
  onTabsHold?: () => void;
  onSettings: () => void;
  onKeyboard: () => void;
  /** Open tabs, offered as "switch to tab" rows while typing. */
  tabs: TabInfo[];
  /** Address-bar suggestions for what was typed (never rejects; [] on failure). */
  onSuggest: (q: string) => Promise<UrlSuggestion[]>;
  onSwitchTab: (tabId: string) => void;
}

export function TopBar({ page, tabCount, status, keyboardOpen, onNav, onTabs, onTabsHold, onSettings, onKeyboard, tabs, onSuggest, onSwitchTab }: Props) {
  const [url, setUrl] = useState(page?.url ?? '');
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // A submitted address stays in the bar until its navigation completes or fails.
  const [pending, setPending] = useState<PendingNav | null>(null);
  useEffect(() => {
    if (!editing) setUrl(shownUrl(page?.url ?? '', pending));
  }, [page?.url, editing, pending]);
  const can = navButtons(page);
  // Tap = tabs, hold = bookmarks (when turned on). The latest onTabsHold is read at fire time.
  const holdRef = useRef(onTabsHold);
  holdRef.current = onTabsHold;
  const press = useRef(
    longPress(() => {
      navigator.vibrate?.(12);
      holdRef.current?.();
    }),
  ).current;
  // Navigation requests not settled yet: the thin bar under the top bar shows the page is on its way.
  const [inFlight, setInFlight] = useState(0);
  const nav = (action: 'back' | 'forward' | 'reload' | 'goto', target?: string): Promise<unknown> => {
    setInFlight(navStarted);
    return Promise.resolve(onNav(action, target)).finally(() => setInFlight(navSettled));
  };
  const go = (target: string) => {
    const p = submitNav(target);
    setPending(p);
    void nav('goto', target).finally(() => setPending((cur) => settleNav(cur, p)));
  };

  // Autocomplete. `typed` is what the user typed; `url` may also hold an inline completion after
  // it, selected so the next keystroke or Backspace replaces it.
  const [typed, setTyped] = useState('');
  const [pages, setPages] = useState<UrlSuggestion[]>([]);
  const typedRef = useRef('');
  const canComplete = useRef(false);
  const seq = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const selection = useRef<[number, number] | null>(null);
  // Bumped with each completion: one that ends equal to the previous text (typing `b.` over the
  // completion `b.test`) does not change `url`, yet its selection must still be drawn (B-036).
  const [completed, setCompleted] = useState(0);
  const rowsFor = (q: string, items: UrlSuggestion[]) => suggestRows(q, items, tabs, page?.tabId ?? null);
  const rows = editing ? rowsFor(typed, pages) : [];

  useLayoutEffect(() => {
    const r = selection.current;
    selection.current = null;
    const el = inputRef.current;
    if (r && el && document.activeElement === el) el.setSelectionRange(r[0], r[1]);
  }, [url, completed]);

  /** Show `value` followed by the rest of the best row's address, selected. */
  const completeInline = (value: string, best: SuggestRow | undefined) => {
    const rest = best ? inlineCompletion(value, best.url) : null;
    if (!rest || inputRef.current?.value === value + rest) return; // nothing new: the selection is already there
    selection.current = [value.length, value.length + rest.length];
    setUrl(value + rest);
    setCompleted((n) => n + 1);
  };

  const resetSuggest = () => {
    clearTimeout(timer.current);
    seq.current++;
    typedRef.current = '';
    setTyped('');
    setPages([]);
  };

  const onType = (e: Event) => {
    const el = e.target as HTMLInputElement;
    const ie = e as InputEvent;
    const value = el.value;
    selection.current = null; // a completion not drawn yet must not select part of what was just typed
    typedRef.current = value;
    setTyped(value);
    setUrl(value);
    // Never complete after Backspace (it just removed the completion), mid-word or while composing.
    canComplete.current = !ie.inputType?.startsWith('delete') && !ie.isComposing && el.selectionEnd === value.length;
    // The current rows may still continue what was typed: complete now instead of after the reply.
    if (canComplete.current) completeInline(value, rowsFor(value, pages)[0]);
    clearTimeout(timer.current);
    const my = ++seq.current;
    if (!value.trim()) return setPages([]);
    timer.current = setTimeout(() => {
      void onSuggest(value.trim()).then((items) => {
        if (my !== seq.current) return; // a newer keystroke, or the field was left
        setPages(items);
        if (canComplete.current && typedRef.current === value) completeInline(value, rowsFor(value, items)[0]);
      });
    }, SUGGEST_DEBOUNCE_MS);
  };

  const pick = (row: SuggestRow) => {
    if (row.kind === 'tab') onSwitchTab(row.tabId);
    else go(row.url);
    inputRef.current?.blur();
  };

  return (
    <header class={`topbar${editing ? ' editing' : ''}`}>
      <button class="icon" aria-label="Back" disabled={!can.back} onClick={() => void nav('back')}>
        <IconBack />
      </button>
      <button class="icon" aria-label="Forward" disabled={!can.forward} onClick={() => void nav('forward')}>
        <IconForward />
      </button>
      <form
        class="url"
        onSubmit={(e) => {
          e.preventDefault();
          const target = url.trim();
          if (target) go(target);
          (e.currentTarget.elements.namedItem('u') as HTMLInputElement).blur();
        }}
      >
        <span class={`dot ${status.tone}`} title={status.label} />
        {/* Only on the landscape rail, where the field folds into this button (the input covers it, so a tap focuses it). */}
        <span class="url-glyph" aria-hidden="true">
          <IconSearch size={19} />
        </span>
        <input
          name="u"
          ref={inputRef}
          value={editing ? url : barLabel(url)}
          inputMode="url"
          enterKeyHint="go"
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          placeholder={editing ? 'Search or enter URL' : 'Search'}
          onFocus={(e) => {
            setEditing(true);
            resetSuggest();
            requestAnimationFrame(() => (e.target as HTMLInputElement).select());
          }}
          onBlur={() => {
            setEditing(false);
            resetSuggest();
          }}
          onInput={onType}
        />
      </form>
      {rows.length > 0 && (
        <ul class="suggest" role="listbox" aria-label="Suggestions">
          {rows.map((row) => (
            <li key={row.kind === 'tab' ? `tab:${row.tabId}` : row.url} role="option" aria-selected={false}>
              {/* Like Cancel: keep the field focused through the tap, so the list stays put until the click. */}
              <button type="button" onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => pick(row)}>
                <span class="suggest-icon">{row.kind === 'tab' ? <IconTab size={17} /> : row.source === 'bookmark' ? <IconStar size={17} /> : <IconClock size={17} />}</span>
                <span class="suggest-text">
                  <span class="suggest-title">{row.title || rowLabel(row.url)}</span>
                  <span class="suggest-url">{row.kind === 'tab' ? `Switch to tab · ${rowLabel(row.url)}` : rowLabel(row.url)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {/* Always rendered so it can slide in. Keeps focus until the click (iOS does not move focus to a tapped button), then blurs on purpose. */}
      <button
        type="button"
        class="url-cancel"
        tabIndex={editing ? 0 : -1}
        aria-hidden={!editing}
        onPointerDown={(e) => e.preventDefault()}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => inputRef.current?.blur()}
      >
        Cancel
      </button>
      <button class="icon" aria-label="Reload" onClick={() => void nav('reload')}>
        <IconReload size={19} />
      </button>
      <button
        class="icon"
        aria-label="Keyboard"
        aria-pressed={keyboardOpen}
        onPointerDown={(event) => preserveKeyboardFocus(keyboardOpen, event)}
        onMouseDown={(event) => preserveKeyboardFocus(keyboardOpen, event)}
        onClick={onKeyboard}
      >
        <IconKeyboard />
      </button>
      <button
        class="icon tabs"
        aria-label={`${tabCount} tabs`}
        title={onTabsHold ? 'Tabs (hold for bookmarks)' : undefined}
        onPointerDown={(e) => onTabsHold && press.down(e.clientX, e.clientY)}
        onPointerMove={(e) => press.move(e.clientX, e.clientY)}
        onPointerUp={press.cancel}
        onPointerCancel={press.cancel}
        onPointerLeave={press.cancel}
        onContextMenu={(e) => onTabsHold && e.preventDefault()}
        onClick={() => press.click() && onTabs()}
      >
        <span>{tabCount}</span>
      </button>
      <button class="icon" aria-label="Menu" onClick={onSettings}>
        <IconMore />
      </button>
      {navLoading(inFlight, page) && <div class="nav-progress" role="progressbar" aria-label="Loading page" />}
    </header>
  );
}
