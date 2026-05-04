# Glean Web — Spec

A Chrome extension that captures every web page you visit, embeds the text +
screenshot, indexes both into a hybrid (lexical + dense + multimodal) search
store, and answers natural-language questions about your browsing history with
cited sources.

This extension is fully self contained. It does not use python, node, or any other server. We are fully committed to a fully self-contained
in-extension implementation written in plain JavaScript.

## 1. Settled constraints

- **Fully self-contained.** No native messaging host, no separate language
  runtime, no compiled WASM extension we maintain. The only WASM in play is
  the ONNX runtime for embeddings (already required) and whatever the browser
  ships with.
- **No external services.** Embeddings run locally via transformers.js / ORT.
  Query rewrite and answer synthesis run locally via Ollama
  (`http://localhost:11434`) — Ollama is the user's, not part of our package.
- **Storage in OPFS.** The Origin Private File System is the only persistent
  filesystem the extension can write to. Files are not visible via `ls`; they
  live under Chrome's profile directory under opaque paths. Acceptable
  consequence of "fully self-contained."
- **Hybrid retrieval.** Three signals fused with Reciprocal Rank Fusion:
  1. BM25 over text chunks (lexical)
  2. Cosine similarity over text-chunk embeddings (semantic)
  3. Cosine similarity over page screenshot embeddings (visual)
- **Page-grain results.** Chunks roll up to their parent page; the best
  matching chunk's snippet is shown.

## 2. Non-goals

- No HNSW / IVF approximate vector index in v1. Brute-force cosine over a flat
  array is fast enough at personal scale (target: ≤100k chunks, ≤10k pages).
  We can add HNSW later if needed.
- No re-indexing on settings change. Changing embedding model = wipe & restart.

## 3. Architecture

```
┌────────────────────────────── Chrome extension ──────────────────────────────┐
│                                                                              │
│  service worker (background.js)                                              │
│    • tabs.onUpdated complete  → debounce → capture()                         │
│    • routes messages between content / offscreen / sidepanel                 │
│                                                                              │
│  content script (content.js)                                                 │
│    • walks DOM, returns rendered visible text                                │
│                                                                              │
│  offscreen document (offscreen.js)                                           │
│    • owns transformers.js / ONNX runtime                                     │
│    • text encoder (MiniLM-L6, 384-dim)                                       │
│    • CLIP image+text encoder (ViT-B/16, 512-dim)                             │
│    • owns the IndexStore (see §5) — also persistent in OPFS                  │
│                                                                              │
│  side panel (sidepanel.html/js)                                              │
│    • query input → ollama rewrite → embed → IndexStore.search → ollama answer│
│                                                                              │
│  options page (options.html/js)                                              │
│    • chunk size/overlap, models, ollama url/model, exclude patterns          │
│                                                                              │
└──────────────────────────────────────────────────────────────────────────────┘
```

Key choice: **the IndexStore lives in the offscreen document**, not the service
worker. SWs are killed after ~30 s idle and cannot reliably hold open OPFS
file handles or large in-memory indexes. The offscreen doc is persistent for
the life of the SW and can hold both the ONNX models and the index in memory.

The service worker is a thin router. Capture and search both fan through the
offscreen doc.

## 4. Data model

Two logical tables:

### `pages`

| field             | type                  | notes                                |
|-------------------|-----------------------|--------------------------------------|
| `id`              | string (uuid v4)      | primary key                          |
| `url`             | string                | normalized (strip fragment, sort qs) |
| `title`           | string                |                                      |
| `captured_at`     | number (ms epoch)     |                                      |
| `screenshot_path` | string                | OPFS path to PNG                     |
| `image_embedding` | Float32Array(512)     | CLIP image vector, L2-normalized     |
| `text_summary`    | string (≤2 KB)        | first ~300 words for snippet preview |
| `chunk_count`     | number                |                                      |

### `chunks`

| field        | type                | notes                                  |
|--------------|---------------------|----------------------------------------|
| `id`         | string              | `{page_id}:{idx}`                      |
| `page_id`    | string              | FK → pages.id                          |
| `idx`        | number              | chunk index within page                |
| `text`       | string              | raw chunk text                         |
| `embedding`  | Float32Array(384)   | text vector, L2-normalized             |

Both vectors are stored L2-normalized so cosine similarity reduces to a dot
product. No need to store norms.

### Deduplication

URL is normalized and a `(normalized_url, content_hash)` lookup is used to
short-circuit re-indexing. If a re-visit yields the same content hash within
24 hours, skip; otherwise insert a new page row (treated as a new snapshot).

## 5. IndexStore — on-disk + in-memory layout

The store has three components persisted to OPFS, all owned by the offscreen
document:

### 5.1 OPFS layout

```
/glean-web/
  meta.json                   # version, dims, settings hash
  pages.jsonl                 # one page row per line (no embeddings)
  chunks.jsonl                # one chunk row per line (no embeddings)
  page_vecs.f32               # flat Float32 buffer, IMAGE_DIM × N pages
  page_index.json             # [{id, offset}] in row order matching page_vecs
  chunk_vecs.f32              # flat Float32 buffer, TEXT_DIM × N chunks
  chunk_index.json            # [{id, page_id}] in row order matching chunk_vecs
  fts/                        # inverted index shards (see §5.3)
    postings.bin
    terms.json
    docs.json
  screenshots/
    {page_id}.png
```

Why JSONL for row data and a separate flat float file for vectors:
- Append-only writes are O(1) — open file with `keepExistingData: true` and
  write at the end. No rewriting on insert.
- Vectors are densely packed, contiguous, mmap-friendly read at startup.
- JSONL is human-debuggable; we can dump the OPFS to a regular folder for
  inspection from the side panel ("Export" button).

### 5.2 In-memory shape

On offscreen doc startup the store does a single cold load:

```
pageVecs:   Float32Array(N_pages   × 512)   // copied from page_vecs.f32
chunkVecs:  Float32Array(N_chunks  × 384)   // copied from chunk_vecs.f32
pages:      Map<page_id, PageRow>           // from pages.jsonl
chunks:     Array<ChunkMeta>                // from chunks.jsonl, parallel to chunkVecs
fts:        InvertedIndex                   // from fts/ (see §5.3)
```

Memory budget at 10k pages × 50 chunks each = 500k chunks:
- chunkVecs:  500k × 384 × 4 B  = ~770 MB   ← too big
- pageVecs:    10k × 512 × 4 B  = ~20 MB

500k chunks is well past comfortable. Store
vectors as `Float16` (saves 2×). For v1,
target ≤100k chunks (≈200 MB) and store as `Float32`; revisit if it bites.

### 5.3 BM25 inverted index

A from-scratch lexical index. Format:

- `terms.json`: `{ term: { df, postingsOffset, postingsLen } }`
- `postings.bin`: concatenated VByte-encoded postings lists. Each posting:
  `(doc_id_delta, tf)`.
- `docs.json`: `[{ doc_id, len }]` where `doc_id` is the chunk index, `len` is
  the chunk's token count (for BM25 length normalization).

Tokenizer:
- lowercase
- Unicode word-segmentation via `Intl.Segmenter('en', { granularity: 'word' })`
- drop tokens of length < 2 or matching `/^\d+$/`
- no stemming in v1 (avoid stemmer-bundle weight; revisit if recall suffers)
- no stopword removal — BM25 already down-weights them

BM25 parameters:
- k1 = 1.5, b = 0.75 (defaults; expose in options later if needed)

Index write strategy: postings are kept in a JS `Map<term, Array<{doc, tf}>>`
in memory. On every Nth write (N=100) we **flush**: rewrite `postings.bin`,
`terms.json`, `docs.json`. Between flushes, search uses the in-memory map
overlaid on the loaded postings.

Why flush-rewrite instead of incremental segments: simpler. At target scale
(≤500k chunks, postings file <50 MB) a full rewrite is sub-second. If this
ever becomes a problem we add Lucene-style segments + merges.

## 6. Capture pipeline

```
tabs.onUpdated(status="complete")
  → debounce 1.5 s
  → background.js: capture(tab)
      → content.js: extractRenderedText() returns { title, text }
      → captureVisibleTab(): screenshot dataURL
      → offscreen: EMBED { text, screenshotDataUrl, chunkSize, chunkOverlap }
          → chunker.js: split text into overlapping chunks
          → MiniLM.embed(texts)         → Float32Array per chunk (L2-normed)
          → CLIP.embedImage(dataUrl)    → Float32Array (L2-normed)
      → offscreen: IndexStore.ingest({
          url, title, full_text, screenshot_png,
          image_embedding, chunks: [{idx, text, embedding}]
        })
          → write screenshot to OPFS
          → append rows to pages.jsonl, chunks.jsonl
          → append vectors to page_vecs.f32, chunk_vecs.f32
          → update in-memory pageVecs / chunkVecs / pages / chunks
          → update in-memory inverted index (and flush every Nth call)
```

Skip rules (in `background.js` / capture):
- URL doesn't match `https?:`
- URL prefix is in `excludePatterns`
- Extracted text < 200 chars
- Settings.paused is true

## 7. Search pipeline

```
sidepanel: user submits query
  → llm.rewriteQuery(query) via Ollama (one short call)
  → offscreen: EMBED_QUERY { text: rewritten }
      → MiniLM.embed → textEmbedding (384, normed)
      → CLIP.embedText → clipTextEmbedding (512, normed)
  → offscreen: IndexStore.search({
      query_text, text_embedding, clip_text_embedding, k
    })
      → bm25Top   = bm25(query_text, pool)            // pool = max(k*4, 20)
      → vecText   = cosineTopK(chunkVecs, text_embedding, pool)
      → vecImage  = cosineTopK(pageVecs,  clip_text_embedding, pool)
      → fuse via RRF at page granularity (see §8)
      → return [{page_id, url, title, snippet, screenshot_path,
                 score, signals: {bm25?: rank, vec_text?: rank, vec_image?: rank}}]
  → sidepanel: render result cards (lazy-load thumbs from OPFS via offscreen)
  → llm.answer({query, results}) via Ollama
      → renders answer with [N] citations linkified to result cards
```

Cosine top-K is brute force: a single pass over the flat Float32Array, dot
product with the query, maintain a min-heap of size K. At 100k × 384 dim this
is ~38 M multiplies per query, well under 100 ms in JS (and we can SIMD it
with WebAssembly later if needed).

## 8. RRF fusion

Standard RRF with k=60. For each retrieved item we collect its rank in each
signal's result list (1-indexed). Items appearing in only one signal still
score; items in multiple signals stack.

```
score(page) = Σ_signals  1 / (60 + rank_signal(page))
```

Chunks are rolled to their parent page before scoring: a page's rank in
`vec_text` is the rank of its best-scoring chunk in the chunk-level result.

The result row inherits `snippet` from the best-matching chunk and falls back
to `text_summary` when the page was matched only by `vec_image`.

## 9. Components & file layout

```
extension/
  manifest.json                # MV3, includes offscreen + sidePanel + storage
  background.js                # SW, capture orchestration, message router
  content.js                   # rendered-text extraction
  offscreen.html / .js         # ONNX runtime + IndexStore owner
  sidepanel.html / .js         # search UI
  options.html / .js           # settings
  styles.css
  lib/
    chunker.js                 # word-window chunker (already present)
    embedder.js                # transformers.js wrappers
    llm.js                     # Ollama client (rewrite + answer)
    store/
      index.js                 # IndexStore: ingest, search, load, flush
      opfs.js                  # OPFS read/write helpers (append, replace, mkdir)
      vectors.js               # Float32 buffer mgmt, cosine top-K
      bm25.js                  # tokenizer, inverted index, BM25 scoring
      rrf.js                   # fusion
  vendor/transformers.js       # bundled by build.js
  wasm/*.wasm                  # ORT wasm files copied by build.js
  package.json + build.js      # one-time bundle/copy step
```

The `native-host/` directory is removed (was Python, then Node — both abandoned).

## 10. decisions
- [ ] **Stemming / stopword handling.** add a Porter stemmer (small, ~2 KB).
- [ ] **Crawled iframes.** Currently ignored (extractor skips `IFRAME`).
- [ ] **PDF pages.** `tabs.captureVisibleTab` works on PDFs but text
      extraction does not (no DOM). Decide: skip PDFs
- [ ] **Auth-walled pages.** No special handling.
- [ ] **Re-ranking by recency.** Current scoring is purely topical. Add a recency boost (`exp(-age_days / τ)`) to RRF score.
- [ ] **Index compaction.** Pages can be deleted (e.g. exclude pattern added
      retroactively). Define a vacuum that rewrites `*.f32`, jsonl, FTS in
      place from a tombstone list.

## 11. Out of scope (v1)

- Lance / DuckDB anything.
- Native messaging hosts.
- Anthropic / OpenAI APIs (Ollama only).
- Multi-profile / sync.
- Shareable indexes.
- Web/server-side companion.

## 12. Performance targets

- Capture latency (page-load → indexed): < 5 s p95 on a 1500-word page.
- Cold offscreen load: < 2 s for an index of 10k pages / 100k chunks.
- Search latency (embed + retrieve, excluding LLM): < 300 ms p95 at 100k
  chunks.
- LLM answer latency: bounded by Ollama; not our problem.
