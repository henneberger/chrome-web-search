// Service worker: capture orchestrator + message router.
// All persistence and embedding lives in the offscreen document.

import { makeLogger } from "./lib/log.js";

const log = makeLogger("SW");
const OFFSCREEN_PATH = "offscreen.html";
const CAPTURE_DEBOUNCE_MS = 1500;
const READY_TIMEOUT_MS = 30_000;

const pending = new Map(); // tabId -> timeout
let offscreenReadyPromise = null;
let lastReadyPayload = null; // {state, error}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "OFFSCREEN_READY") {
    lastReadyPayload = { state: msg.state, error: msg.error };
    log.info("offscreen broadcast READY", lastReadyPayload);
  }
});

// The action button now opens a popup (manifest.action.default_popup);
// nothing for us to do on click.

chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (info.status !== "complete") return;
  if (!tab.url || !/^https?:/.test(tab.url)) {
    log.debug("skip: non-http url", tab.url);
    return;
  }
  if (isPdfUrl(tab.url)) {
    log.info("skip: PDF", tab.url);
    return;
  }
  if (pending.has(tabId)) clearTimeout(pending.get(tabId));
  pending.set(
    tabId,
    setTimeout(() => {
      pending.delete(tabId);
      capture(tab).catch((e) => log.warn("capture failed:", e));
    }, CAPTURE_DEBOUNCE_MS),
  );
});

async function capture(tab) {
  const settings = await getSettings();
  if (settings.paused) {
    log.debug("skip: paused", tab.url);
    return;
  }
  if (isExcluded(tab.url, settings.excludePatterns)) {
    log.debug("skip: excluded", tab.url);
    return;
  }

  const stop = log.time(`capture ${tab.url}`);
  const [textResp, screenshotDataUrl] = await Promise.all([
    chrome.tabs.sendMessage(tab.id, { type: "EXTRACT_TEXT" }).catch((e) => {
      log.warn("content script unreachable", e?.message || e);
      return null;
    }),
    chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" }).catch((e) => {
      log.warn("screenshot failed", e?.message || e);
      return null;
    }),
  ]);
  if (!textResp?.text) {
    log.info("skip: no text", { url: tab.url, resp: textResp });
    return;
  }
  if (textResp.text.length < 200) {
    log.info("skip: text too short", { url: tab.url, len: textResp.text.length, strategy: textResp.strategy });
    return;
  }
  log.info(`extracted ${textResp.text.length} chars via ${textResp.strategy}`, tab.url);

  await ensureOffscreenReady();
  const result = await chrome.runtime.sendMessage({
    type: "INGEST_PAGE",
    url: tab.url,
    title: tab.title || textResp.title || tab.url,
    full_text: textResp.text,
    screenshotDataUrl,
    chunkSize: settings.chunkSize,
    chunkOverlap: settings.chunkOverlap,
    textModel: settings.textModel,
    clipModel: settings.clipModel,
  });
  stop({ ok: result?.ok, chunks: result?.chunks, deduped: result?.deduped });
  if (!result?.ok) {
    log.warn("ingest failed", result);
  } else if (result.deduped) {
    log.debug("deduped", tab.url);
  }
}

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument?.()) return;
  log.info("creating offscreen document");
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_PATH,
    reasons: ["WORKERS"],
    justification: "Run ONNX models and persist the search index in OPFS.",
  });
}

async function ensureOffscreenReady() {
  if (lastReadyPayload?.state === "ready") return lastReadyPayload;
  if (!offscreenReadyPromise) {
    offscreenReadyPromise = (async () => {
      await ensureOffscreen();
      // Either we already saw a READY broadcast (race), or we poll.
      const start = Date.now();
      while (Date.now() - start < READY_TIMEOUT_MS) {
        const ping = await chrome.runtime
          .sendMessage({ type: "OFFSCREEN_PING" })
          .catch(() => null);
        if (ping?.state) {
          lastReadyPayload = { state: ping.state, error: ping.error };
          if (ping.state === "ready" || ping.state === "failed") return lastReadyPayload;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      lastReadyPayload = { state: "timeout", error: "offscreen never reported ready" };
      return lastReadyPayload;
    })();
  }
  const result = await offscreenReadyPromise;
  if (result.state !== "ready") {
    // Reset so a future call retries instead of permanently caching the failure.
    offscreenReadyPromise = null;
  }
  return result;
}

async function getSettings() {
  return chrome.storage.local.get({
    paused: false,
    chunkSize: 512,
    chunkOverlap: 64,
    excludePatterns: ["chrome://", "chrome-extension://", "about:"],
    ollamaUrl: "http://localhost:11434",
    ollamaModel: "gemma3:4b",
    textModel: "Xenova/all-MiniLM-L6-v2",
    clipModel: "Xenova/clip-vit-base-patch16",
  });
}

function isExcluded(url, patterns) {
  return (patterns || []).some((p) => url.startsWith(p));
}

function isPdfUrl(url) {
  try {
    const u = new URL(url);
    return /\.pdf(?:$|[?#])/i.test(u.pathname) || u.pathname.endsWith(".pdf");
  } catch {
    return /\.pdf(?:$|[?#])/i.test(url);
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "ENSURE_OFFSCREEN") {
    ensureOffscreenReady().then(sendResponse);
    return true;
  }
});
