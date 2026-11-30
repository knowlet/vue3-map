"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

// vue-tsc 0.0.24 unpacks volar.vsix on the Extract stream's finish event,
// which can run before fstream has written every entry. Stock vue-tsc.js
// then requires its compiler, and proxy.js loads ./volar/extension/... .
// The stock extractor writes the directory named volar. Publishing a
// verified tree at that same name lets the extractor write through into it.
//
// This installer does not publish. It extracts into a new 0700 directory
// under os.tmpdir(), checks that directory against the pinned archive, and
// returns it. The vue-tsc package is only read. scripts/vue-tsc.js loads
// the compiler from the temporary directory for this process. The directory
// is removed when the process exits, and on SIGINT or SIGTERM. The next
// build extracts again. There is no shared directory.
const stagingPrefix = "vue-tsc-volar-";
const liveTrees = new Set();
let hooksReady = false;
// File count of volar.vsix shipped with vue-tsc 0.0.24, excluding directory entries.
const EXPECTED_FILES = 3188;

function intrinsicPath(root) {
  return path.join(
    root,
    "extension",
    "node_modules",
    "get-intrinsic",
    "package.json"
  );
}

function resolveUnzipper(dir) {
  // pnpm exposes vue-tsc as a symlink. require.resolve walks the symlink
  // path's ancestors and misses unzipper, which sits beside the real package.
  const realDir = fs.realpathSync(dir);
  return require(require.resolve("unzipper", { paths: [realDir] }));
}

function nameExists(dir) {
  try {
    fs.lstatSync(dir);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function removeTree(dir) {
  if (!nameExists(dir)) return;
  if (typeof fs.rmSync === "function") {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    fs.unlinkSync(dir);
    return;
  }
  for (const name of fs.readdirSync(dir)) {
    removeTree(path.join(dir, name));
  }
  fs.rmdirSync(dir);
}

function releaseTree(dir) {
  liveTrees.delete(dir);
  removeTree(dir);
}

function releaseLiveTrees() {
  for (const dir of Array.from(liveTrees)) releaseTree(dir);
}

function armTreeHooks() {
  if (hooksReady) return;
  hooksReady = true;
  process.on("exit", releaseLiveTrees);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      try {
        releaseLiveTrees();
      } catch (error) {
        console.error(error);
      }
      process.kill(process.pid, signal);
    });
  }
}

async function archiveFiles(vsixPath, unzipper) {
  const directory = await unzipper.Open.file(vsixPath);
  const files = new Map();
  for (const entry of directory.files) {
    const name = String(entry.path)
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/^\/+/, "");
    if (!name || name.endsWith("/") || entry.type === "Directory") continue;
    files.set(name, entry.uncompressedSize);
  }
  return files;
}

async function loadArchive(options) {
  let archive = null;
  if (options && options.archive) archive = options.archive;
  else if (options && options.vsix && options.unzipper) {
    archive = await archiveFiles(options.vsix, options.unzipper);
  }
  if (archive && archive.size !== options.expectedFiles) {
    throw new Error(
      "pinned volar archive has " +
        archive.size +
        " files; expected " +
        options.expectedFiles
    );
  }
  return archive;
}

function filesOnDisk(dir) {
  let root;
  try {
    root = fs.lstatSync(dir);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  }
  if (!root.isDirectory() || root.isSymbolicLink()) return null;
  const files = new Map();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(dir, rel) : dir;
    let entries;
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    }
    for (const entry of entries) {
      const child = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isSymbolicLink()) return null;
      if (entry.isDirectory()) {
        stack.push(child);
        continue;
      }
      if (!entry.isFile()) return null;
      files.set(child, fs.statSync(path.join(abs, entry.name)).size);
    }
  }
  return files;
}

function matchesArchive(dir, archive) {
  const present = filesOnDisk(dir);
  if (!present) return false;
  if (present.size !== archive.size) return false;
  for (const [name, size] of archive) {
    if (present.get(name) !== size) return false;
  }
  return true;
}

function extractZip(vsixPath, dir, unzipper) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const extractor = unzipper.Extract({ path: dir });
    extractor.on("error", fail);
    extractor.on("close", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    fs.createReadStream(vsixPath).on("error", fail).pipe(extractor);
  });
}

async function installVolar(options) {
  const archive = await loadArchive(options);
  if (!archive) throw new Error("pinned volar archive is required");
  const tree = fs.mkdtempSync(path.join(os.tmpdir(), stagingPrefix));
  armTreeHooks();
  liveTrees.add(tree);
  try {
    if (options.extract) await options.extract(tree);
    else await extractZip(options.vsix, tree, options.unzipper);
    if (!matchesArchive(tree, archive)) {
      throw new Error("extracted vue-tsc volar does not match the pinned archive");
    }
    return tree;
  } catch (error) {
    releaseTree(tree);
    throw error;
  }
}

module.exports = {
  EXPECTED_FILES,
  installVolar,
  intrinsicPath,
  releaseTree,
  removeTree,
  resolveUnzipper,
  stagingPrefix,
};
