'use strict';

const fs = require('fs');
const path = require('path');
const { installVolar, intrinsicPath } = require('../scripts/prepare-vue-tsc.js');

function writeComplete(dir, label) {
  fs.mkdirSync(path.dirname(intrinsicPath(dir)), { recursive: true });
  fs.writeFileSync(intrinsicPath(dir), label + '\n');
  fs.writeFileSync(path.join(dir, 'payload'), label);
}

function waitForFile(file) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (watcher) watcher.close();
      resolve();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      if (watcher) watcher.close();
      reject(error);
    };
    if (fs.existsSync(file)) return resolve();
    const dir = path.dirname(file);
    const base = path.basename(file);
    try {
      watcher = fs.watch(dir, (_event, name) => {
        if (name && String(name) !== base) return;
        if (fs.existsSync(file)) finish();
      });
    } catch (error) {
      fail(error);
      return;
    }
    watcher.on('error', fail);
    if (fs.existsSync(file)) finish();
  });
}

async function main() {
  const role = process.argv[2];
  const vueTscDir = process.argv[3];
  const signalDir = process.argv[4];
  if (role === 'first') {
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'first');
      },
      async whileLocked() {
        fs.writeFileSync(path.join(signalDir, 'first-holding'), '1');
        await waitForFile(path.join(signalDir, 'release-first'));
      },
    });
    fs.writeFileSync(path.join(signalDir, 'first-done'), '1');
    return;
  }
  if (role === 'second') {
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'second');
        fs.writeFileSync(path.join(signalDir, 'second-extracted'), '1');
      },
      onLockWait() {
        fs.writeFileSync(path.join(signalDir, 'second-waiting'), '1');
      },
    });
    fs.writeFileSync(path.join(signalDir, 'second-done'), '1');
    return;
  }
  if (role === 'owner') {
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'owner');
      },
      async whileLocked() {
        fs.writeFileSync(path.join(signalDir, 'owner-holding'), '1');
        await waitForFile(path.join(signalDir, 'release-owner'));
      },
    });
    return;
  }
  if (role === 'waiter') {
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'waiter');
      },
      onLockWait() {
        fs.writeFileSync(path.join(signalDir, 'waiter-listening'), '1');
      },
    });
    fs.writeFileSync(path.join(signalDir, 'waiter-done'), '1');
    return;
  }
  if (role === 'stale') {
    const label = process.argv[5];
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, label);
      },
      async onStaleObserved() {
        fs.writeFileSync(path.join(signalDir, label + '-saw-stale'), '1');
        await waitForFile(path.join(signalDir, label + '-go'));
      },
      onLockWait() {
        fs.writeFileSync(path.join(signalDir, label + '-waiting'), '1');
      },
      async whileLocked() {
        fs.writeFileSync(path.join(signalDir, label + '-holding'), '1');
        await waitForFile(path.join(signalDir, label + '-release'));
      },
    });
    fs.writeFileSync(path.join(signalDir, label + '-done'), '1');
    return;
  }
  throw new Error('unknown role ' + role);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
