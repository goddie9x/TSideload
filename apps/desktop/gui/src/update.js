// Pure update-check logic for the TSideload desktop GUI.
//
// Distribution channel: GitHub Releases of the public repo
// goddie9x/TSideload, desktop builds tagged `desktop-vX.Y.Z`.
// (iOS builds use `ios-v*`, the manual MSIX release used
// `tsideload-v*` — neither is a desktop update.)
//
// Kept dependency-free and DOM-free so it can be unit-tested with
// plain Node (`require`) as well as loaded in the webview.
(function (root) {
  "use strict";

  var DESKTOP_TAG = /^desktop-v(\d+)\.(\d+)\.(\d+)$/;

  // "1.2.3" / "v1.2.3" -> [1, 2, 3]; anything else -> null.
  function parseVersion(value) {
    if (typeof value !== "string") return null;
    var m = value.trim().match(/^v?(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }

  // -1 / 0 / 1, or null when either side is not a plain X.Y.Z version.
  function compareVersions(a, b) {
    var pa = parseVersion(a);
    var pb = parseVersion(b);
    if (!pa || !pb) return null;
    for (var i = 0; i < 3; i++) {
      if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
    }
    return 0;
  }

  // Newest published (non-draft, non-prerelease) desktop release from a
  // GitHub Releases API payload, or null when there is none.
  function pickLatestDesktopRelease(releases) {
    if (!Array.isArray(releases)) return null;
    var best = null;
    releases.forEach(function (rel) {
      if (!rel || rel.draft || rel.prerelease) return;
      var m = typeof rel.tag_name === "string" && rel.tag_name.match(DESKTOP_TAG);
      if (!m) return;
      var version = m[1] + "." + m[2] + "." + m[3];
      if (!best || compareVersions(version, best.version) > 0) {
        best = { version: version, tag: rel.tag_name, url: rel.html_url || "" };
      }
    });
    return best;
  }

  // Decide what the UI should say. `currentVersion` may be null when the
  // app version is unknown (e.g. previewing the frontend in a browser):
  // the latest release is still reported, just without a comparison.
  function evaluateUpdate(currentVersion, releases) {
    var latest = pickLatestDesktopRelease(releases);
    if (!latest) return { status: "no_release", latest: null };
    var cmp = compareVersions(currentVersion, latest.version);
    if (cmp === null) return { status: "unknown_current", latest: latest };
    return { status: cmp < 0 ? "update_available" : "up_to_date", latest: latest };
  }

  var api = {
    parseVersion: parseVersion,
    compareVersions: compareVersions,
    pickLatestDesktopRelease: pickLatestDesktopRelease,
    evaluateUpdate: evaluateUpdate
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  root.TSideloadUpdate = api;
})(typeof window !== "undefined" ? window : globalThis);
