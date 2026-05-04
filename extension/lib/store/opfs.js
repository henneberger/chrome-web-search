// OPFS helpers. All file operations are async and rooted under /glean-web/.
// We use the async (non-SyncAccessHandle) API since the offscreen document
// isn't a worker. That's fine for our access pattern: rare large reads at
// startup, append-mostly writes thereafter.

const ROOT_NAME = "glean-web";
let _root = null;

async function getRoot() {
  if (_root) return _root;
  const opfs = await navigator.storage.getDirectory();
  _root = await opfs.getDirectoryHandle(ROOT_NAME, { create: true });
  return _root;
}

async function getDir(path, { create = false } = {}) {
  const parts = path.split("/").filter(Boolean);
  let dir = await getRoot();
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create });
  }
  return dir;
}

async function getFileHandle(path, { create = false } = {}) {
  const parts = path.split("/").filter(Boolean);
  const fileName = parts.pop();
  let dir = await getRoot();
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create });
  }
  return dir.getFileHandle(fileName, { create });
}

async function exists(path) {
  try {
    await getFileHandle(path);
    return true;
  } catch {
    return false;
  }
}

async function fileSize(path) {
  try {
    const h = await getFileHandle(path);
    const f = await h.getFile();
    return f.size;
  } catch {
    return 0;
  }
}

async function readBytes(path) {
  const h = await getFileHandle(path);
  const f = await h.getFile();
  return new Uint8Array(await f.arrayBuffer());
}

async function readText(path) {
  const bytes = await readBytes(path);
  return new TextDecoder().decode(bytes);
}

async function writeBytes(path, bytes) {
  const h = await getFileHandle(path, { create: true });
  const w = await h.createWritable({ keepExistingData: false });
  await w.write(bytes);
  await w.close();
}

async function writeText(path, text) {
  await writeBytes(path, new TextEncoder().encode(text));
}

async function readJson(path, fallback = null) {
  if (!(await exists(path))) return fallback;
  const txt = await readText(path);
  if (!txt) return fallback;
  return JSON.parse(txt);
}

async function writeJson(path, obj) {
  await writeText(path, JSON.stringify(obj));
}

// Append bytes to the end of a file (creates if missing).
async function appendBytes(path, bytes) {
  const h = await getFileHandle(path, { create: true });
  const f = await h.getFile();
  const w = await h.createWritable({ keepExistingData: true });
  await w.write({ type: "write", position: f.size, data: bytes });
  await w.close();
}

async function appendText(path, text) {
  await appendBytes(path, new TextEncoder().encode(text));
}

async function appendJsonl(path, obj) {
  await appendText(path, JSON.stringify(obj) + "\n");
}

async function readJsonl(path) {
  if (!(await exists(path))) return [];
  const txt = await readText(path);
  if (!txt) return [];
  const out = [];
  for (const line of txt.split("\n")) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

async function appendFloat32(path, arr) {
  // arr can be Float32Array or plain Array of numbers.
  const f32 = arr instanceof Float32Array ? arr : Float32Array.from(arr);
  await appendBytes(path, new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength));
}

async function readAllFloat32(path) {
  if (!(await exists(path))) return new Float32Array(0);
  const bytes = await readBytes(path);
  // Copy into a fresh aligned buffer (the underlying ArrayBuffer offset/align
  // is not guaranteed to be Float32-friendly).
  const aligned = new Uint8Array(bytes.byteLength);
  aligned.set(bytes);
  return new Float32Array(aligned.buffer);
}

async function deleteFile(path) {
  const parts = path.split("/").filter(Boolean);
  const fileName = parts.pop();
  let dir = await getRoot();
  for (const part of parts) {
    dir = await dir.getDirectoryHandle(part, { create: false }).catch(() => null);
    if (!dir) return;
  }
  await dir.removeEntry(fileName).catch(() => {});
}

async function ensureDir(path) {
  await getDir(path, { create: true });
}

export {
  getRoot,
  getDir,
  getFileHandle,
  exists,
  fileSize,
  readBytes,
  writeBytes,
  readText,
  writeText,
  readJson,
  writeJson,
  appendBytes,
  appendText,
  appendJsonl,
  readJsonl,
  appendFloat32,
  readAllFloat32,
  deleteFile,
  ensureDir,
};
