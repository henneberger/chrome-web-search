// Reciprocal Rank Fusion + recency boost.
//
// signals = { name: [pageId, pageId, ...] }   ranks are 1-indexed by position
// k       = RRF constant (60 default)
// pageMeta = Map<pageId, { captured_at: number(ms) }>  — used for recency boost
// tau     = recency time constant in days; 0 disables recency

export function fuse({ signals, pageMeta, k = 60, tau = 0, now = Date.now() }) {
  const scores = new Map(); // pageId -> { score, signals: {name: rank} }
  for (const [name, list] of Object.entries(signals)) {
    for (let i = 0; i < list.length; i++) {
      const pid = list[i];
      const rank = i + 1;
      let entry = scores.get(pid);
      if (!entry) {
        entry = { pageId: pid, score: 0, signals: {} };
        scores.set(pid, entry);
      }
      entry.signals[name] = rank;
      entry.score += 1 / (k + rank);
    }
  }
  if (tau > 0) {
    for (const entry of scores.values()) {
      const meta = pageMeta?.get?.(entry.pageId);
      if (!meta?.captured_at) continue;
      const ageDays = Math.max(0, (now - meta.captured_at) / 86_400_000);
      entry.score *= Math.exp(-ageDays / tau);
    }
  }
  const out = [...scores.values()];
  out.sort((a, b) => b.score - a.score);
  return out;
}
