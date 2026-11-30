#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

// vue-tsc 0.0.24 unpacks volar.vsix on the Extract stream's finish event,
// which can run before fstream has written every entry. Stock vue-tsc.js
// then requires its compiler, and proxy.js loads
// ./volar/extension/... . The stock extractor and any link published at
// that same volar name share one directory: the extractor can truncate a
// file through the link after this installer has verified it.
//
// The verified tree is therefore not published at volar. It lives in a
// sibling directory, .vue-tsc-volar, which stock vue-tsc never writes.
// scripts/vue-tsc.js loads the compiler and resolves proxy.js's ./volar
// imports from that private directory. The stock bin is not used.
//
// Publication is one same-volume rename onto .vue-tsc-volar that fails if
// any entry already has that name (renameat2 RENAME_NOREPLACE, renamex_np
// RENAME_EXCL, or MoveFileEx without MOVEFILE_REPLACE_EXISTING). The rename
// source is a unique sibling directory. mkdtemp is mode 0700. The private
// directory is mode 0755 before the rename. An existing tree is only read.
//
// One check is used for a fresh extraction and for a tree already present:
// the file paths and uncompressed sizes match the pinned archive. The
// .extracted marker is written in the staging directory only after that
// check, and it is not part of the check.
const vueTscDir = path.join(__dirname, "..", "node_modules", "vue-tsc");
const vsix = path.join(vueTscDir, "volar.vsix");
const markerName = ".extracted";
const privateName = ".vue-tsc-volar";
const stagingPrefix = ".vue-tsc-volar-";
const publishedMode = 0o755;
// File count of volar.vsix shipped with vue-tsc 0.0.24, excluding directory entries.
const EXPECTED_FILES = 3188;

function publishedPath(root) {
  return path.join(root, privateName);
}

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

function isComplete(dir) {
  return (
    fs.existsSync(path.join(dir, markerName)) &&
    fs.existsSync(intrinsicPath(dir))
  );
}

function incompleteError(destDir) {
  return new Error("vue-tsc volar at " + destDir + " exists but is incomplete");
}

function publishPlatform(options) {
  return (options && options.platform) || process.platform;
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

function isExistingName(error, platform) {
  if (error.code === "EEXIST" || error.code === "ENOTEMPTY") return true;
  // Windows MoveFileEx reports EPERM when the destination name is taken.
  return error.code === "EPERM" && platform === "win32";
}

function nodeIncludeDir() {
  const root = path.resolve(path.dirname(process.execPath), "..");
  const candidate = path.join(root, "include", "node");
  if (fs.existsSync(path.join(candidate, "node_api.h"))) return candidate;
  return null;
}

function loadRenameNoReplace() {
  if (loadRenameNoReplace.fn) return loadRenameNoReplace.fn;
  const sourcePath = path.join(__dirname, "rename-noreplace.c");
  const source = fs.readFileSync(sourcePath);
  const hash = crypto.createHash("sha256").update(source).digest("hex");
  const id =
    process.platform + "-" + process.arch + "-abi" + process.versions.modules;
  const prebuild = path.join(__dirname, "prebuilds", id + ".node");
  const stampPath = path.join(__dirname, "prebuilds", id + ".sha256");
  if (fs.existsSync(prebuild) && fs.existsSync(stampPath)) {
    if (fs.readFileSync(stampPath, "utf8").trim() === hash) {
      loadRenameNoReplace.fn = require(prebuild).renameNoReplace;
      return loadRenameNoReplace.fn;
    }
  }
  const include = nodeIncludeDir();
  if (!include) {
    throw new Error("node headers are required to build the no-replace rename");
  }
  const cache = path.join(
    os.tmpdir(),
    "vue-tsc-rename-" + id + "-" + hash.slice(0, 16) + ".node"
  );
  if (!fs.existsSync(cache)) {
    const partial = cache + "." + process.pid;
    const args = [
      "-shared",
      "-fPIC",
      "-I",
      include,
      "-DNODE_GYP_MODULE_NAME=rename_noreplace",
      "-o",
      partial,
      sourcePath,
    ];
    if (process.platform === "darwin") {
      args.splice(1, 0, "-undefined", "dynamic_lookup");
    }
    const result = spawnSync(process.env.CC || "cc", args, { encoding: "utf8" });
    if (result.status !== 0) {
      try {
        fs.unlinkSync(partial);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      throw new Error(
        "could not build the no-replace rename helper\n" +
          (result.stderr || result.error || "")
      );
    }
    try {
      fs.renameSync(partial, cache);
    } catch (error) {
      if (error.code !== "EEXIST" && !fs.existsSync(cache)) throw error;
    }
  }
  loadRenameNoReplace.fn = require(cache).renameNoReplace;
  return loadRenameNoReplace.fn;
}

function renameNoReplace(from, to) {
  loadRenameNoReplace()(from, to);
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
  present.delete(markerName);
  if (present.size !== archive.size) return false;
  for (const [name, size] of archive) {
    if (present.get(name) !== size) return false;
  }
  return true;
}

function treeMatches(dir, archive) {
  return Boolean(archive) && nameExists(dir) && matchesArchive(dir, archive);
}

function mismatchError() {
  return new Error("extracted vue-tsc volar does not match the pinned archive");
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
  const root = options.vueTscDir;
  const destDir = publishedPath(root);
  const archive = await loadArchive(options);
  if (nameExists(destDir)) {
    if (treeMatches(destDir, archive)) return;
    throw incompleteError(destDir);
  }
  if (!archive) throw new Error("pinned volar archive is required");
  const tree = fs.mkdtempSync(path.join(root, stagingPrefix));
  try {
    if (options.extract) await options.extract(tree);
    else await extractZip(options.vsix, tree, options.unzipper);
    if (!treeMatches(tree, archive)) throw mismatchError();
    fs.writeFileSync(path.join(tree, markerName), "extracted\n");
    fs.chmodSync(tree, publishedMode);
    if (options && typeof options.beforePublish === "function") {
      await options.beforePublish();
    }
    const rename = (options && options.renameSync) || renameNoReplace;
    let published = false;
    try {
      rename(tree, destDir);
      published = true;
    } catch (error) {
      if (!isExistingName(error, publishPlatform(options))) throw error;
      // EPERM with no entry at dest is a real permission failure.
      if (!nameExists(destDir)) throw error;
      if (!treeMatches(destDir, archive)) throw incompleteError(destDir);
    }
    if (!published) removeTree(tree);
  } catch (error) {
    removeTree(tree);
    throw error;
  }
}

async function main() {
  await installVolar({
    vueTscDir,
    vsix,
    unzipper: resolveUnzipper(vueTscDir),
    expectedFiles: EXPECTED_FILES,
  });
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  EXPECTED_FILES,
  installVolar,
  intrinsicPath,
  isComplete,
  privateName,
  publishedMode,
  publishedPath,
  removeTree,
  renameNoReplace,
  resolveUnzipper,
  stagingPrefix,
};
