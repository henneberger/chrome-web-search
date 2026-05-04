// IndexStore — orchestrates OPFS persistence, vectors, BM25, and RRF.
// Owned by the offscreen document. One singleton per extension lifecycle.

import * as opfs from "./opfs.js";
import { l2Normalize, cosineTopK } from "./vectors.js";
import { BM25Index } from "./bm25.js";
import { fuse } from "./rrf.js";
import { makeLogger } from "../log.js";

const log = makeLogger("STORE");

const TEXT_DIM = 384;
const IMAGE_DIM = 512;

const PATHS = {
  meta: "meta.json",
  pages: "pages.jsonl",
  chunks: "chunks.jsonl",
  pageVecs: "page_vecs.f32",
  chunkVecs: "chunk_vecs.f32",
  shotsDir: "screenshots",
};

const FLUSH_EVERY = 25; // pages between BM25 flushes

const RRF_K = 60;
const RECENCY_TAU_DAYS = 60; // half-weight at ~42 days; 0 disables — set in search opts to override

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const a = crypto.getRandomValues(new Uint8Array(16));
  a[6] = (a[6] & 0x0f) | 0x40;
  a[8] = (a[8] & 0x3f) | 0x80;
  const h = [...a].map((b) => b.toString(16).padStart(2, "0"));
  return `${h.slice(0,4).join("")}-${h.slice(4,6).join("")}-${h.slice(6,8).join("")}-${h.slice(8,10).join("")}-${h.slice(10,16).join("")}`;
}

function normalizeUrl(u) {
  try {
    const url = new URL(u);
    url.hash = "";
    const params = [...url.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
    url.search = "";
    for (const [k, v] of params) url.searchParams.append(k, v);
    return url.toString();
  } catch {
    return u;
  }
}

async function sha256(text) {
  const buf = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return hex;
}

class IndexStore {
  constructor() {
    this.loaded = false;
    this.pages = new Map();          // page_id -> page row
    this.pageOrder = [];             // page_id in vector-row order
    this.chunkMeta = [];             // [{id, page_id, idx, text}]
    this.pageVecs = new Float32Array(0);
    this.chunkVecs = new Float32Array(0);
    this.fts = new BM25Index();
    this.tombstones = { pages: new Set(), chunks: new Set() }; // row indexes
    this._dedupe = new Map();        // normalized_url -> { hash, ts }
    this._writeCount = 0;
  }

  async load() {
    if (this.loaded) return;
    await opfs.ensureDir(PATHS.shotsDir);

    // pages
    const pageRows = await opfs.readJsonl(PATHS.pages);
    this.pages = new Map();
    this.pageOrder = [];
    for (const row of pageRows) {
      this.pages.set(row.id, row);
      this.pageOrder.push(row.id);
      const norm = normalizeUrl(row.url || "");
      if (norm) this._dedupe.set(norm, { hash: row.content_hash, ts: row.captured_at });
    }
    // chunk meta
    this.chunkMeta = await opfs.readJsonl(PATHS.chunks);

    // vectors — truncate to row count if mismatched (recovery from torn append).
    const pv = await opfs.readAllFloat32(PATHS.pageVecs);
    const expectedPV = this.pageOrder.length * IMAGE_DIM;
    this.pageVecs = pv.length >= expectedPV ? pv.slice(0, expectedPV) : pv.slice(0, Math.floor(pv.length / IMAGE_DIM) * IMAGE_DIM);
    if (this.pageVecs.length / IMAGE_DIM < this.pageOrder.length) {
      // Drop tail page rows whose vectors were lost.
      const keep = this.pageVecs.length / IMAGE_DIM;
      for (const id of this.pageOrder.slice(keep)) this.pages.delete(id);
      this.pageOrder = this.pageOrder.slice(0, keep);
    }

    const cv = await opfs.readAllFloat32(PATHS.chunkVecs);
    const haveChunks = Math.min(this.chunkMeta.length, Math.floor(cv.length / TEXT_DIM));
    this.chunkVecs = cv.slice(0, haveChunks * TEXT_DIM);
    this.chunkMeta = this.chunkMeta.slice(0, haveChunks);

    await this.fts.load();
    this.loaded = true;
    log.info("loaded", this.stats());
  }

  stats() {
    return {
      pages: this.pageOrder.length,
      chunks: this.chunkMeta.length,
      fts_terms: this.fts.postings.size,
      fts_docs: this.fts.docCount,
    };
  }

  /**
   * record:
   *  { url, title, full_text, screenshot_png_b64, image_embedding(Array<number>),
   *    chunks: [{idx, text, embedding(Array<number>)}] }
   */
  async ingest(record) {
    await this.load();
    const captured_at = Date.now();
    const url = record.url;
    const norm = normalizeUrl(url);
    const hash = await sha256(record.full_text || "");
    const prior = this._dedupe.get(norm);
    if (prior && prior.hash === hash && captured_at - (prior.ts || 0) < 24 * 3600 * 1000) {
      log.debug("dedup hit", url);
      return { ok: true, deduped: true };
    }

    const id = uuid();
    let screenshot_path = "";
    if (record.screenshot_png_b64) {
      screenshot_path = `${PATHS.shotsDir}/${id}.png`;
      const bytes = b64ToBytes(record.screenshot_png_b64);
      await opfs.writeBytes(screenshot_path, bytes);
    }

    // Normalize incoming vectors (defensive — embedder also normalizes).
    const imgEmb = Float32Array.from(record.image_embedding || new Array(IMAGE_DIM).fill(0));
    if (imgEmb.length !== IMAGE_DIM) {
      return { ok: false, error: `image_embedding dim ${imgEmb.length} != ${IMAGE_DIM}` };
    }
    l2Normalize(imgEmb);

    const validChunks = [];
    for (const c of record.chunks || []) {
      const v = Float32Array.from(c.embedding || []);
      if (v.length !== TEXT_DIM) continue;
      l2Normalize(v);
      validChunks.push({ idx: c.idx, text: c.text, vec: v });
    }

    const text_summary = (record.full_text || "").split(/\s+/).slice(0, 300).join(" ").slice(0, 2000);
    const pageRow = {
      id,
      url,
      title: record.title || url,
      captured_at,
      screenshot_path,
      content_hash: hash,
      text_summary,
      chunk_count: validChunks.length,
    };

    // Persist vectors first (binary, no JSON overhead). On crash a torn float
    // file gets truncated on next load; row jsonl appended after.
    if (validChunks.length) {
      const flat = new Float32Array(validChunks.length * TEXT_DIM);
      for (let i = 0; i < validChunks.length; i++) {
        flat.set(validChunks[i].vec, i * TEXT_DIM);
      }
      await opfs.appendFloat32(PATHS.chunkVecs, flat);
    }
    await opfs.appendFloat32(PATHS.pageVecs, imgEmb);

    // Then row-level metadata (jsonl) and FTS updates.
    await opfs.appendJsonl(PATHS.pages, pageRow);
    for (const c of validChunks) {
      const chunkId = `${id}:${c.idx}`;
      await opfs.appendJsonl(PATHS.chunks, {
        id: chunkId, page_id: id, idx: c.idx, text: c.text,
      });
      this.chunkMeta.push({ id: chunkId, page_id: id, idx: c.idx, text: c.text });
      this.fts.addDoc(chunkId, c.text);
    }

    this.pages.set(id, pageRow);
    this.pageOrder.push(id);
    this._dedupe.set(norm, { hash, ts: captured_at });

    // Append to in-memory vector buffers.
    if (validChunks.length) {
      const grown = new Float32Array(this.chunkVecs.length + validChunks.length * TEXT_DIM);
      grown.set(this.chunkVecs);
      for (let i = 0; i < validChunks.length; i++) {
        grown.set(validChunks[i].vec, this.chunkVecs.length + i * TEXT_DIM);
      }
      this.chunkVecs = grown;
    }
    {
      const grown = new Float32Array(this.pageVecs.length + IMAGE_DIM);
      grown.set(this.pageVecs);
      grown.set(imgEmb, this.pageVecs.length);
      this.pageVecs = grown;
    }

    this._writeCount++;
    if (this._writeCount % FLUSH_EVERY === 0) {
      const stop = log.time(`fts flush at write #${this._writeCount}`);
      await this.fts.flush();
      stop();
    }
    log.info(`ingested ${url} (${validChunks.length} chunks, total pages=${this.pageOrder.length})`);
    return { ok: true, page_id: id, chunks: validChunks.length };
  }

  /**
   * opts: { query_text, text_embedding, clip_text_embedding, k, tau }
   */
  async search(opts) {
    await this.load();
    const k = opts.k || 10;
    const pool = Math.max(k * 4, 20);
    const tau = opts.tau == null ? RECENCY_TAU_DAYS : opts.tau;

    // BM25 (chunk-level, rolled to page).
    const tBm = performance.now();
    const bm25Hits = this.fts.search(opts.query_text || "", pool * 2);
    log.debug(`bm25 ${bm25Hits.length} chunk hits in ${(performance.now() - tBm).toFixed(1)}ms`);
    const bm25Pages = uniqueByPage(bm25Hits.map((h) => {
      const meta = this.chunkMeta[h.docId];
      return meta ? meta.page_id : null;
    })).slice(0, pool);

    // Vector text (chunk-level, rolled to page).
    let vecTextPages = [];
    if (opts.text_embedding && this.chunkVecs.length) {
      const q = Float32Array.from(opts.text_embedding);
      l2Normalize(q);
      const tV = performance.now();
      const top = cosineTopK(this.chunkVecs, TEXT_DIM, q, pool * 2);
      vecTextPages = uniqueByPage(top.map((t) => this.chunkMeta[t.idx]?.page_id)).slice(0, pool);
      log.debug(`vec_text ${vecTextPages.length} pages in ${(performance.now() - tV).toFixed(1)}ms`);
    }

    // Vector image (page-level).
    let vecImagePages = [];
    if (opts.clip_text_embedding && this.pageVecs.length) {
      const q = Float32Array.from(opts.clip_text_embedding);
      l2Normalize(q);
      const tV = performance.now();
      const top = cosineTopK(this.pageVecs, IMAGE_DIM, q, pool);
      vecImagePages = top.map((t) => this.pageOrder[t.idx]).filter(Boolean);
      log.debug(`vec_image ${vecImagePages.length} pages in ${(performance.now() - tV).toFixed(1)}ms`);
    }

    // Build map of best chunk per page (for snippet).
    const bestChunkByPage = new Map();
    for (const h of bm25Hits) {
      const meta = this.chunkMeta[h.docId];
      if (!meta) continue;
      if (!bestChunkByPage.has(meta.page_id)) bestChunkByPage.set(meta.page_id, meta);
    }

    // Fuse.
    const fused = fuse({
      signals: { bm25: bm25Pages, vec_text: vecTextPages, vec_image: vecImagePages },
      pageMeta: this.pages,
      k: RRF_K,
      tau,
    });

    // Hydrate.
    const out = [];
    for (const f of fused.slice(0, k)) {
      const p = this.pages.get(f.pageId);
      if (!p) continue;
      const snippet = bestChunkByPage.get(f.pageId)?.text || p.text_summary || "";
      out.push({
        page_id: f.pageId,
        url: p.url,
        title: p.title,
        captured_at: p.captured_at,
        screenshot_path: p.screenshot_path,
        snippet,
        score: f.score,
        signals: f.signals,
      });
    }
    return { ok: true, results: out };
  }

  async getScreenshot(pageId) {
    const p = this.pages.get(pageId);
    if (!p?.screenshot_path) return null;
    if (!(await opfs.exists(p.screenshot_path))) return null;
    const bytes = await opfs.readBytes(p.screenshot_path);
    return bytesToB64(bytes);
  }

  async flush() { await this.fts.flush(); }
}

function uniqueByPage(pageIds) {
  const seen = new Set();
  const out = [];
  for (const id of pageIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

let _instance = null;
export function getStore() {
  if (!_instance) _instance = new IndexStore();
  return _instance;
}

export { TEXT_DIM, IMAGE_DIM };
