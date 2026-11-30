#!/usr/bin/env node
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

// vue-tsc 0.0.24 unpacks volar.vsix on the Extract stream's finish event.
// finish means the zip parser has accepted the archive, not that fstream has
// written every entry. On this vsix that event runs while get-intrinsic is
// still queued, vue-tsc then loads the partial tree, and the process exits
// on the missing module. Extract emits close only after each entry's writer
// has closed.
//
// The archive is extracted into a unique directory next to volar, checked
// there, and renamed into place under an exclusive lock. A failed check
// deletes that directory. The directory vue-tsc trusts is never the one
// being written.
const vueTscDir = path.join(__dirname, "..", "node_modules", "vue-tsc");
const volarDir = path.join(vueTscDir, "volar");
const vsix = path.join(vueTscDir, "volar.vsix");
const markerName = ".extracted";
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
  return require(require.resolve("unzipper", { paths: [dir] }));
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

function acquireLock(lockPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "flock",
      ["--exclusive", lockPath, "sh", "-c", "printf '%s\\n' READY; exec cat"],
      { stdio: ["pipe", "pipe", "inherit"] }
    );
    let buf = "";
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    child.on("error", fail);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString();
      if (!settled && buf.includes("READY")) {
        settled = true;
        resolve(function release() {
          return new Promise((done) => {
            child.on("exit", () => done());
            child.stdin.end();
          });
        });
      }
    });
    child.on("exit", (code) => {
      if (!settled) {
        fail(new Error("flock exited " + code + " before the lock was acquired"));
      }
    });
  });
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

function publish(tempDir, destDir) {
  const backup = destDir + ".replaced-" + process.pid;
  if (fs.existsSync(backup)) removeTree(backup);
  if (fs.existsSync(destDir)) fs.renameSync(destDir, backup);
  try {
    fs.renameSync(tempDir, destDir);
  } catch (error) {
    if (!fs.existsSync(destDir) && fs.existsSync(backup)) {
      fs.renameSync(backup, destDir);
    }
    throw error;
  }
  if (fs.existsSync(backup)) removeTree(backup);
}

async function installVerifiedTree(tempDir, destDir, lockPath) {
  const release = await acquireLock(lockPath);
  try {
    if (isComplete(destDir)) {
      removeTree(tempDir);
      return;
    }
    publish(tempDir, destDir);
  } finally {
    await release();
  }
}

async function installVolar(options) {
  const root = options.vueTscDir;
  const destDir = path.join(root, "volar");
  if (isComplete(destDir)) return;
  const tempDir = fs.mkdtempSync(path.join(root, ".volar-"));
  try {
    if (options.extract) await options.extract(tempDir);
    else await extractZip(options.vsix, tempDir, options.unzipper);
    const files = countFiles(tempDir);
    if (
      !fs.existsSync(intrinsicPath(tempDir)) ||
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
    fs.writeFileSync(path.join(tempDir, markerName), "extracted\n");
    await installVerifiedTree(tempDir, destDir, path.join(root, ".volar.lock"));
  } catch (error) {
    removeTree(tempDir);
    throw error;
  }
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
  acquireLock,
  installVolar,
  intrinsicPath,
  isComplete,
  removeTree,
  resolveUnzipper,
};
