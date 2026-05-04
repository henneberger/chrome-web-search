// Tiny namespaced logger. One instance per extension context.
// Open DevTools for each context to see its logs:
//   - service worker: chrome://extensions → "Service worker" link
//   - offscreen doc:  chrome://extensions → "Inspect views: offscreen.html"
//   - side panel:     right-click panel → Inspect
//   - content script: regular page DevTools (filter by [glean])
//
// Levels: debug | info | warn | error. Toggle the level at runtime by
// setting `chrome.storage.local.glean_log_level = 'debug'` etc.

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let _level = LEVELS.info;
let _levelLoaded = false;

async function loadLevel() {
  if (_levelLoaded) return;
  _levelLoaded = true;
  try {
    const v = await chrome.storage.local.get({ glean_log_level: "info" });
    const n = LEVELS[v.glean_log_level];
    if (n) _level = n;
    chrome.storage.onChanged?.addListener?.((changes, area) => {
      if (area === "local" && changes.glean_log_level) {
        const next = LEVELS[changes.glean_log_level.newValue];
        if (next) _level = next;
      }
    });
  } catch {}
}
loadLevel();

export function makeLogger(scope) {
  const prefix = `[glean][${scope}]`;
  const at = (lvl, fn) => (...args) => {
    if (LEVELS[lvl] >= _level) fn(prefix, ...args);
  };
  return {
    debug: at("debug", console.debug.bind(console)),
    info:  at("info",  console.log.bind(console)),
    warn:  at("warn",  console.warn.bind(console)),
    error: at("error", console.error.bind(console)),
    /** Returns a stop() callback that logs duration when called. */
    time(label) {
      const start = performance.now();
      return (extra) => {
        const ms = (performance.now() - start).toFixed(1);
        if (LEVELS.info >= _level) {
          console.log(prefix, `${label} took ${ms}ms`, extra ?? "");
        }
        return Number(ms);
      };
    },
  };
}
