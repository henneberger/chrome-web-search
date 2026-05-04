// Ollama client. Two operations: rewrite a user query into a vector-search-
// friendly form, and synthesize a Glean-style answer from retrieved snippets.
//
// Ollama gotcha: by default Ollama only accepts requests from localhost
// origins and returns 403 to chrome-extension://<id>. Start Ollama with
// `OLLAMA_ORIGINS="chrome-extension://*" ollama serve` (or set it via
// launchctl/systemd). We detect 403 and surface a specific message.

import { makeLogger } from "./log.js";
const log = makeLogger("LLM");

export async function ollamaChat({ url, model, messages, stream = false }) {
  const endpoint = `${url.replace(/\/$/, "")}/api/chat`;
  const t0 = performance.now();
  let resp;
  try {
    resp = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, messages, stream }),
    });
  } catch (e) {
    throw new Error(`ollama unreachable at ${endpoint}: ${e.message}. Is 'ollama serve' running?`);
  }
  const ms = (performance.now() - t0).toFixed(1);
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    if (resp.status === 403) {
      throw new Error(
        `ollama 403 (CORS/origin blocked). Start Ollama with ` +
        `OLLAMA_ORIGINS="chrome-extension://*" — see SETUP.md.`
      );
    }
    throw new Error(`ollama: ${resp.status} ${body || resp.statusText}`);
  }
  const j = await resp.json();
  log.debug(`chat model=${model} took ${ms}ms`);
  return j?.message?.content ?? "";
}

export async function rewriteQuery({ url, model, query }) {
  const sys =
    "You rewrite a user's search query into a single concise descriptive query " +
    "optimized for dense vector retrieval over web pages they previously visited. " +
    "Keep concrete entities and intent; drop filler. Return only the rewritten query, no quotes.";
  try {
    const out = await ollamaChat({
      url, model,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: query },
      ],
    });
    const cleaned = (out || "").trim().split("\n")[0].replace(/^["'`]|["'`]$/g, "");
    return cleaned || query;
  } catch (e) {
    log.warn("rewrite failed, using raw query:", e.message);
    return query;
  }
}

export async function answer({ url, model, query, results }) {
  if (!results.length) return "No matching pages found in your history.";
  const ctx = results
    .map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${(r.snippet || "").slice(0, 600)}`)
    .join("\n\n");
  const sys =
    "You are a helpful assistant answering using ONLY the user's personal " +
    "browsing history excerpts below. Cite sources inline as [1], [2] matching " +
    "the numbered list. Be concise (3-6 sentences). If the excerpts do not " +
    "answer the question, say so plainly.";
  const user = `Question: ${query}\n\nExcerpts from my history:\n${ctx}`;
  try {
    return await ollamaChat({
      url, model,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: user },
      ],
    });
  } catch (e) {
    log.warn("answer failed:", e.message);
    return `(Ollama error: ${e.message})\n\nSee ranked results below.`;
  }
}
