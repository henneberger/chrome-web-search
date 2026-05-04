// Content script: extracts main article text from the page.
//
// Two-tier strategy:
//   1) Mozilla Readability (loaded as a sibling content_script before this
//      file, so `Readability` is a global). Best for articles, blog posts,
//      news. Returns null on pages that don't look article-y.
//   2) Visible-DOM TreeWalker fallback. Catches search-result pages,
//      dashboards, GitHub issues, etc. Noisier than Readability but always
//      produces something.
//
// Content scripts can't use ES modules in MV3, so this file is a plain script
// and inlines its own logger prefix.

const LOG = (...a) => console.log("[glean][CONTENT]", ...a);
const WARN = (...a) => console.warn("[glean][CONTENT]", ...a);

const SKIP_TAGS = new Set([
  "SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "IFRAME",
  "SVG", "CANVAS", "VIDEO", "AUDIO", "OBJECT", "EMBED",
  "HEADER", "FOOTER", "NAV", "ASIDE",
]);

const READABILITY_MIN_CHARS = 400;

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.type !== "EXTRACT_TEXT") return;
  try {
    const t0 = performance.now();
    const result = extractText();
    const ms = (performance.now() - t0).toFixed(1);
    LOG(
      `extracted ${result.text.length} chars via ${result.strategy} in ${ms}ms`,
      { url: location.href, title: result.title }
    );
    sendResponse(result);
  } catch (e) {
    WARN("extract failed", e);
    sendResponse({ error: String(e?.message || e) });
  }
  return true;
});

function extractText() {
  // 1) Try Readability if available.
  if (typeof Readability !== "undefined") {
    try {
      const docClone = document.cloneNode(true);
      const article = new Readability(docClone).parse();
      if (article && article.textContent) {
        const text = article.textContent.replace(/\s+/g, " ").trim();
        if (text.length >= READABILITY_MIN_CHARS) {
          return {
            title: article.title || document.title || "",
            text,
            strategy: "readability",
            length: text.length,
            byline: article.byline || null,
            siteName: article.siteName || null,
            excerpt: article.excerpt || null,
          };
        }
      }
    } catch (e) {
      WARN("readability threw, falling back", e);
    }
  } else {
    WARN("Readability global not available; using fallback");
  }

  // 2) Fallback: walk visible DOM, skip chrome.
  const text = walkVisibleText();
  return {
    title: document.title || "",
    text,
    strategy: "fallback",
    length: text.length,
  };
}

function walkVisibleText() {
  const root = document.body;
  if (!root) return "";
  const out = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode(el) {
      if (SKIP_TAGS.has(el.tagName)) return NodeFilter.FILTER_REJECT;
      if (el.getAttribute("aria-hidden") === "true")
        return NodeFilter.FILTER_REJECT;
      const role = el.getAttribute("role");
      if (role === "navigation" || role === "banner" || role === "complementary")
        return NodeFilter.FILTER_REJECT;
      const cs = window.getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden")
        return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let node = walker.currentNode;
  do {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) {
        const t = child.nodeValue.replace(/\s+/g, " ").trim();
        if (t) out.push(t);
      }
    }
    node = walker.nextNode();
  } while (node);
  const dedup = [];
  for (const line of out) {
    if (dedup.length === 0 || dedup[dedup.length - 1] !== line) dedup.push(line);
  }
  return dedup.join("\n");
}
