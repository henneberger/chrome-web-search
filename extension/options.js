const DEFAULTS = {
  paused: false,
  chunkSize: 512,
  chunkOverlap: 64,
  excludePatterns: ["chrome://", "chrome-extension://", "about:"],
  ollamaUrl: "http://localhost:11434",
  ollamaModel: "gemma3:4b",
  textModel: "Xenova/all-MiniLM-L6-v2",
  clipModel: "Xenova/clip-vit-base-patch16",
  rewriteEnabled: false,
};

const $ = (id) => document.getElementById(id);

(async function load() {
  const v = await chrome.storage.local.get(DEFAULTS);
  $("paused").value = String(!!v.paused);
  $("rewriteEnabled").value = String(!!v.rewriteEnabled);
  $("chunkSize").value = v.chunkSize;
  $("chunkOverlap").value = v.chunkOverlap;
  $("textModel").value = v.textModel;
  $("clipModel").value = v.clipModel;
  $("ollamaUrl").value = v.ollamaUrl;
  $("ollamaModel").value = v.ollamaModel;
  $("excludePatterns").value = (v.excludePatterns || []).join("\n");
})();

document.getElementById("opts").addEventListener("submit", async (e) => {
  e.preventDefault();
  const v = {
    paused: $("paused").value === "true",
    rewriteEnabled: $("rewriteEnabled").value === "true",
    chunkSize: Math.max(64, parseInt($("chunkSize").value, 10) || 512),
    chunkOverlap: Math.max(0, parseInt($("chunkOverlap").value, 10) || 64),
    textModel: $("textModel").value.trim() || DEFAULTS.textModel,
    clipModel: $("clipModel").value.trim() || DEFAULTS.clipModel,
    ollamaUrl: $("ollamaUrl").value.trim() || DEFAULTS.ollamaUrl,
    ollamaModel: $("ollamaModel").value.trim() || DEFAULTS.ollamaModel,
    excludePatterns: $("excludePatterns")
      .value.split("\n")
      .map((s) => s.trim())
      .filter(Boolean),
  };
  await chrome.storage.local.set(v);
  const s = $("saved");
  s.style.display = "inline";
  setTimeout(() => (s.style.display = "none"), 1500);
});
