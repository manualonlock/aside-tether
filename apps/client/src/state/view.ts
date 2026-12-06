import type { DialogInfo, RequestParams, RequestResult, RequestType, TabInfo, VideoCodec, ViewMode, Viewport } from '@aside-tether/protocol';

/**
 * Pure tab-intent logic for the stream (no preact, no DOM, type-only imports: `node --test` runs it).
 *
 * Rule: the phone only asks the bridge for the tab the user chose. When that tab is gone (closed,
 * bridge restarted) it asks the user to pick one; it never lets another tab take its place.
 * A start without a tab id means "the laptop's active tab" and is used only while no tab is
 * remembered: the first pairing without `?tab=`, or right after a profile switch made while the
 * phone was connected. A remembered tab is never traded for the active one: when the bridge comes
 * back on another profile (restart), the user picks.
 */
export interface ViewIntent {
  /** Tab the user chose (deep link, picker, New, session anchor); null = none yet. */
  want: string | null;
  /** Browser profile `want` belongs to; null = unknown, or the driver has no profiles (CDP). */
  profile: string | null;
  /** `want` came from opening a session, not from the picker: if it is gone, do not pop the picker. */
  soft: boolean;
  /** `want` came from a `?tab=` deep link or the remembered tab on page load: if it is gone, fall back to the active tab once. */
  deepLink: boolean;
  /** With `deepLink`: `want` is the tab streamed before the app was closed, not a `?tab=` link. Means nothing once `deepLink` is false. */
  restored: boolean;
  /** The wanted tab is gone: nothing is streamed until the user picks a tab. */
  needsPick: boolean;
  /** Tab the bridge streams to this phone right now. */
  streaming: string | null;
  /** Number of the latest user choice; replies that belong to an older one are ignored. */
  gen: number;
  /** The latest choice named a tab and has not been answered yet (`applied`, `failed`). */
  pending: boolean;
  /** A request for the latest choice was sent (`view.start`, `tabs.activate`). A tab chosen with a profile switch waits for the start that follows it. */
  asked: boolean;
}

/**
 * The intent on page load. `want`: a `?tab=` deep link, or (`restored`) the tab this phone streamed
 * before the app was closed, with its `profile`. Either one falls back to the active tab when gone.
 */
export const initialView = (want: string | null, profile: string | null = null, restored = false): ViewIntent => ({
  want,
  profile: want === null ? null : profile,
  soft: false,
  deepLink: want !== null,
  restored: want !== null && restored,
  needsPick: false,
  streaming: null,
  gen: 0,
  pending: false,
  asked: false,
});

/** The user chose a tab (picker, session anchor) or, with null, a profile whose active tab is wanted. */
export function choose(v: ViewIntent, tabId: string | null, profile: string | null, soft = false): ViewIntent {
  return { ...v, want: tabId, profile, soft, deepLink: false, needsPick: false, gen: v.gen + 1, pending: tabId !== null, asked: false };
}

/** A request for the choice numbered `gen` is being sent. */
export function asking(v: ViewIntent, gen: number): ViewIntent {
  return gen !== v.gen || v.asked ? v : { ...v, asked: true };
}

/**
 * The profile switch that came with the choice numbered `gen` is through, and the chosen tab has
 * not been asked for: the bridge was on that profile already (a second session opened right after
 * the first one's switch), so it reported nothing and no start followed. The caller starts it now.
 */
export function unasked(v: ViewIntent, gen: number): boolean {
  return v.gen === gen && v.pending && !v.asked;
}

/**
 * Opening a session on the profile the bridge is on: the anchor tab to attach, or null when there
 * is nothing to do. Judged against the tab this phone asked for last, not the one on screen: while
 * another session's attach is still on its way, coming back asks for this session's tab again, and
 * that newer choice outnumbers the pending one (`gen`). A tab that is already wanted is not asked
 * for twice while its attach is on its way or it is the tab on screen. It is asked for again when
 * that attach failed and another tab is still shown, when no request was sent for it at all, or
 * when it was found gone and the user has to pick.
 */
export function sessionAnchor(v: ViewIntent, anchor: string | undefined): string | null {
  if (!anchor) return null;
  if (anchor !== v.want || v.needsPick) return anchor;
  return (v.pending && v.asked) || v.streaming === anchor ? null : anchor;
}

/** The user started something whose tab id is not known yet (New tab): older replies no longer count. */
export function bump(v: ViewIntent): ViewIntent {
  return { ...v, deepLink: false, gen: v.gen + 1, pending: false, asked: false };
}

/** `want` belongs to the profile the bridge is on (unknown profiles, and CDP without profiles, count as the same). */
const sameProfile = (v: ViewIntent, profile: string | null) => v.profile === null || profile === null || v.profile === profile;

/**
 * What an automatic (re)start asks for: reconnect, wake, driver ready.
 * `{tabId}` = exactly the wanted tab, `{}` = the active tab (no tab is remembered at all),
 * null = nothing: the wanted tab is gone and the user has to pick, or it belongs to a profile the
 * bridge is not on (a switch to it is under way, or `profileSeen` asks for a pick).
 */
export function autoStart(v: ViewIntent, profile: string | null): { tabId?: string } | null {
  if (v.want === null) return {};
  return v.needsPick || !sameProfile(v, profile) ? null : { tabId: v.want };
}

/**
 * The retry one second after `view.stopped: tab_closed`: the same tab once more, unless the user
 * chose something since (`gen` moved on) or a stream is already running again. It names the
 * remembered tab or is skipped; it never asks for "the active tab".
 */
export function retryAfterClose(v: ViewIntent, genAtStop: number, profile: string | null): { tabId: string } | null {
  if (v.gen !== genAtStop || v.streaming !== null || v.want === null) return null;
  return autoStart(v, profile) as { tabId: string } | null;
}

/**
 * The bridge reported its browser profile (`driver.state`); `was` is the one reported before.
 * `first` = the first report on this connection. Then a remembered tab of another profile means
 * the bridge came back on another profile (restart): that is recovery, the user picks a tab.
 * A change reported later was made by somebody on purpose while this phone was connected (tab
 * sheet, agent run, another phone): the old profile's tab is forgotten and the new profile starts
 * on its active tab. A profile this phone chose itself (`choose`) already matches. A tab restored
 * from the last time the app was open is dropped for the active tab instead of asking for a pick.
 */
export function profileSeen(v: ViewIntent, was: string | null, now: string | null, first: boolean): { view: ViewIntent; effect: 'pick' | 'wait' | 'none' } {
  if (v.want === null || sameProfile(v, now)) return { view: v, effect: 'none' };
  // The tab remembered from the last time the app was open belongs to another profile: the app
  // opens on the active tab of the profile the bridge is on, as it did before tabs were remembered.
  if (first && v.deepLink && v.restored) return { view: { ...v, want: null, profile: now, deepLink: false, restored: false, pending: false }, effect: 'none' };
  if (first) return v.needsPick ? { view: v, effect: 'none' } : { view: { ...v, needsPick: true }, effect: v.soft ? 'wait' : 'pick' };
  if (was === now) return { view: v, effect: 'none' }; // a status report, not a switch
  return { view: { ...v, want: null, profile: now, soft: false, needsPick: false, pending: false }, effect: 'none' };
}

/** `conn.request`. */
export type Ask = <T extends RequestType>(t: T, params: RequestParams<T>) => Promise<RequestResult<T>>;

/**
 * `auto`: a start nobody asked for (reconnect, wake, driver ready, retry). It joins a stream another
 * device is viewing instead of moving it. `explicit`: the user chose a tab; it moves the shared stream.
 */
export type StartKind = 'auto' | 'explicit';

/**
 * `view.start` for the user choice numbered `mine`. Once a newer choice exists nothing is sent
 * (a start that reaches the bridge moves the stream, whatever happens to its reply) and a reply
 * that is already on its way no longer counts. Returns the streamed tab and notice decision,
 * or null when superseded. `codec` (when the bridge lists codecs) is what this socket receives;
 * the reply's `codec` says what the bridge chose. `rejoin`: this page viewed a stream before, so an
 * automatic start joins the stream another phone views as it is instead of taking it over (B-095).
 */
export async function startFor(
  ask: Ask,
  gen: () => number,
  mine: number,
  tabId: string | undefined,
  viewport: () => Viewport,
  kind: StartKind = 'explicit',
  codec?: VideoCodec,
  mode?: ViewMode,
  rejoin = false,
): Promise<{ tabId: string; showJoinedTabNotice: boolean; codec?: VideoCodec; mode?: ViewMode } | null> {
  if (gen() !== mine) return null;
  const base = kind === 'auto' ? { tabId, viewport: viewport(), join: true, ...(rejoin ? { rejoin: true } : {}) } : { tabId, viewport: viewport() };
  const r = await ask('view.start', { ...base, ...(codec === undefined ? {} : { codec }), ...(mode === undefined ? {} : { mode }) });
  if (gen() !== mine) return null;
  return {
    tabId: r.tabId,
    showJoinedTabNotice: r.joined === true && tabId !== undefined && r.tabId !== tabId,
    ...(r.codec ? { codec: r.codec } : {}),
    ...(r.mode ? { mode: r.mode } : {}),
  };
}

/**
 * A profile switch this phone asked for (tab sheet, opening a session) failed. `before` is the
 * intent held before the `choose` numbered `gen`, `from` the profile the bridge was on then and
 * `now` the one it reports. When the bridge is still on `from`, the earlier choice is wanted again,
 * with its picker state: the remembered tab is not traded for the active one, and a tab known to
 * be gone is not asked for again. A choice made since stays, and so does the switch when the
 * bridge left `from` after all (the request timed out, the profile changed anyway).
 */
export function switchRefused(v: ViewIntent, before: ViewIntent, gen: number, from: string | null, now: string | null): ViewIntent {
  if (v.gen !== gen || now !== from) return v;
  return { ...v, want: before.want, profile: before.profile, soft: before.soft, needsPick: before.needsPick, pending: false };
}

/**
 * `browser.profile`, then the tab list of the new profile. `switched: false` only when the bridge
 * refused the switch; a tab list that cannot be read is an error to show, not a refusal
 * (`tabs.state` brings the list later).
 */
export async function requestProfile(ask: Ask, profileId: string): Promise<{ switched: boolean; tabs?: TabInfo[]; error?: Error }> {
  try {
    await ask('browser.profile', { profileId });
  } catch (e) {
    return { switched: false, error: e as Error };
  }
  try {
    return { switched: true, tabs: await ask('tabs.list', {}) };
  } catch (e) {
    return { switched: true, error: e as Error };
  }
}

/** A `view.start` / `tabs.activate` reply named the streamed tab; a reply to an older choice changes nothing. */
export function applied(v: ViewIntent, gen: number, tabId: string, profile: string | null): ViewIntent {
  return gen !== v.gen ? v : { ...v, want: tabId, profile, soft: false, deepLink: false, needsPick: false, pending: false };
}

/**
 * A start failed. `pick`: the wanted tab is gone, open the picker. `wait`: the same, without
 * opening it. `fallback`: a `?tab=` deep link no longer exists, fall back to the active tab and
 * tell the user. `toast`: show the error. `ignore`: nothing to show (stale reply, or a session's
 * closed tab while another tab is still streamed).
 */
export function failed(
  v: ViewIntent,
  gen: number,
  code: string | undefined,
  tabId: string | undefined,
  profile: string | null,
): { view: ViewIntent; effect: 'pick' | 'wait' | 'fallback' | 'toast' | 'ignore' } {
  if (gen !== v.gen) return { view: v, effect: 'ignore' };
  if (code !== 'not_found' || tabId === undefined) return { view: v.pending ? { ...v, pending: false } : v, effect: 'toast' };
  // The bridge left the running stream alone: keep watching it and keep it as the wanted tab.
  if (v.streaming !== null) return { view: { ...v, want: v.streaming, profile, soft: false, deepLink: false, pending: false }, effect: v.soft ? 'ignore' : 'toast' };
  if (v.deepLink) {
    return {
      view: { ...v, want: null, profile, soft: false, deepLink: false, needsPick: false, pending: false, asked: false, gen: v.gen + 1 },
      effect: 'fallback',
    };
  }
  return { view: { ...v, want: tabId, profile, needsPick: true, pending: false }, effect: v.soft ? 'wait' : 'pick' };
}

/**
 * `view.started` push: this tab is streamed now (also when another device moved the shared stream).
 * While the latest choice is still unanswered, a push for another tab comes from an attach asked
 * for earlier (the bridge tells the asking phone too) or from another device: the stream is noted,
 * and the tab that was chosen last stays the wanted one.
 */
export function started(v: ViewIntent, tabId: string, profile: string | null): ViewIntent {
  if (v.pending && tabId !== v.want) return { ...v, streaming: tabId };
  return { ...v, want: tabId, profile, soft: false, deepLink: false, needsPick: false, streaming: tabId };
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
