// Build script: bundles transformers.js + Readability into extension/vendor/,
// and copies ONNX Runtime WASM files into extension/wasm/.
// Run once after `npm install`, and again if you upgrade dependencies.

import { build } from "esbuild";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const vendorDir = path.join(here, "vendor");
const wasmDir = path.join(here, "wasm");

await mkdir(vendorDir, { recursive: true });
await mkdir(wasmDir, { recursive: true });

// Bundle the upstream "web" entry. transformers.web.js is the documented
// browser entry (per package.json exports.default), but it leaves
// `onnxruntime-common` etc. as bare specifiers — i.e. the consumer must
// resolve and inline them via a bundler. We do that with esbuild.
await build({
  entryPoints: [
    {
      in: path.join(here, "node_modules", "@huggingface", "transformers", "dist", "transformers.web.js"),
      out: "transformers",
    },
  ],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["chrome120"],
  outdir: vendorDir,
  // ORT node binding is a Node-only fork; sharp is for image IO. Both must
  // stay external in a browser build.
  external: ["onnxruntime-node", "sharp"],
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "none",
});
console.log("bundled transformers.web.js -> vendor/transformers.js");

// Copy ORT wasm files. transformers.js v3 ships them in dist/.
const distDir = path.join(here, "node_modules", "@huggingface", "transformers", "dist");
let copied = 0;
for (const f of await readdir(distDir)) {
  if (f.endsWith(".wasm") || f === "ort-wasm-simd-threaded.jsep.mjs") {
    await copyFile(path.join(distDir, f), path.join(wasmDir, f));
    copied++;
  }
}
console.log(`copied ${copied} wasm/jsep files -> wasm/`);

// Bundle Mozilla Readability as a non-module IIFE so it can run as a content
// script (content scripts are classic, not module). After this, `Readability`
// is a global on the page when the content_scripts array loads it.
await build({
  entryPoints: [path.join(here, "node_modules", "@mozilla", "readability", "Readability.js")],
  bundle: true,
  format: "iife",
  globalName: "ReadabilityModule",
  platform: "browser",
  target: ["chrome120"],
  outfile: path.join(vendorDir, "Readability.js"),
  legalComments: "none",
  footer: { js: "globalThis.Readability = ReadabilityModule.Readability || ReadabilityModule.default || ReadabilityModule;" },
});
console.log("bundled Readability.js -> vendor/Readability.js");

