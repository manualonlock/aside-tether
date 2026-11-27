import type { PageState } from '@aside-tether/protocol';
import { useEffect, useRef, useState } from 'preact/hooks';
import { barLabel, navButtons, navLoading, navSettled, navStarted, settleNav, shownUrl, submitNav, type PendingNav } from '../state/url-bar.ts';
import { preserveKeyboardFocus } from '../viewport/keyboard-toggle.ts';
import { IconBack, IconForward, IconKeyboard, IconReload, IconSettings } from './icons.tsx';

interface Props {
  page: PageState | null;
  tabCount: number;
  status: { tone: 'ok' | 'warn' | 'bad'; label: string };
  keyboardOpen: boolean;
  /** Settles (never rejects) once the navigation completed or failed. */
  onNav: (action: 'back' | 'forward' | 'reload' | 'goto', url?: string) => Promise<unknown> | void;
  onTabs: () => void;
  onSettings: () => void;
  onKeyboard: () => void;
}

export function TopBar({ page, tabCount, status, keyboardOpen, onNav, onTabs, onSettings, onKeyboard }: Props) {
  const [url, setUrl] = useState(page?.url ?? '');
  const [editing, setEditing] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  // A submitted address stays in the bar until its navigation completes or fails.
  const [pending, setPending] = useState<PendingNav | null>(null);
  useEffect(() => {
    if (!editing) setUrl(shownUrl(page?.url ?? '', pending));
  }, [page?.url, editing, pending]);
  const can = navButtons(page);
  // Navigation requests not settled yet: the thin bar under the top bar shows the page is on its way.
  const [inFlight, setInFlight] = useState(0);
  const nav = (action: 'back' | 'forward' | 'reload' | 'goto', target?: string): Promise<unknown> => {
    setInFlight(navStarted);
    return Promise.resolve(onNav(action, target)).finally(() => setInFlight(navSettled));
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
          if (target) {
            const p = submitNav(target);
            setPending(p);
            void nav('goto', target).finally(() => setPending((cur) => settleNav(cur, p)));
          }
          (e.currentTarget.elements.namedItem('u') as HTMLInputElement).blur();
        }}
      >
        <span class={`dot ${status.tone}`} title={status.label} />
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
            requestAnimationFrame(() => (e.target as HTMLInputElement).select());
          }}
          onBlur={() => setEditing(false)}
          onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
        />
      </form>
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
      <button class="icon tabs" aria-label={`${tabCount} tabs`} onClick={onTabs}>
        <span>{tabCount}</span>
      </button>
      <button class="icon" aria-label="Settings" onClick={onSettings}>
        <IconSettings />
      </button>
      {navLoading(inFlight, page) && <div class="nav-progress" role="progressbar" aria-label="Loading page" />}
    </header>
  );
}
