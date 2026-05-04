import { rewriteQuery, answer } from "./lib/llm.js";
import { makeLogger } from "./lib/log.js";

const log = makeLogger("PANEL");

const $q = document.getElementById("q");
const $form = document.getElementById("search-form");
const $results = document.getElementById("results");
const $answer = document.getElementById("answer");
const $stats = document.getElementById("stats");

init();

async function init() {
  const ready = await send({ type: "ENSURE_OFFSCREEN" });
  log.info("ENSURE_OFFSCREEN ->", ready);
  const stats = await send({ type: "STATS" });
  log.info("STATS ->", stats);
  if (stats?.ok) {
    $stats.textContent = `${stats.pages} pages · ${stats.chunks} chunks`;
  } else {
    $stats.textContent = `index ${stats?.state || "unreachable"}`;
    $stats.title = stats?.error || "no response from offscreen";
    if (stats?.error) {
      $answer.classList.remove("hidden");
      $answer.innerHTML = `<div class="error">Index not ready: ${escapeHtml(stats.error)}</div>
        <div class="hint">Open <code>chrome://extensions</code> → "Inspect views: offscreen.html" to see the offscreen DevTools console.</div>`;
    }
  }
  $form.addEventListener("submit", (e) => {
    e.preventDefault();
    runSearch($q.value.trim());
  });
}

async function runSearch(query) {
  if (!query) return;
  $results.innerHTML = "";
  $answer.classList.remove("hidden");
  $answer.innerHTML = `<div class="thinking">Rewriting query…</div>`;
  const stopAll = log.time(`search "${query}"`);

  const settings = await chrome.storage.local.get({
    ollamaUrl: "http://localhost:11434",
    ollamaModel: "gemma3:4b",
    textModel: "Xenova/all-MiniLM-L6-v2",
    clipModel: "Xenova/clip-vit-base-patch16",
    rewriteEnabled: false,
  });

  let rewritten = query;
  if (settings.rewriteEnabled) {
    try {
      rewritten = await rewriteQuery({
        url: settings.ollamaUrl, model: settings.ollamaModel, query,
      });
      log.debug(`rewritten: "${rewritten}"`);
    } catch (e) {
      log.warn("rewrite failed, using raw query", e);
    }
  } else {
    log.debug("rewrite disabled by settings");
  }

  $answer.innerHTML = `<div class="thinking">Embedding & searching…</div>`;
  const embeds = await send({
    type: "EMBED_QUERY",
    text: rewritten,
    textModel: settings.textModel,
    clipModel: settings.clipModel,
  });
  log.info("EMBED_QUERY ->", embeds && { ok: embeds.ok, error: embeds.error, state: embeds.state });
  if (!embeds?.ok) {
    $answer.innerHTML = renderError("Embed failed", embeds);
    stopAll({ stage: "embed_failed" });
    return;
  }

  const search = await send({
    type: "SEARCH",
    opts: {
      query_text: rewritten,
      text_embedding: embeds.textEmbedding,
      clip_text_embedding: embeds.clipTextEmbedding,
      k: 10,
    },
  });
  log.info("SEARCH ->", search && { ok: search.ok, results: search.results?.length, error: search.error });
  if (!search?.ok) {
    $answer.innerHTML = renderError("Search failed", search);
    stopAll({ stage: "search_failed" });
    return;
  }

  renderResults(search.results, rewritten, query);

  $answer.innerHTML = `<div class="thinking">Synthesizing answer…</div>`;
  const ans = await answer({
    url: settings.ollamaUrl, model: settings.ollamaModel,
    query, results: search.results,
  });
  $answer.innerHTML = renderAnswer(ans, search.results, rewritten, query);
  stopAll({ stage: "ok", results: search.results.length });
}

function renderError(title, resp) {
  const lastErr = chrome.runtime.lastError?.message;
  const msg = resp?.error || lastErr || "unknown (no response from offscreen)";
  const state = resp?.state ? ` <span class="rewrite">[state: ${escapeHtml(resp.state)}]</span>` : "";
  return `<div class="error">${escapeHtml(title)}: ${escapeHtml(msg)}${state}</div>
    <div class="hint">Inspect the offscreen doc's DevTools console (chrome://extensions → "Inspect views: offscreen.html") for details.</div>`;
}

function renderAnswer(text, results, rewritten, original) {
  const linked = text.replace(/\[(\d+)\]/g, (m, n) => {
    const r = results[Number(n) - 1];
    if (!r) return m;
    return `<a href="${escapeAttr(r.url)}" target="_blank" class="cite">[${n}]</a>`;
  });
  const rewriteLine =
    rewritten && rewritten !== original
      ? `<div class="rewrite">rewritten as: <em>${escapeHtml(rewritten)}</em></div>`
      : "";
  return `<div class="answer-body">${linked}</div>${rewriteLine}`;
}

function renderResults(results, rewritten, original) {
  if (!results.length) {
    $results.innerHTML = `<div class="empty">No matches for <em>${escapeHtml(original)}</em>.</div>`;
    return;
  }
  $results.innerHTML = results
    .map((r, i) => {
      const sigBadges = Object.keys(r.signals || {})
        .map((s) => `<span class="sig sig-${s}">${s}</span>`)
        .join("");
      const thumb = r.screenshot_path
        ? `<img class="thumb" data-page-id="${escapeAttr(r.page_id)}" loading="lazy">`
        : "";
      return `
        <article class="result">
          <div class="rank">${i + 1}</div>
          ${thumb}
          <div class="body">
            <a class="title" href="${escapeAttr(r.url)}" target="_blank">${escapeHtml(r.title || r.url)}</a>
            <div class="url">${escapeHtml(r.url)}</div>
            <div class="snippet">${escapeHtml((r.snippet || "").slice(0, 320))}</div>
            <div class="badges">${sigBadges}<span class="score">RRF ${r.score.toFixed(3)}</span></div>
          </div>
        </article>`;
    })
    .join("");
  for (const img of $results.querySelectorAll("img[data-page-id]")) {
    send({ type: "GET_SCREENSHOT", pageId: img.dataset.pageId }).then((r) => {
      if (r?.ok) img.src = `data:image/png;base64,${r.b64}`;
      else img.style.display = "none";
    });
  }
}

function send(msg) { return chrome.runtime.sendMessage(msg); }

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}
function escapeAttr(s) { return escapeHtml(s); }
