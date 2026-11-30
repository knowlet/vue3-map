#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// vue-tsc 0.0.24 unpacks volar.vsix on the Extract stream's finish event.
// finish means the zip parser has accepted the archive, not that fstream has
// written every entry. On this vsix that event runs while get-intrinsic is
// still queued, vue-tsc then loads the partial tree, and the process exits
// on the missing module. Extract emits close only after each entry's writer
// has closed.
//
// The archive is extracted into a private staging directory, checked there,
// and the verified child is renamed into place under an exclusive lock held
// with a lock file. A failed check deletes the staging directory. The
// directory vue-tsc trusts is never the one being written. mkdtemp is mode
// 0700; the published root is mode 0755, which is what the merge-base
// extraction produced, so another user of a shared cache can traverse it.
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

function ensurePackageMode(dir) {
  if ((fs.statSync(dir).mode & 0o777) === publishedMode) return;
  fs.chmodSync(dir, publishedMode);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

function readLock(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    return null;
  }
}

function stealIfStale(lockPath) {
  const info = readLock(lockPath);
  if (info === undefined) return true;
  if (info && pidAlive(info.pid)) return false;
  const staleName =
    lockPath + ".stale-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  try {
    fs.renameSync(lockPath, staleName);
  } catch (error) {
    if (error.code === "ENOENT") return true;
    throw error;
  }
  fs.unlinkSync(staleName);
  return true;
}

function waitForLock(lockPath) {
  const seen = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : null;
  if (seen === null) return Promise.resolve();
  const info = readLock(lockPath);
  if (!info || !pidAlive(info.pid)) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const dir = path.dirname(lockPath);
    const base = path.basename(lockPath);
    let settled = false;
    let dirWatcher;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (dirWatcher) dirWatcher.close();
      fs.unwatchFile(lockPath);
      resolve();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (dirWatcher) dirWatcher.close();
      fs.unwatchFile(lockPath);
      reject(error);
    };
    try {
      dirWatcher = fs.watch(dir, (_event, filename) => {
        if (filename && String(filename) !== base) return;
        finish();
      });
    } catch (error) {
      fail(error);
      return;
    }
    dirWatcher.on("error", fail);
    fs.watchFile(lockPath, { persistent: true, interval: 200 }, () => {
      const current = readLock(lockPath);
      if (!current || !pidAlive(current.pid)) finish();
    });
    if (!fs.existsSync(lockPath)) finish();
  });
}

async function acquireLock(lockPath, hooks) {
  const payload = JSON.stringify({
    pid: process.pid,
    nonce: crypto.randomBytes(8).toString("hex"),
  });
  let notedWait = false;
  for (;;) {
    const claim =
      lockPath + ".claim-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
    fs.writeFileSync(claim, payload);
    try {
      fs.linkSync(claim, lockPath);
    } catch (error) {
      fs.unlinkSync(claim);
      if (error.code !== "EEXIST") throw error;
      if (stealIfStale(lockPath)) continue;
      if (!notedWait && hooks && typeof hooks.onLockWait === "function") {
        notedWait = true;
        hooks.onLockWait();
      }
      await waitForLock(lockPath);
      continue;
    }
    fs.unlinkSync(claim);
    return function release() {
      let current;
      try {
        current = fs.readFileSync(lockPath, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (current === payload) fs.unlinkSync(lockPath);
    };
  }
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
  ensurePackageMode(tempDir);
  const backup =
    destDir + ".replaced-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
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
  ensurePackageMode(destDir);
}

async function installVerifiedTree(tempDir, destDir, lockPath, options) {
  const release = await acquireLock(lockPath, options);
  try {
    if (options && typeof options.whileLocked === "function") {
      await options.whileLocked();
    }
    if (isComplete(destDir)) {
      ensurePackageMode(destDir);
      removeTree(tempDir);
      return;
    }
    publish(tempDir, destDir);
  } finally {
    release();
  }
}

async function installVolar(options) {
  const root = options.vueTscDir;
  const destDir = path.join(root, "volar");
  if (isComplete(destDir)) {
    ensurePackageMode(destDir);
    return;
  }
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
    fs.chmodSync(tree, publishedMode);
    await installVerifiedTree(tree, destDir, path.join(root, ".volar.lock"), options);
  } catch (error) {
    removeTree(stage);
    throw error;
  }
  removeTree(stage);
}

async function main() {
  if (isComplete(volarDir)) {
    ensurePackageMode(volarDir);
    return;
  }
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
  publishedMode,
  removeTree,
  resolveUnzipper,
};
