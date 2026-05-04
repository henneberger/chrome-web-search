// Porter stemmer (Porter 1980). Compact, no deps. Operates on lowercase ASCII
// words; for non-ASCII tokens we no-op and return the token unchanged.

const VOWEL_RE = /^[aeiou]$/;

function isConsonant(s, i) {
  const c = s[i];
  if (c === "a" || c === "e" || c === "i" || c === "o" || c === "u") return false;
  if (c !== "y") return true;
  // y is a consonant only at start, or when preceded by a vowel.
  return i === 0 ? true : !isConsonant(s, i - 1);
}

// m = number of VC sequences in stem (Porter's measure).
function m(stem) {
  const n = stem.length;
  if (n === 0) return 0;
  let i = 0;
  let count = 0;
  // Skip leading consonants.
  while (i < n && isConsonant(stem, i)) i++;
  while (i < n) {
    // Skip vowels.
    while (i < n && !isConsonant(stem, i)) i++;
    if (i >= n) break;
    count++;
    // Skip consonants.
    while (i < n && isConsonant(stem, i)) i++;
  }
  return count;
}

function containsVowel(stem) {
  for (let i = 0; i < stem.length; i++) if (!isConsonant(stem, i)) return true;
  return false;
}

function endsDoubleConsonant(stem) {
  const n = stem.length;
  if (n < 2) return false;
  if (stem[n - 1] !== stem[n - 2]) return false;
  return isConsonant(stem, n - 1);
}

// CVC where second C is not w, x, or y.
function endsCvc(stem) {
  const n = stem.length;
  if (n < 3) return false;
  if (!isConsonant(stem, n - 3)) return false;
  if (isConsonant(stem, n - 2)) return false;
  if (!isConsonant(stem, n - 1)) return false;
  const c = stem[n - 1];
  if (c === "w" || c === "x" || c === "y") return false;
  return true;
}

function endsWith(s, suf) {
  return s.length >= suf.length && s.endsWith(suf);
}

function replaceSuffix(s, suf, replacement) {
  return s.slice(0, s.length - suf.length) + replacement;
}

// Replace if m(stem before suffix) > 0 (or > limit).
function r(s, suf, replacement, limit = 0) {
  const stem = s.slice(0, s.length - suf.length);
  if (m(stem) > limit) return stem + replacement;
  return s;
}

export function stem(word) {
  if (!word) return word;
  if (!/^[a-z]+$/.test(word)) return word;
  if (word.length <= 2) return word;
  let s = word;

  // Step 1a
  if (endsWith(s, "sses")) s = replaceSuffix(s, "sses", "ss");
  else if (endsWith(s, "ies")) s = replaceSuffix(s, "ies", "i");
  else if (endsWith(s, "ss")) {/* keep */}
  else if (endsWith(s, "s")) s = s.slice(0, -1);

  // Step 1b
  let step1bDidReplace = false;
  if (endsWith(s, "eed")) {
    if (m(s.slice(0, -3)) > 0) s = replaceSuffix(s, "eed", "ee");
  } else if (endsWith(s, "ed")) {
    const stemPart = s.slice(0, -2);
    if (containsVowel(stemPart)) {
      s = stemPart;
      step1bDidReplace = true;
    }
  } else if (endsWith(s, "ing")) {
    const stemPart = s.slice(0, -3);
    if (containsVowel(stemPart)) {
      s = stemPart;
      step1bDidReplace = true;
    }
  }
  if (step1bDidReplace) {
    if (endsWith(s, "at") || endsWith(s, "bl") || endsWith(s, "iz")) s += "e";
    else if (endsDoubleConsonant(s)) {
      const last = s[s.length - 1];
      if (last !== "l" && last !== "s" && last !== "z") s = s.slice(0, -1);
    } else if (m(s) === 1 && endsCvc(s)) {
      s += "e";
    }
  }

  // Step 1c
  if (endsWith(s, "y")) {
    const stemPart = s.slice(0, -1);
    if (containsVowel(stemPart)) s = stemPart + "i";
  }

  // Step 2
  const step2 = [
    ["ational", "ate"], ["tional", "tion"],
    ["enci", "ence"], ["anci", "ance"],
    ["izer", "ize"], ["abli", "able"],
    ["alli", "al"], ["entli", "ent"], ["eli", "e"], ["ousli", "ous"],
    ["ization", "ize"], ["ation", "ate"], ["ator", "ate"],
    ["alism", "al"], ["iveness", "ive"], ["fulness", "ful"], ["ousness", "ous"],
    ["aliti", "al"], ["iviti", "ive"], ["biliti", "ble"],
  ];
  for (const [suf, rep] of step2) {
    if (endsWith(s, suf)) { s = r(s, suf, rep); break; }
  }

  // Step 3
  const step3 = [
    ["icate", "ic"], ["ative", ""], ["alize", "al"],
    ["iciti", "ic"], ["ical", "ic"],
    ["ful", ""], ["ness", ""],
  ];
  for (const [suf, rep] of step3) {
    if (endsWith(s, suf)) { s = r(s, suf, rep); break; }
  }

  // Step 4 — remove only if m(stem) > 1.
  const step4 = [
    "al", "ance", "ence", "er", "ic", "able", "ible", "ant", "ement",
    "ment", "ent", "ou", "ism", "ate", "iti", "ous", "ive", "ize",
  ];
  let didStep4 = false;
  for (const suf of step4) {
    if (endsWith(s, suf)) {
      const stemPart = s.slice(0, s.length - suf.length);
      if (m(stemPart) > 1) {
        s = stemPart;
        didStep4 = true;
      }
      break;
    }
  }
  if (!didStep4 && (endsWith(s, "ion"))) {
    const stemPart = s.slice(0, -3);
    const last = stemPart[stemPart.length - 1];
    if (m(stemPart) > 1 && (last === "s" || last === "t")) s = stemPart;
  }

  // Step 5a
  if (endsWith(s, "e")) {
    const stemPart = s.slice(0, -1);
    const mm = m(stemPart);
    if (mm > 1 || (mm === 1 && !endsCvc(stemPart))) s = stemPart;
  }

  // Step 5b
  if (m(s) > 1 && endsDoubleConsonant(s) && s.endsWith("l")) {
    s = s.slice(0, -1);
  }

  return s;
}
