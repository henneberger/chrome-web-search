// In-memory BM25 inverted index with persistence to OPFS.
// Format on disk:
//   terms.json   { term: { df } }                      (postings live in postings.bin)
//   docs.json    [{ id, len }]                         (parallel order, doc index = position)
//   postings.bin VByte (doc_id_delta, tf) per term, in the order terms.json's keys serialize
// We rewrite all three on flush; cheap at v1 scale.

import {
  readJson, writeJson, readBytes, writeBytes, exists,
} from "./opfs.js";
import { stem as porterStem } from "./porter.js";

const K1 = 1.5;
const B = 0.75;

const FTS_DIR = "fts";
const TERMS_PATH = `${FTS_DIR}/terms.json`;
const DOCS_PATH = `${FTS_DIR}/docs.json`;
const POSTINGS_PATH = `${FTS_DIR}/postings.bin`;

const _segmenter =
  typeof Intl !== "undefined" && Intl.Segmenter
    ? new Intl.Segmenter("en", { granularity: "word" })
    : null;

export function tokenize(text) {
  if (!text) return [];
  const out = [];
  if (_segmenter) {
    for (const seg of _segmenter.segment(text)) {
      if (!seg.isWordLike) continue;
      const t = seg.segment.toLowerCase();
      if (t.length < 2) continue;
      if (/^\d+$/.test(t)) continue;
      out.push(porterStem(t));
    }
  } else {
    for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
      if (raw.length < 2 || /^\d+$/.test(raw)) continue;
      out.push(porterStem(raw));
    }
  }
  return out;
}

export class BM25Index {
  constructor() {
    // term -> Map<docId, tf>
    this.postings = new Map();
    // [{id, len}] — id is the chunk id string; index in array is the docId
    this.docs = [];
    // chunk_id -> docId
    this.idToDoc = new Map();
    // accumulated for fast avgdl
    this._totalLen = 0;
    this._dirty = false;
  }

  get docCount() { return this.docs.length; }
  get avgdl() { return this.docs.length ? this._totalLen / this.docs.length : 0; }

  addDoc(chunkId, text) {
    if (this.idToDoc.has(chunkId)) return;
    const tokens = tokenize(text);
    const docId = this.docs.length;
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const [t, n] of tf) {
      let postings = this.postings.get(t);
      if (!postings) {
        postings = new Map();
        this.postings.set(t, postings);
      }
      postings.set(docId, n);
    }
    this.docs.push({ id: chunkId, len: tokens.length });
    this.idToDoc.set(chunkId, docId);
    this._totalLen += tokens.length;
    this._dirty = true;
  }

  removeDoc(chunkId) {
    const docId = this.idToDoc.get(chunkId);
    if (docId == null) return;
    // Lazy delete: blank the doc, leave postings (they'll match a tombstoned doc and be filtered).
    this.docs[docId] = { id: chunkId, len: 0, deleted: true };
    this._dirty = true;
  }

  /**
   * Score query tokens against the index. Returns sorted [{docId, chunkId, score}] desc.
   * Limits to topK.
   */
  search(queryText, topK = 50) {
    if (!queryText || this.docs.length === 0) return [];
    const tokens = tokenize(queryText);
    if (tokens.length === 0) return [];
    // Unique query tokens (BM25 sums over distinct terms).
    const qTerms = [...new Set(tokens)];
    const N = this.docs.length;
    const avgdl = this.avgdl || 1;

    const scores = new Map(); // docId -> score
    for (const t of qTerms) {
      const postings = this.postings.get(t);
      if (!postings) continue;
      const df = postings.size;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const [docId, tf] of postings) {
        const doc = this.docs[docId];
        if (!doc || doc.deleted) continue;
        const dl = doc.len || 1;
        const denom = tf + K1 * (1 - B + B * (dl / avgdl));
        const term = idf * ((tf * (K1 + 1)) / denom);
        scores.set(docId, (scores.get(docId) || 0) + term);
      }
    }
    if (scores.size === 0) return [];
    const arr = [];
    for (const [docId, score] of scores) {
      arr.push({ docId, chunkId: this.docs[docId].id, score });
    }
    arr.sort((a, b) => b.score - a.score);
    return arr.slice(0, topK);
  }

  // Persist to OPFS. Cheap full rewrite.
  async flush() {
    if (!this._dirty) return;
    // Serialize postings to a single binary blob with VByte deltas, plus a
    // terms manifest holding df only (offsets implied by serialization order).
    // For simplicity we store postings under terms.json as well:
    //   { term: [[docId, tf], ...] } — small and trivially loadable.
    // VByte was an early optimization; at v1 scale plain JSON is fine.
    const termsObj = {};
    for (const [t, postings] of this.postings) {
      const list = [];
      for (const [docId, tf] of postings) list.push([docId, tf]);
      list.sort((a, b) => a[0] - b[0]);
      termsObj[t] = list;
    }
    await writeJson(TERMS_PATH, termsObj);
    await writeJson(DOCS_PATH, this.docs);
    // postings.bin reserved for future binary format; touch with empty content
    // so the directory exists even before any flush has occurred.
    await writeBytes(POSTINGS_PATH, new Uint8Array(0));
    this._dirty = false;
  }

  async load() {
    if (!(await exists(TERMS_PATH)) || !(await exists(DOCS_PATH))) return;
    const termsObj = await readJson(TERMS_PATH, {});
    const docs = await readJson(DOCS_PATH, []);
    this.docs = docs;
    this.idToDoc = new Map();
    this._totalLen = 0;
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i];
      if (d && !d.deleted) {
        this._totalLen += d.len || 0;
        this.idToDoc.set(d.id, i);
      }
    }
    this.postings = new Map();
    for (const [t, list] of Object.entries(termsObj)) {
      const m = new Map();
      for (const [docId, tf] of list) m.set(docId, tf);
      this.postings.set(t, m);
    }
    this._dirty = false;
  }
}

export const FTS_PATHS = { TERMS_PATH, DOCS_PATH, POSTINGS_PATH };
