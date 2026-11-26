import type { DialogInfo } from '@beside/protocol';

/**
 * Pure tab-intent logic for the stream (no preact, no DOM, type-only imports: `node --test` runs it).
 *
 * Rule: the phone only asks the bridge for the tab the user chose. When that tab is gone (closed,
 * bridge restarted) it asks the user to pick one; it never lets another tab take its place.
 * A start without a tab id means "the laptop's active tab" and is used only while there is no
 * remembered tab for the current profile: the first pairing without `?tab=`, or right after a
 * profile switch.
 */
export interface ViewIntent {
  /** Tab the user chose (deep link, picker, New, session anchor); null = none yet. */
  want: string | null;
  /** Browser profile `want` belongs to; null = unknown, or the driver has no profiles (CDP). */
  profile: string | null;
  /** `want` came from opening a session, not from the picker: if it is gone, do not pop the picker. */
  soft: boolean;
  /** The wanted tab is gone: nothing is streamed until the user picks a tab. */
  needsPick: boolean;
  /** Tab the bridge streams to this phone right now. */
  streaming: string | null;
  /** Number of the latest user choice; replies that belong to an older one are ignored. */
  gen: number;
}

export const initialView = (want: string | null): ViewIntent => ({ want, profile: null, soft: false, needsPick: false, streaming: null, gen: 0 });

/** The user chose a tab (picker, session anchor) or, with null, a profile whose active tab is wanted. */
export function choose(v: ViewIntent, tabId: string | null, profile: string | null, soft = false): ViewIntent {
  return { ...v, want: tabId, profile, soft, needsPick: false, gen: v.gen + 1 };
}

/** The user started something whose tab id is not known yet (New tab): older replies no longer count. */
export function bump(v: ViewIntent): ViewIntent {
  return { ...v, gen: v.gen + 1 };
}

const remembered = (v: ViewIntent, profile: string | null) => v.want !== null && (v.profile === null || profile === null || v.profile === profile);

/**
 * What an automatic (re)start asks for: reconnect, wake, driver ready.
 * `{tabId}` = exactly the wanted tab, `{}` = the active tab (nothing remembered for this profile),
 * null = nothing: the wanted tab is gone and the user has to pick.
 */
export function autoStart(v: ViewIntent, profile: string | null): { tabId?: string } | null {
  if (!remembered(v, profile)) return {};
  return v.needsPick ? null : { tabId: v.want! };
}

/**
 * The retry one second after `view.stopped: tab_closed`: the same tab once more, unless the user
 * chose something since (`gen` moved on) or a stream is already running again.
 */
export function retryAfterClose(v: ViewIntent, genAtStop: number, profile: string | null): { tabId?: string } | null {
  return v.gen !== genAtStop || v.streaming !== null ? null : autoStart(v, profile);
}

/** A `view.start` / `tabs.activate` reply named the streamed tab; a reply to an older choice changes nothing. */
export function applied(v: ViewIntent, gen: number, tabId: string, profile: string | null): ViewIntent {
  return gen !== v.gen ? v : { ...v, want: tabId, profile, soft: false, needsPick: false };
}

/**
 * A start failed. `pick`: the wanted tab is gone, open the picker. `wait`: the same, without
 * opening it. `toast`: show the error. `ignore`: nothing to show (stale reply, or a session's
 * closed tab while another tab is still streamed).
 */
export function failed(
  v: ViewIntent,
  gen: number,
  code: string | undefined,
  tabId: string | undefined,
  profile: string | null,
): { view: ViewIntent; effect: 'pick' | 'wait' | 'toast' | 'ignore' } {
  if (gen !== v.gen) return { view: v, effect: 'ignore' };
  if (code !== 'not_found' || tabId === undefined) return { view: v, effect: 'toast' };
  // The bridge left the running stream alone: keep watching it and keep it as the wanted tab.
  if (v.streaming !== null) return { view: { ...v, want: v.streaming, profile, soft: false }, effect: v.soft ? 'ignore' : 'toast' };
  return { view: { ...v, want: tabId, profile, needsPick: true }, effect: v.soft ? 'wait' : 'pick' };
}

/** `view.started` push: this tab is streamed now (also when another device moved the shared stream). */
export function started(v: ViewIntent, tabId: string, profile: string | null): ViewIntent {
  return { ...v, want: tabId, profile, soft: false, needsPick: false, streaming: tabId };
}

/** `view.stopped` push or a lost connection: nothing is streamed to this phone. */
export function stopped(v: ViewIntent): ViewIntent {
  return v.streaming === null ? v : { ...v, streaming: null };
}

/**
 * `tabs.activate` answers `streamId: null` when the bridge is not streaming to anyone (the view
 * ended and was not resumed). The picked tab must still be shown: returns the tab to `view.start`.
 */
export function afterActivate(reply: { streamId: number | null; tabId?: string }, picked: string, visible: boolean): string | null {
  return reply.streamId === null && visible ? (reply.tabId ?? picked) : null;
}

export type DialogEvent = { type: 'connected' } | { type: 'open'; dialog: DialogInfo } | { type: 'closed'; dialogId: string };

/** Open page dialogs. A (re)connect starts from nothing: the snapshot that follows lists what is still open. */
export function reduceDialogs(list: DialogInfo[], ev: DialogEvent): DialogInfo[] {
  switch (ev.type) {
    case 'connected':
      return [];
    case 'open':
      return [...list.filter((x) => x.id !== ev.dialog.id), ev.dialog];
    case 'closed':
      return list.filter((x) => x.id !== ev.dialogId);
  }
}
