#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

// vue-tsc 0.0.24 unpacks volar.vsix on the Extract stream's finish event.
// finish means the zip parser has accepted the archive, not that fstream has
// written every entry. On this vsix that event runs while get-intrinsic is
// still queued, vue-tsc then loads the partial tree, and the process exits
// on the missing module. Extract emits close only after each entry's writer
// has closed.
//
// The directory named volar is only a symlink. Each installer fills its own
// private directory, checks that directory against the pinned archive, and
// then creates the symlink. symlink fails when the name already exists, so
// an empty directory stock vue-tsc creates in that gap is left alone and is
// never the directory this script wrote. mkdtemp is mode 0700. The private
// directory is set to 0755 before the link. A later build that can already
// read a matching tree does not change it and does not write into it.
//
// One check decides whether a tree is usable: its file paths and sizes match
// the archive. The .extracted marker is written only inside the private
// directory before the link. It is not part of the check, and it is not
// added to a tree that is already published. A read-only or unmarked tree
// is compared to the archive on every build.
//
// EEXIST and ENOTEMPTY, and EPERM on Windows, mean the name may already be
// present. The tree there is judged with the same check. EPERM with nothing
// at the name is a real permission error.
const vueTscDir = path.join(__dirname, "..", "node_modules", "vue-tsc");
const volarDir = path.join(vueTscDir, "volar");
const vsix = path.join(vueTscDir, "volar.vsix");
const markerName = ".extracted";
const publishedMode = 0o755;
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

function removeTree(dir) {
  if (!fs.existsSync(dir)) return;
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

function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countFiles(full);
    else count += 1;
  }
  return count;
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
  // A Windows publish into an existing directory can fail with EPERM.
  return error.code === "EPERM" && platform === "win32";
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
  if (!root.isDirectory() && !root.isSymbolicLink()) return null;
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

function placeTree(tree, destDir, linkSync) {
  const target = path.basename(tree);
  if (process.platform === "win32") linkSync(target, destDir, "junction");
  else linkSync(target, destDir);
}

async function publish(tree, destDir, options, archive) {
  fs.chmodSync(tree, publishedMode);
  if (options && typeof options.beforePublish === "function") {
    await options.beforePublish();
  }
  const linkSync = (options && options.linkSync) || fs.symlinkSync;
  try {
    placeTree(tree, destDir, linkSync);
  } catch (error) {
    if (!isExistingName(error, publishPlatform(options))) throw error;
    // EPERM with nothing at dest is a real permission failure.
    if (!nameExists(destDir)) throw error;
    if (treeMatches(destDir, archive)) return false;
    throw incompleteError(destDir);
  }
  return true;
}

async function installVolar(options) {
  const root = options.vueTscDir;
  const destDir = path.join(root, "volar");
  const archive = await loadArchive(options);
  if (nameExists(destDir)) {
    if (treeMatches(destDir, archive)) return;
    throw incompleteError(destDir);
  }
  const tree = fs.mkdtempSync(path.join(root, ".volar-"));
  try {
    if (options.extract) await options.extract(tree);
    else await extractZip(options.vsix, tree, options.unzipper);
    const files = countFiles(tree);
    if (
      !fs.existsSync(intrinsicPath(tree)) ||
      files !== options.expectedFiles
    ) {
      throw new Error(
        "vue-tsc volar extraction closed with " +
          files +
          " files; expected " +
          options.expectedFiles +
          " including get-intrinsic"
      );
    }
    fs.writeFileSync(path.join(tree, markerName), "extracted\n");
    const linked = await publish(tree, destDir, options, archive);
    if (!linked) removeTree(tree);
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
  publishedMode,
  removeTree,
  resolveUnzipper,
};
