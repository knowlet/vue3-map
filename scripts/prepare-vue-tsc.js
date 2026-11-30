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
// Each installer extracts into its own private staging directory and checks
// the tree there. Publication is one rename of that verified child onto
// volar. The directory vue-tsc trusts is never the one being written.
// mkdtemp is mode 0700. The staged child is set to 0755 before it is
// published, which is what the merge-base extraction produced. A later build
// that can already read a complete tree leaves that tree's permissions alone.
// vue-tsc's own extract writes the same files and never creates .extracted.
// An existing tree is reused when its paths and sizes match the pinned
// archive, and the marker is added then. An empty or partial volar is
// reported and left in place. On Windows a rename onto a nonempty directory
// fails with EPERM; that is a collision when the destination is present.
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
  if (!stat.isDirectory()) {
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

function isRenameCollision(error, platform) {
  if (error.code === "EEXIST" || error.code === "ENOTEMPTY") return true;
  // Node reports EPERM, not ENOTEMPTY, when a Windows rename hits a nonempty directory.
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

function filesOnDisk(dir) {
  const files = new Map();
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    const abs = rel ? path.join(dir, rel) : dir;
    for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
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

function addMarker(dir) {
  try {
    fs.writeFileSync(path.join(dir, markerName), "extracted\n");
  } catch (error) {
    // A verified read-only tree is still usable. The next build compares
    // it to the archive again.
    if (error.code === "EROFS" || error.code === "EACCES" || error.code === "EPERM") return;
    throw error;
  }
}

async function reuseExisting(destDir, options) {
  if (!fs.existsSync(destDir)) return false;
  if (isComplete(destDir)) return true;
  if (options && options.vsix && options.unzipper) {
    const archive = await archiveFiles(options.vsix, options.unzipper);
    if (archive.size !== options.expectedFiles) {
      throw new Error(
        "pinned volar archive has " +
          archive.size +
          " files; expected " +
          options.expectedFiles
      );
    }
    if (matchesArchive(destDir, archive)) {
      addMarker(destDir);
      return true;
    }
  }
  throw incompleteError(destDir);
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

async function publish(tempDir, destDir, options) {
  fs.chmodSync(tempDir, publishedMode);
  if (options && typeof options.beforePublish === "function") {
    await options.beforePublish();
  }
  // POSIX rename replaces an empty directory. Keep an incomplete one instead.
  if (fs.existsSync(destDir)) {
    if (isComplete(destDir)) return;
    throw incompleteError(destDir);
  }
  const rename = (options && options.renameSync) || fs.renameSync;
  try {
    rename(tempDir, destDir);
  } catch (error) {
    if (!isRenameCollision(error, publishPlatform(options))) throw error;
    // EPERM with nothing at dest is a real permission failure, not a collision.
    if (!fs.existsSync(destDir)) throw error;
    if (isComplete(destDir)) return;
    throw incompleteError(destDir);
  }
}

async function installVolar(options) {
  const root = options.vueTscDir;
  const destDir = path.join(root, "volar");
  if (await reuseExisting(destDir, options)) return;
  // mkdtemp is private (0700). Publish a child created at the package mode
  // so that mode, not 0700, is what rename leaves on volar.
  const stage = fs.mkdtempSync(path.join(root, ".volar-"));
  const tree = path.join(stage, "tree");
  fs.mkdirSync(tree);
  fs.chmodSync(tree, publishedMode);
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
    await publish(tree, destDir, options);
  } catch (error) {
    removeTree(stage);
    throw error;
  }
  removeTree(stage);
}

async function main() {
  if (isComplete(volarDir)) return;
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
