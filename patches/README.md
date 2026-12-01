# Site patches

CSS and JS that make desktop-only sites usable from the phone. The bridge applies them to the streamed
tab only while a phone views it and removes them on view stop, hand back, a switch to another tab or
bridge shutdown, so the laptop sees the site unchanged. HTML mode cleans up after itself the same way.

- Name a file after the host: `teams.cloud.microsoft.css`, `intranet.example.com.js`. A file for
  `example.com` also covers its subdomains; the most specific host wins.
- CSS goes in through a constructed stylesheet (`adoptedStyleSheets`), so the site's CSP does not block it.
- JS runs once per document. To undo itself on removal, it sets `window.__tetherPatchCleanup = () => …`.
- While a patch is on, `<html>` has the `data-tether-phone` attribute.
- Files are reread every time a stream starts, so an edit takes effect on the next tab switch, with no restart.
- `TETHER_SITE_PATCHES=/other/dir` uses another directory; `TETHER_SITE_PATCHES=off` disables patches.
  Only the REPL driver (the default) applies them.
