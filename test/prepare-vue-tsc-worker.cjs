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
  const label = process.argv[2];
  const vueTscDir = process.argv[3];
  const signalDir = process.argv[4];
  await installVolar({
    vueTscDir,
    expectedFiles: 2,
    archive: new Map([
      ['payload', Buffer.byteLength(label)],
      [
        'extension/node_modules/get-intrinsic/package.json',
        Buffer.byteLength(label + '\n'),
      ],
    ]),
    extract(dir) {
      writeComplete(dir, label);
    },
    async beforePublish() {
      fs.writeFileSync(path.join(signalDir, label + '-ready'), '1');
      await waitForFile(path.join(signalDir, label + '-go'));
    },
  });
  fs.writeFileSync(path.join(signalDir, label + '-done'), '1');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
