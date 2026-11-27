import type { TabInfo } from '@aside-tether/protocol';
import { IconCheck } from './icons.tsx';
import { Favicon } from './tabs.tsx';

interface Props {
  tabs: TabInfo[];
  selected: string[];
  onToggle: (id: string) => void;
  onDone: () => void;
}

/** Pick tabs to reference in the next message ("compare this with the Jira tab"). */
export function TabPicker({ tabs, selected, onToggle, onDone }: Props) {
  return (
    <div class="scrim" onClick={onDone}>
      <section class="sheet tabsheet" role="dialog" aria-label="Reference tabs" onClick={(e) => e.stopPropagation()}>
        <div class="sheet-head">
          <h2>Reference tabs</h2>
          <button class="pill" onClick={onDone}>
            Done{selected.length ? ` (${selected.length})` : ''}
          </button>
        </div>
        <ul>
          {tabs.map((t) => {
            const on = selected.includes(t.id);
            return (
              <li key={t.id} class={on ? 'current' : ''}>
                <button class="tab-main" aria-pressed={on} onClick={() => onToggle(t.id)}>
                  <span class={`check ${on ? 'on' : ''}`} aria-hidden="true">
                    {on && <IconCheck size={14} />}
                  </span>
                  <Favicon src={t.faviconUrl} url={t.url} />
                  <span class="tab-text">
                    <strong>{t.title || 'Untitled'}</strong>
                    <small>{t.url}</small>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
