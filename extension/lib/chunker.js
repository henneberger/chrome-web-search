// Word-based sliding window chunker. Configurable size + overlap.
// Returns [{idx, text}].

export function chunk(text, size = 512, overlap = 64) {
  if (overlap >= size) overlap = Math.floor(size / 4);
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const stride = size - overlap;
  const out = [];
  for (let i = 0, idx = 0; i < words.length; i += stride, idx++) {
    const piece = words.slice(i, i + size).join(" ");
    if (piece.length === 0) break;
    out.push({ idx, text: piece });
    if (i + size >= words.length) break;
  }
  return out;
}
