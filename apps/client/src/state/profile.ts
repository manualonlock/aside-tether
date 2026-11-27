import type { ProfileInfo } from '@aside-tether/protocol';
import { profileSeen, requestProfile, type Ask, type ViewIntent } from './view.ts';

/**
 * Pure profile logic of the phone (no preact, no DOM, type-only imports: `node --test` runs it):
 * which profile a new session uses, and the order of this phone's own profile switches.
 */

/** The part of `agent.options` that says which profiles exist. */
export interface ProfileCatalog {
  profiles: ProfileInfo[];
  defaultProfileId: string | null;
  /** Profile the browser stream currently shows. */
  browserProfileId: string | null;
}

/**
 * Profile for the next new session. A remembered id is used only while the bridge lists it as
 * connected; otherwise the bridge's default profile, then the one the browser is on, then the
 * first connected one (null = send no id, the bridge decides). `forget`: the remembered id is not
 * listed any more (the profile was removed), so it is dropped from storage; a listed but
 * disconnected profile stays remembered for when it is back.
 * Without a profile list (options not loaded, or the bridge could not read the profiles) nothing
 * is known about the id: it is kept, and the bridge checks it when it is used.
 */
export function resolveProfile(stored: string | null, opts: ProfileCatalog | null): { profileId: string | null; forget: boolean } {
  if (!opts?.profiles.length) return { profileId: stored ?? opts?.defaultProfileId ?? null, forget: false };
  const usable = (id: string | null) => id !== null && opts.profiles.some((p) => p.id === id && p.connected);
  if (usable(stored)) return { profileId: stored, forget: false };
  const fallback = [opts.defaultProfileId, opts.browserProfileId].find(usable) ?? opts.profiles.find((p) => p.connected)?.id ?? null;
  return { profileId: fallback, forget: stored !== null && !opts.profiles.some((p) => p.id === stored) };
}

/** This phone's own `browser.profile` requests. */
export interface ProfileSwitches {
  /** Number of the latest request; replies and errors of an older one are ignored. */
  seq: number;
  /** Profile the latest request asked for, until its reply is in; null = no switch of ours is pending. */
  pending: string | null;
}

export const noSwitch: ProfileSwitches = { seq: 0, pending: null };

/** A switch to `profileId` is being sent. */
export function requested(s: ProfileSwitches, profileId: string): ProfileSwitches {
  return { seq: s.seq + 1, pending: profileId };
}

/**
 * The request numbered `seq` got its reply or error. Only the latest one settles the switch:
 * after it the bridge's reports decide again, so a profile somebody else selects later is never
 * "corrected".
 */
export function settled(s: ProfileSwitches, seq: number): { state: ProfileSwitches; latest: boolean } {
  return seq === s.seq ? { state: { ...s, pending: null }, latest: true } : { state: s, latest: false };
}

/**
 * Opening a session: `switch` = ask the bridge for the session's profile, `stay` = the profile is
 * right (or unknown: CDP has none). While a switch of ours is pending, the profile the bridge last
 * reported says nothing (A→B→A: it still reports A while it is leaving for B), so the session's
 * profile is requested again and the newest request wins on the bridge.
 */
export function sessionProfilePlan(sessionProfile: string | undefined, s: ProfileSwitches, reported: string | null): 'switch' | 'stay' {
  if (!sessionProfile) return 'stay';
  if (s.pending !== null) return 'switch';
  return reported !== null && sessionProfile !== reported ? 'switch' : 'stay';
}

/**
 * A `driver.state` that names another profile than the one our pending switch asked for: the
 * bridge is on its way (the profile it was sent to before, A→B→A). It is not "somebody switched
 * on purpose": the tab wanted in the pending profile is kept. `caughtUp` runs when the switch settles.
 */
export const passingThrough = (s: ProfileSwitches, reported: string | null): boolean => s.pending !== null && reported !== s.pending;

/**
 * Our latest switch settled and the bridge is on `now`. A wanted tab of another profile means a
 * report was passed over while the bridge had been sent elsewhere (another phone, an agent run):
 * the same rule as for that report applies now, the tab is forgotten and `now` starts on its
 * active tab.
 */
export function caughtUp(v: ViewIntent, now: string | null): ViewIntent {
  return profileSeen(v, v.profile, now, false).view;
}

/**
 * `browser.profile` (and the new tab list) for this phone's next switch. null when a newer switch
 * was requested meanwhile: this reply or error is not shown and changes nothing.
 */
export async function switchTo(ask: Ask, box: { current: ProfileSwitches }, profileId: string): Promise<Awaited<ReturnType<typeof requestProfile>> | null> {
  box.current = requested(box.current, profileId);
  const seq = box.current.seq;
  const r = await requestProfile(ask, profileId);
  const s = settled(box.current, seq);
  box.current = s.state;
  return s.latest ? r : null;
}
