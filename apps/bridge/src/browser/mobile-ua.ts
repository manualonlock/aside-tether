/**
 * Mobile User-Agent override for sites (like Google Search) that serve desktop HTML to desktop UAs
 * regardless of viewport width. Applied only to matching hosts so desktop-only web apps (e.g.
 * Microsoft Teams) do not redirect to "download the app" gates.
 */

const GOOGLE_SEARCH_HOST = /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/i;

/** True when the URL belongs to a host that needs a mobile UA to serve its mobile layout. */
export function needsMobileUa(url: string | undefined): boolean {
  if (!url) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return GOOGLE_SEARCH_HOST.test(parsed.hostname);
}

/** CDP Emulation.setUserAgentOverride params for a modern Android Chrome mobile browser. */
export function mobileUaParams(chromeVersion = '136.0.0.0') {
  const major = chromeVersion.split('.')[0] || '136';
  return {
    userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeVersion} Mobile Safari/537.36`,
    platform: 'Linux armv81',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not_A Brand', version: '24' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: chromeVersion },
        { brand: 'Google Chrome', version: chromeVersion },
        { brand: 'Not_A Brand', version: '24.0.0.0' },
      ],
      platform: 'Android',
      platformVersion: '14.0.0',
      architecture: '',
      model: 'Pixel 8',
      mobile: true,
    },
  };
}

/** Clears Emulation.setUserAgentOverride back to Chromium's real desktop UA. */
export const DESKTOP_UA_RESET = { userAgent: '' } as const;
