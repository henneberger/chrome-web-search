// Brute-force cosine top-K over a flat Float32Array.
// Vectors are L2-normalized at ingest time, so cosine == dot product.

export function l2Normalize(v) {
  let s = 0;
  for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

// Return [{idx, score}] sorted desc by score, length <= k. May exclude indexes
// listed in `tombstones` (Set<number>).
export function cosineTopK(flat, dim, query, k, tombstones = null) {
  const n = (flat.length / dim) | 0;
  if (n === 0 || dim === 0) return [];
  if (query.length !== dim) {
    throw new Error(`cosineTopK: query dim ${query.length} != ${dim}`);
  }
  // Min-heap of size k, by score.
  const heap = []; // [{idx, score}]
  const push = (item) => {
    heap.push(item);
    siftUp(heap, heap.length - 1);
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      siftDown(heap, 0);
    }
    return top;
  };

  for (let i = 0; i < n; i++) {
    if (tombstones && tombstones.has(i)) continue;
    let s = 0;
    const base = i * dim;
    // Unrolled-ish dot product.
    let j = 0;
    for (; j + 4 <= dim; j += 4) {
      s += flat[base + j] * query[j] +
           flat[base + j + 1] * query[j + 1] +
           flat[base + j + 2] * query[j + 2] +
           flat[base + j + 3] * query[j + 3];
    }
    for (; j < dim; j++) s += flat[base + j] * query[j];

    if (heap.length < k) {
      push({ idx: i, score: s });
    } else if (s > heap[0].score) {
      heap[0] = { idx: i, score: s };
      siftDown(heap, 0);
    }
  }

  const out = [];
  while (heap.length) out.push(pop());
  out.reverse(); // desc
  return out;
}

function siftUp(h, i) {
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (h[p].score <= h[i].score) break;
    [h[p], h[i]] = [h[i], h[p]];
    i = p;
  }
}

function siftDown(h, i) {
  const n = h.length;
  for (;;) {
    const l = 2 * i + 1;
    const r = 2 * i + 2;
    let m = i;
    if (l < n && h[l].score < h[m].score) m = l;
    if (r < n && h[r].score < h[m].score) m = r;
    if (m === i) break;
    [h[m], h[i]] = [h[i], h[m]];
    i = m;
  }
}
