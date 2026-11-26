import type { PageState } from '@beside/protocol';
import { useEffect, useState } from 'preact/hooks';
import { preserveKeyboardFocus } from '../viewport/keyboard-toggle.ts';
import { IconBack, IconKeyboard, IconReload } from './icons.tsx';

interface Props {
  page: PageState | null;
  tabCount: number;
  status: { tone: 'ok' | 'warn' | 'bad'; label: string };
  keyboardOpen: boolean;
  onNav: (action: 'back' | 'forward' | 'reload' | 'goto', url?: string) => void;
  onTabs: () => void;
  onKeyboard: () => void;
}

export function TopBar({ page, tabCount, status, keyboardOpen, onNav, onTabs, onKeyboard }: Props) {
  const [url, setUrl] = useState(page?.url ?? '');
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setUrl(page?.url ?? '');
  }, [page?.url, editing]);

  return (
    <header class="topbar">
      <button class="icon" aria-label="Back" disabled={!page?.canGoBack} onClick={() => onNav('back')}>
        <IconBack />
      </button>
      <form
        class="url"
        onSubmit={(e) => {
          e.preventDefault();
          (e.currentTarget.elements.namedItem('u') as HTMLInputElement).blur();
          if (url.trim()) onNav('goto', url.trim());
        }}
      >
        <span class={`dot ${status.tone}`} title={status.label} />
        <input
          name="u"
          value={editing ? url : prettyUrl(url)}
          inputMode="url"
          enterKeyHint="go"
          autocapitalize="off"
          autocomplete="off"
          spellcheck={false}
          placeholder="Search or enter URL"
          onFocus={(e) => {
            setEditing(true);
            requestAnimationFrame(() => (e.target as HTMLInputElement).select());
          }}
          onBlur={() => setEditing(false)}
          onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
        />
      </form>
      <button class="icon" aria-label="Reload" onClick={() => onNav('reload')}>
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
    </header>
  );
}

function prettyUrl(u: string): string {
  return u.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
}
