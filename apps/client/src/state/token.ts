/**
 * The pairing token in a `#token=` URL hash. `found` says the hash carried one (so it is stripped
 * from the address bar); a malformed value (URIError) gives `token: null` instead of throwing.
 */
export function tokenFromHash(hash: string): { found: boolean; token: string | null } {
  const m = /[#&]token=([^&]+)/.exec(hash);
  if (!m) return { found: false, token: null };
  try {
    return { found: true, token: decodeURIComponent(m[1]!) };
  } catch {
    return { found: true, token: null };
  }
}

/**
 * The bridge rejected `rejected` (close code 4001). The storage is shared by every tab of the
 * origin, so only that token is removed: another tab may have paired again meanwhile. Returns the
 * newer token that is stored then (this tab connects with it), or null when there is none.
 */
export function forgetToken(storage: Pick<Storage, 'getItem' | 'removeItem'>, key: string, rejected: string): string | null {
  const stored = storage.getItem(key);
  if (stored && stored !== rejected) return stored;
  storage.removeItem(key);
  return null;
}

/**
 * What this page connects with. `unproven`: the token of a pairing link opened while another token
 * was stored. It is used for the connection, but the stored token stays until the bridge takes the
 * link's (`welcomed`): an old link cannot unpair a phone that is paired. `notice`: text to show once.
 */
export interface Pairing {
  token: string | null;
  unproven: boolean;
  notice?: string;
}

export const OLD_LINK_NOTICE = 'This pairing link is old — still paired.';

type TokenStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/** A pairing link was opened. With nothing else stored its token is stored at once: there is nothing to keep. */
export function pairWithLink(storage: TokenStorage, key: string, link: string): Pairing {
  const stored = storage.getItem(key);
  if (stored && stored !== link) return { token: link, unproven: true };
  storage.setItem(key, link);
  return { token: link, unproven: false };
}

/** The bridge took the token (`welcome`): a link's token replaces the stored one now. */
export function welcomed(storage: TokenStorage, key: string, p: Pairing): Pairing {
  if (!p.unproven || !p.token) return p;
  storage.setItem(key, p.token);
  return { token: p.token, unproven: false };
}

/**
 * The bridge rejected the token (close code 4001). A link's token goes back to the stored one, with a
 * notice; the stored one is handled by `forgetToken`. `token: null` = nothing left to connect with.
 */
export function rejected(storage: TokenStorage, key: string, p: Pairing): Pairing {
  const other = p.token ? forgetToken(storage, key, p.token) : null;
  if (!other) return { token: null, unproven: false };
  return p.unproven ? { token: other, unproven: false, notice: OLD_LINK_NOTICE } : { token: other, unproven: false };
}

/** The user unpairs this phone: the stored token goes, and so does a link's token that is on trial. */
export function unpaired(storage: TokenStorage, key: string): Pairing {
  storage.removeItem(key);
  return { token: null, unproven: false };
}
