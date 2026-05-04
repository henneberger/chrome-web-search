// Offscreen document: owns ONNX runtime + the IndexStore.
//
// IMPORTANT: we register the runtime.onMessage listener immediately, then
// dynamically import the heavy modules. If transformers.js or the store
// fail to load (most commonly: `npm run build` was never run in extension/,
// so vendor/transformers.js is missing), the listener still answers and
// surfaces a real error to the side panel instead of silently timing out.

const TAG = "[glean][OFFSCREEN]";
const log  = (...a) => console.log(TAG, ...a);
const warn = (...a) => console.warn(TAG, ...a);
const err  = (...a) => console.error(TAG, ...a);

let transformers = null;       // { pipeline, env, RawImage }
let storeMod = null;           // { getStore }
let store = null;
let initError = null;
let initState = "starting";    // starting | loading_transformers | loading_store | loading_data | ready | failed

const startedAt = performance.now();

let textPipePromise = null;
let clipImagePipePromise = null;
let clipTextEncoderPromise = null; // { tokenizer, model } pair
let loadedTextModel = null;
let loadedClipModel = null;
let loadedClipTextModel = null;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg?.type) {
        case "OFFSCREEN_PING":
          sendResponse({ ok: true, state: initState, error: initError });
          return;
        case "INGEST_PAGE":
          sendResponse(await handleIngest(msg));
          return;
        case "EMBED_QUERY":
          sendResponse(await handleEmbedQuery(msg));
          return;
        case "SEARCH":
          sendResponse(await handleSearch(msg));
          return;
        case "STATS":
          sendResponse(await handleStats());
          return;
        case "GET_SCREENSHOT":
          sendResponse(await handleScreenshot(msg));
          return;
        case "FLUSH":
          if (store) await store.flush();
          sendResponse({ ok: true });
          return;
        case "WIPE":
          sendResponse(await handleWipe());
          return;
        default:
          // Not for us (could be a SW-targeted msg). Stay silent.
          return;
      }
    } catch (e) {
      err("handler threw", e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});

(async function init() {
  try {
    initState = "loading_transformers";
    log("loading transformers.js…");
    transformers = await import("./vendor/transformers.js");
    transformers.env.allowRemoteModels = true;
    transformers.env.allowLocalModels = false;
    transformers.env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL("wasm/");
  } catch (e) {
    initError =
      `transformers.js failed to load (${e?.message || e}). ` +
      `Did you run 'npm install && npm run build' in extension/?`;
    err(initError);
    initState = "failed";
    broadcastReady();
    return;
  }

  try {
    initState = "loading_store";
    log("loading IndexStore module…");
    storeMod = await import("./lib/store/index.js");
    store = storeMod.getStore();
    initState = "loading_data";
    const t0 = performance.now();
    await store.load();
    const ms = (performance.now() - t0).toFixed(1);
    const s = store.stats();
    log(`IndexStore ready in ${ms}ms`, s);
  } catch (e) {
    initError = `IndexStore load failed: ${e?.message || e}`;
    err(initError, e);
    initState = "failed";
    broadcastReady();
    return;
  }

  initState = "ready";
  const total = (performance.now() - startedAt).toFixed(1);
  log(`offscreen ready in ${total}ms`);
  broadcastReady();
})();

function broadcastReady() {
  chrome.runtime
    .sendMessage({ type: "OFFSCREEN_READY", state: initState, error: initError })
    .catch(() => {});
}

function ensureReady() {
  if (initState === "ready") return null;
  if (initState === "failed") return { ok: false, error: initError, state: initState };
  return { ok: false, error: `offscreen not ready (state=${initState})`, state: initState };
}

// Settings come from the sender (SW / side panel). chrome.storage isn't
// reliably available in offscreen docs in some Chrome configurations, so we
// don't read it here.
const DEFAULT_MODELS = {
  textModel: "Xenova/all-MiniLM-L6-v2",
  clipModel: "Xenova/clip-vit-base-patch16",
};

function pickModels(msg) {
  return {
    textModel: msg?.textModel || DEFAULT_MODELS.textModel,
    clipModel: msg?.clipModel || DEFAULT_MODELS.clipModel,
  };
}

async function getTextPipe(model) {
  if (!textPipePromise || loadedTextModel !== model) {
    loadedTextModel = model;
    log(`loading text encoder ${model}…`);
    textPipePromise = transformers.pipeline("feature-extraction", model, { quantized: true });
  }
  return textPipePromise;
}

async function getClipImagePipe(model) {
  if (!clipImagePipePromise || loadedClipModel !== model) {
    loadedClipModel = model;
    log(`loading CLIP image encoder ${model}…`);
    clipImagePipePromise = transformers.pipeline("image-feature-extraction", model, { quantized: true });
  }
  return clipImagePipePromise;
}

// CLIP's text side cannot be loaded via the generic feature-extraction
// pipeline — that path expects pixel_values because it loads the multimodal
// graph. We instantiate the text-only classes directly.
async function getClipTextEncoder(model) {
  if (clipTextEncoderPromise && loadedClipTextModel === model) {
    return clipTextEncoderPromise;
  }
  loadedClipTextModel = model;
  log(`loading CLIP text encoder ${model}…`);
  clipTextEncoderPromise = (async () => {
    const tokenizer = await transformers.AutoTokenizer.from_pretrained(model);
    const textModel = await transformers.CLIPTextModelWithProjection.from_pretrained(
      model, { quantized: true },
    );
    return { tokenizer, model: textModel };
  })();
  return clipTextEncoderPromise;
}

async function embedText(model, texts) {
  const pipe = await getTextPipe(model);
  const out = [];
  for (const t of texts) {
    const tensor = await pipe(t, { pooling: "mean", normalize: true });
    out.push(Array.from(tensor.data));
  }
  return out;
}

async function embedImage(model, dataUrl) {
  if (!dataUrl) return null;
  const pipe = await getClipImagePipe(model);
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
  const raw = new transformers.RawImage(
    new Uint8ClampedArray(imageData.data.buffer),
    bitmap.width, bitmap.height, 4,
  );
  const tensor = await pipe(raw, { pooling: "mean", normalize: true });
  return Array.from(tensor.data);
}

async function embedClipText(model, text) {
  const { tokenizer, model: textModel } = await getClipTextEncoder(model);
  const inputs = await tokenizer([text], { padding: true, truncation: true });
  const { text_embeds } = await textModel(inputs);
  // text_embeds: Tensor of shape [1, projection_dim]. L2-normalize for cosine.
  const v = Array.from(text_embeds.data);
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

async function handleIngest(msg) {
  const notReady = ensureReady();
  if (notReady) return notReady;
  const { url, title, full_text, screenshotDataUrl, chunkSize, chunkOverlap } = msg;
  const settings = pickModels(msg);
  const { chunk } = await import("./lib/chunker.js");
  const chunks = chunk(full_text, chunkSize, chunkOverlap);
  log(`ingest "${title || url}": ${chunks.length} chunks`);

  const tEmb = performance.now();
  const [textEmbs, imageEmb] = await Promise.all([
    chunks.length ? embedText(settings.textModel, chunks.map((c) => c.text)) : [],
    embedImage(settings.clipModel, screenshotDataUrl),
  ]);
  log(`embedded in ${(performance.now() - tEmb).toFixed(1)}ms`);

  const screenshot_png_b64 = screenshotDataUrl ? screenshotDataUrl.split(",")[1] : null;
  const tIng = performance.now();
  const r = await store.ingest({
    url, title, full_text, screenshot_png_b64,
    image_embedding: imageEmb || new Array(512).fill(0),
    chunks: chunks.map((c, i) => ({ idx: c.idx, text: c.text, embedding: textEmbs[i] })),
  });
  log(`ingest persisted in ${(performance.now() - tIng).toFixed(1)}ms`, r);
  return r;
}

async function handleEmbedQuery(msg) {
  const notReady = ensureReady();
  if (notReady) return notReady;
  const settings = pickModels(msg);
  const t0 = performance.now();
  const [t, ct] = await Promise.all([
    embedText(settings.textModel, [msg.text]).then((a) => a[0]),
    embedClipText(settings.clipModel, msg.text),
  ]);
  log(`embed query "${msg.text}" in ${(performance.now() - t0).toFixed(1)}ms`);
  return { ok: true, textEmbedding: t, clipTextEmbedding: ct };
}

async function handleSearch(msg) {
  const notReady = ensureReady();
  if (notReady) return notReady;
  const t0 = performance.now();
  const r = await store.search(msg.opts);
  log(`search returned ${r.results?.length ?? 0} results in ${(performance.now() - t0).toFixed(1)}ms`);
  return r;
}

async function handleStats() {
  if (!store) {
    return { ok: false, error: initError || `not ready (state=${initState})`, state: initState };
  }
  return { ok: true, state: initState, ...store.stats() };
}

async function handleScreenshot(msg) {
  if (!store) return { ok: false, error: initError };
  const b64 = await store.getScreenshot(msg.pageId);
  return b64 ? { ok: true, b64 } : { ok: false };
}

async function handleWipe() {
  // Delete the whole /glean-web/ tree from OPFS, then reload the doc.
  const root = await navigator.storage.getDirectory();
  await root.removeEntry("glean-web", { recursive: true }).catch(() => {});
  log("wiped OPFS /glean-web/");
  return { ok: true, restartRequired: true };
}
