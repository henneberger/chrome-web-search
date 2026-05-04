# Glean Web — setup

The whole stack runs inside the Chrome extension. No Python, no Node host, no
external services beyond a locally-running Ollama for query rewrite + answer.

## 1. Build the extension bundle

```bash
cd extension
npm install
npm run build         # bundles transformers.js + Readability + copies ORT wasm
```

This produces `extension/vendor/transformers.js`, `extension/vendor/Readability.js`,
and `extension/wasm/*.wasm`. Re-run after upgrading dependencies.

**You must run the build before loading the extension** — Chrome will fail to
inject the content script if `vendor/Readability.js` is missing.

## 2. Load the extension in Chrome

- `chrome://extensions` → **Developer mode** → **Load unpacked** → select the
  `extension/` directory.
- Pin the extension; click the icon to open the popup.
- Note the **extension ID** on the extensions page (you'll need it for Ollama).

## 3. Configure Ollama

Used for query rewrite + Glean-style answer synthesis.

### 3a. Install + pull a model

```bash
ollama pull gemma3:4b   # or whatever model you set in Settings
```

### 3b. Allow chrome-extension origins (REQUIRED)

By default Ollama returns **403 Forbidden** to requests from
`chrome-extension://<id>` because they're not from a localhost origin. Set
`OLLAMA_ORIGINS` so it accepts the extension:

**macOS — recommended (persists across reboots):**

```bash
launchctl setenv OLLAMA_ORIGINS "chrome-extension://*"
# Quit Ollama completely (menu bar → Quit), then relaunch the app.
```

**Linux (systemd):**

```bash
sudo systemctl edit ollama
# add under [Service]:
#   Environment="OLLAMA_ORIGINS=chrome-extension://*"
sudo systemctl restart ollama
```

**One-shot for terminal:**

```bash
OLLAMA_ORIGINS="chrome-extension://*" ollama serve
```

If you see `ollama 403 (CORS/origin blocked)` in the popup, this step is
why.

## 4. Use it

- Browse normally. Every page is captured (debounced 1.5 s after load).
  - Text is extracted via Mozilla Readability (article-style content) with a
    visible-DOM fallback for pages Readability rejects (search results,
    dashboards, GitHub issues, etc.).
  - The screenshot is embedded with CLIP, chunks with MiniLM.
- PDFs are skipped (no DOM to extract from).
- Click the extension icon to open the popup and search your history.

## Debugging

Each context has its own DevTools console. Logs are namespaced — search by
`[glean]`.

| Where the log lives | How to open its DevTools |
|---|---|
| `[glean][SW]` — capture orchestration | `chrome://extensions` → click **service worker** under the extension |
| `[glean][OFFSCREEN]` — embeddings + IndexStore | `chrome://extensions` → **Inspect views: offscreen.html** |
| `[glean][PANEL]` — search UI | Right-click the popup → **Inspect** |
| `[glean][CONTENT]` — page text extraction | Regular page DevTools → Console (filter by `[glean]`) |
| `[glean][STORE]`, `[glean][LLM]` — same as their host context | (offscreen / panel) |

### Change log verbosity

Default level is `info`. To see `debug`:

```js
// Run in any extension context's DevTools console:
chrome.storage.local.set({ glean_log_level: "debug" })
```

Levels: `debug` < `info` < `warn` < `error`.

### Common errors and what they mean

- **`ollama 403 (CORS/origin blocked)`** — Step 3b not done. Fix `OLLAMA_ORIGINS`.
- **`ollama unreachable at http://localhost:11434/...`** — Ollama isn't running.
  Run `ollama serve` (or open the menu-bar app on macOS).
- **`Index not ready: transformers.js failed to load`** in the popup —
  `npm run build` wasn't run, or the build is stale. Re-run from `extension/`.
- **`Index not ready: state=loading_data`** — the offscreen doc is still
  reading OPFS. Refresh the popup after a few seconds.
- **403 in offscreen Network tab against `huggingface.co`** — model download
  rate-limited or blocked. Try a different model id in Settings (e.g.
  `Xenova/bge-small-en-v1.5` for text). Models are cached in IndexedDB after
  first successful load.
- **No results / empty index** — check `[glean][SW]` logs while browsing. Likely
  causes: `skip: PDF`, `skip: text too short` (page text < 200 chars), or
  ingest errors logged in `[glean][OFFSCREEN]`.

## Where the data lives

OPFS (Origin Private File System), under the extension's origin. Not visible
in your home directory — Chrome stores it under the profile path under an
opaque name. Layout:

```
/glean-web/
  pages.jsonl
  chunks.jsonl
  page_vecs.f32          # CLIP image embeddings
  chunk_vecs.f32         # MiniLM text-chunk embeddings
  fts/
    terms.json
    docs.json
    postings.bin         # reserved for future binary postings
  screenshots/
    {page_id}.png
```

To wipe the index from the popup DevTools:

```js
chrome.runtime.sendMessage({ type: "WIPE" })
// then reload the extension
```

Or `chrome://extensions` → remove + re-add the extension.

## Settings (popup footer → Settings)

- Pause capture
- Chunk size / overlap (words)
- Text embedding model (default `Xenova/all-MiniLM-L6-v2`, 384-dim)
- Image embedding model (default `Xenova/clip-vit-base-patch16`, 512-dim)
- Ollama URL + model
- URL exclude prefixes

Changing embedding models invalidates the index dimensions — wipe OPFS and
restart capture.
