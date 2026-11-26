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
