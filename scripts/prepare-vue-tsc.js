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
// 0700. The staged child is set to 0755 before it is published, which is
// what the merge-base extraction produced. A later build that can already
// read a complete tree leaves that tree's permissions alone.
const vueTscDir = path.join(__dirname, "..", "node_modules", "vue-tsc");
const volarDir = path.join(vueTscDir, "volar");
const vsix = path.join(vueTscDir, "volar.vsix");
const markerName = ".extracted";
const publishedMode = 0o755;
// Owner death does not change the lock file, so liveness cannot depend on
// fs.watch or fs.watchFile. This is the recheck interval.
const ownerPollMs = 50;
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
  let text;
  try {
    text = fs.readFileSync(lockPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const info = JSON.parse(text);
    if (!info || typeof info !== "object") return null;
    return info;
  } catch (error) {
    return null;
  }
}

function holderAlive(info) {
  return !!(info && pidAlive(info.pid));
}

function lockIdentity(info) {
  if (!info) return null;
  return String(info.pid) + ":" + String(info.nonce);
}

function unlinkIfPresent(file) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function waitForHolder(lockPath, onListening) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let dirWatcher = null;
    let timer = null;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
      if (dirWatcher) dirWatcher.close();
      dirWatcher = null;
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      stop();
      resolve();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      stop();
      reject(error);
    };
    // One read. ENOENT means the holder already released the file.
    const released = () => {
      const info = readLock(lockPath);
      return info === undefined || !holderAlive(info);
    };
    let open;
    try {
      open = released();
    } catch (error) {
      fail(error);
      return;
    }
    if (open) {
      finish();
      return;
    }
    const dir = path.dirname(lockPath);
    const base = path.basename(lockPath);
    try {
      dirWatcher = fs.watch(dir, (_event, filename) => {
        if (filename && String(filename) !== base) return;
        try {
          if (released()) finish();
        } catch (error) {
          fail(error);
        }
      });
    } catch (error) {
      fail(error);
      return;
    }
    dirWatcher.on("error", fail);
    // Stat watches do not run when the owner dies and the file is unchanged.
    timer = setInterval(() => {
      try {
        if (released()) finish();
      } catch (error) {
        fail(error);
      }
    }, ownerPollMs);
    if (typeof onListening === "function") onListening();
  });
}

async function withRecoveryLock(lockPath, fn) {
  const recovery = lockPath + ".recover";
  const payload = JSON.stringify({
    pid: process.pid,
    nonce: crypto.randomBytes(8).toString("hex"),
  });
  const claim =
    recovery + ".claim-" + process.pid + "-" + crypto.randomBytes(4).toString("hex");
  fs.writeFileSync(claim, payload);
  try {
    fs.linkSync(claim, recovery);
  } catch (error) {
    unlinkIfPresent(claim);
    if (error.code !== "EEXIST") throw error;
    const observed = readLock(recovery);
    if (observed !== undefined && !holderAlive(observed)) {
      const current = readLock(recovery);
      if (
        current !== undefined &&
        lockIdentity(current) === lockIdentity(observed) &&
        !holderAlive(current)
      ) {
        unlinkIfPresent(recovery);
      }
    } else if (holderAlive(observed)) {
      await waitForHolder(recovery);
    }
    return false;
  }
  try {
    unlinkIfPresent(claim);
    return await fn();
  } finally {
    let current;
    try {
      current = fs.readFileSync(recovery, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      current = undefined;
    }
    if (current === payload) unlinkIfPresent(recovery);
  }
}

async function stealIfStale(lockPath, hooks) {
  const observed = readLock(lockPath);
  if (observed === undefined) return true;
  if (holderAlive(observed)) return false;
  if (hooks && typeof hooks.onStaleObserved === "function") {
    await hooks.onStaleObserved(observed);
  }
  return withRecoveryLock(lockPath, () => {
    const current = readLock(lockPath);
    if (current === undefined) return true;
    if (lockIdentity(current) !== lockIdentity(observed)) return false;
    if (holderAlive(current)) return false;
    unlinkIfPresent(lockPath);
    return true;
  });
}

function waitForLock(lockPath, onListening) {
  return waitForHolder(lockPath, onListening);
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
      unlinkIfPresent(claim);
      if (error.code !== "EEXIST") throw error;
      if (await stealIfStale(lockPath, hooks)) continue;
      await waitForLock(lockPath, () => {
        if (!notedWait && hooks && typeof hooks.onLockWait === "function") {
          notedWait = true;
          hooks.onLockWait();
        }
      });
      continue;
    }
    unlinkIfPresent(claim);
    return function release() {
      let current;
      try {
        current = fs.readFileSync(lockPath, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (current === payload) unlinkIfPresent(lockPath);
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
  fs.chmodSync(tempDir, publishedMode);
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
}

async function installVerifiedTree(tempDir, destDir, lockPath, options) {
  const release = await acquireLock(lockPath, options);
  try {
    if (options && typeof options.whileLocked === "function") {
      await options.whileLocked();
    }
    if (isComplete(destDir)) {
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
    fs.chmodSync(tree, publishedMode);
    await installVerifiedTree(tree, destDir, path.join(root, ".volar.lock"), options);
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
  acquireLock,
  installVolar,
  intrinsicPath,
  isComplete,
  publishedMode,
  removeTree,
  resolveUnzipper,
};
