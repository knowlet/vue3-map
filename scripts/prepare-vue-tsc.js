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
  try {
    fs.renameSync(tempDir, destDir);
  } catch (error) {
    if (error.code !== "EEXIST" && error.code !== "ENOTEMPTY") throw error;
    // Another installer renamed a verified tree here first. Keep that tree.
    if (isComplete(destDir)) return;
    throw new Error(
      "vue-tsc volar at " +
        destDir +
        " exists but is incomplete (" +
        error.code +
        ")"
    );
  }
}

async function installVolar(options) {
  const root = options.vueTscDir;
  const destDir = path.join(root, "volar");
  if (isComplete(destDir)) return;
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
