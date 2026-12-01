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
