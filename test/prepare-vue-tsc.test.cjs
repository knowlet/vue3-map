const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  EXPECTED_FILES,
  installVolar,
  intrinsicPath,
  releaseTree,
  removeTree,
  resolveUnzipper,
  stagingPrefix,
} = require('../scripts/prepare-vue-tsc.js');

const preparePath = path.join(__dirname, '..', 'scripts', 'prepare-vue-tsc.js');

function assertPosixMode(file, mode) {
  if (process.platform === 'win32') return;
  assert.equal(fs.lstatSync(file).mode & 0o777, mode);
}

function writeComplete(dir, label) {
  fs.mkdirSync(path.dirname(intrinsicPath(dir)), { recursive: true });
  fs.writeFileSync(intrinsicPath(dir), label + '\n');
  fs.writeFileSync(path.join(dir, 'payload'), label);
}

function archiveFor(label) {
  return new Map([
    ['payload', Buffer.byteLength(label)],
    [
      'extension/node_modules/get-intrinsic/package.json',
      Buffer.byteLength(label + '\n'),
    ],
  ]);
}

function stagingNames(vueTscDir) {
  return fs.readdirSync(vueTscDir).filter((name) => name.startsWith(stagingPrefix));
}

function assertTempTree(tree) {
  assert.equal(fs.realpathSync(path.dirname(tree)), fs.realpathSync(os.tmpdir()));
  assert.equal(path.basename(tree).startsWith(stagingPrefix), true);
  assert.equal(fs.lstatSync(tree).isSymbolicLink(), false);
}

function makeRemovable(dir) {
  if (!fs.existsSync(dir)) return;
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    fs.chmodSync(dir, stat.mode | 0o700);
    for (const name of fs.readdirSync(dir)) makeRemovable(path.join(dir, name));
    return;
  }
  fs.chmodSync(dir, stat.mode | 0o200);
}

function trackTemp(t, dir) {
  t.after(() => {
    makeRemovable(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

function trackChild(t, child) {
  const kill = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  if (t.signal) {
    if (t.signal.aborted) kill();
    else t.signal.addEventListener('abort', kill);
  }
  t.after(() => {
    if (t.signal) t.signal.removeEventListener('abort', kill);
    kill();
  });
}

function collectExit(child) {
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      resolve({
        code,
        signal,
        out: Buffer.concat(out).toString(),
        err: Buffer.concat(err).toString(),
      });
    });
  });
}

test('unzipper resolves from vue-tsc even when it is not hoisted', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-nested-'));
  trackTemp(t, root);
  const vueTscDir = path.join(root, 'vue-tsc');
  const nested = path.join(vueTscDir, 'node_modules', 'unzipper');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, 'package.json'), '{"main":"index.js"}\n');
  fs.writeFileSync(
    path.join(nested, 'index.js'),
    'module.exports = { fromFixture: true };\n'
  );
  assert.equal(resolveUnzipper(vueTscDir).fromFixture, true);
  assert.equal(
    require.resolve('unzipper', { paths: [vueTscDir] }),
    path.join(nested, 'index.js')
  );
});

test('unzipper resolves beside the real package when vue-tsc is a symlink', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-link-'));
  trackTemp(t, root);
  const realDir = path.join(root, 'store', 'node_modules', 'vue-tsc');
  const unzipperDir = path.join(root, 'store', 'node_modules', 'unzipper');
  fs.mkdirSync(realDir, { recursive: true });
  fs.mkdirSync(unzipperDir, { recursive: true });
  fs.writeFileSync(path.join(unzipperDir, 'package.json'), '{"main":"index.js"}\n');
  fs.writeFileSync(
    path.join(unzipperDir, 'index.js'),
    'module.exports = { fromRealPath: true };\n'
  );
  const linkParent = path.join(root, 'project', 'node_modules');
  fs.mkdirSync(linkParent, { recursive: true });
  const link = path.join(linkParent, 'vue-tsc');
  fs.symlinkSync(realDir, link);
  assert.throws(
    () => require.resolve('unzipper', { paths: [link] }),
    (error) => error.code === 'MODULE_NOT_FOUND'
  );
  assert.equal(resolveUnzipper(link).fromRealPath, true);
  assert.equal(
    require.resolve('unzipper', { paths: [fs.realpathSync(link)] }),
    path.join(unzipperDir, 'index.js')
  );
});

function waitForFile(file, child) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      if (watcher) watcher.close();
      child.removeListener('exit', onExit);
      if (error) reject(error);
      else resolve();
    };
    const onExit = (code, signal) => {
      finish(new Error('exited ' + (signal || code) + ' before ' + path.basename(file)));
    };
    child.on('exit', onExit);
    if (fs.existsSync(file)) {
      finish();
      return;
    }
    const dir = path.dirname(file);
    const base = path.basename(file);
    watcher = fs.watch(dir, (_event, name) => {
      if (name && String(name) !== base) return;
      if (fs.existsSync(file)) finish();
    });
    watcher.on('error', finish);
    if (fs.existsSync(file)) finish();
  });
}

test('a failed volar check deletes the temp directory', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-fail-'));
  trackTemp(t, vueTscDir);
  let extracted = null;
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      archive: archiveFor('kept'),
      extract(dir) {
        extracted = dir;
        fs.writeFileSync(path.join(dir, 'partial'), 'x');
      },
    }),
    /does not match/
  );
  assert.equal(path.basename(extracted).startsWith(stagingPrefix), true);
  assert.equal(fs.realpathSync(path.dirname(extracted)), fs.realpathSync(os.tmpdir()));
  assert.equal(fs.existsSync(extracted), false);
  assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
  assert.deepEqual(fs.readdirSync(vueTscDir), []);
});

test('removing a tree works where fs.rmSync is absent', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-rm-'));
  trackTemp(t, root);
  const nested = path.join(root, 'a', 'b.txt');
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.writeFileSync(nested, 'x');
  const original = fs.rmSync;
  fs.rmSync = undefined;
  try {
    removeTree(root);
  } finally {
    fs.rmSync = original;
  }
  assert.equal(fs.existsSync(root), false);
});

test('a verified extract stays private to that call', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-private-'));
  trackTemp(t, vueTscDir);
  let extracts = 0;
  const first = await installVolar({
    vueTscDir,
    expectedFiles: 2,
    archive: archiveFor('once'),
    extract(dir) {
      extracts += 1;
      writeComplete(dir, 'once');
    },
  });
  assert.equal(extracts, 1);
  assertTempTree(first);
  assert.equal(fs.readFileSync(path.join(first, 'payload'), 'utf8'), 'once');
  assertPosixMode(first, 0o700);
  assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
  assert.deepEqual(fs.readdirSync(vueTscDir), []);
  const second = await installVolar({
    vueTscDir,
    expectedFiles: 2,
    archive: archiveFor('once'),
    extract(dir) {
      extracts += 1;
      writeComplete(dir, 'once');
    },
  });
  assert.equal(extracts, 2);
  assert.notEqual(second, first);
  assert.equal(fs.readFileSync(path.join(first, 'payload'), 'utf8'), 'once');
  releaseTree(first);
  releaseTree(second);
  assert.deepEqual(stagingNames(vueTscDir), []);
});

test('a first install rejects a right count with one wrong size', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-size-'));
  trackTemp(t, vueTscDir);
  let extracted = null;
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      archive: archiveFor('right'),
      extract(dir) {
        extracted = dir;
        writeComplete(dir, 'right');
        const payload = path.join(dir, 'payload');
        const bytes = fs.readFileSync(payload);
        fs.writeFileSync(payload, bytes.subarray(0, bytes.length - 1));
      },
    }),
    /does not match/
  );
  assert.equal(fs.existsSync(extracted), false);
  assert.equal(fs.realpathSync(path.dirname(extracted)), fs.realpathSync(os.tmpdir()));
  assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
  assert.deepEqual(fs.readdirSync(vueTscDir), []);
});

test('installation does not spawn a command', async (t) => {
  for (const name of ['prepare-vue-tsc.js', 'vue-tsc.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', name), 'utf8');
    assert.equal(source.includes('child_process'), false);
    assert.equal(source.includes('spawnSync'), false);
  }
  assert.equal(fs.existsSync(path.join(__dirname, '..', 'scripts', 'rename-noreplace.c')), false);
  assert.equal(
    fs.existsSync(path.join(__dirname, '..', 'scripts', 'prebuilds', 'linux-x64-abi137.node')),
    false
  );
  const childProcess = require('node:child_process');
  const originalSpawn = childProcess.spawn;
  const originalSpawnSync = childProcess.spawnSync;
  childProcess.spawn = function spawn() {
    throw new Error('installation spawned a command');
  };
  childProcess.spawnSync = function spawnSync() {
    throw new Error('installation spawned a command');
  };
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-spawn-'));
  trackTemp(t, vueTscDir);
  try {
    const tree = await installVolar({
      vueTscDir,
      expectedFiles: 2,
      archive: archiveFor('nospawn'),
      extract(dir) {
        writeComplete(dir, 'nospawn');
      },
    });
    assert.equal(fs.readFileSync(path.join(tree, 'payload'), 'utf8'), 'nospawn');
    assertTempTree(tree);
    releaseTree(tree);
  } finally {
    childProcess.spawn = originalSpawn;
    childProcess.spawnSync = originalSpawnSync;
  }
});

test('two installs keep separate trees', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-two-'));
  trackTemp(t, vueTscDir);
  const install = (label) => installVolar({
    vueTscDir,
    expectedFiles: 2,
    archive: archiveFor(label),
    extract(dir) {
      writeComplete(dir, label);
    },
  });
  const [first, second] = await Promise.all([install('a'), install('b')]);
  assert.notEqual(first, second);
  assert.equal(fs.readFileSync(path.join(first, 'payload'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(path.join(second, 'payload'), 'utf8'), 'b');
  assertTempTree(first);
  assertTempTree(second);
  assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
  assert.deepEqual(fs.readdirSync(vueTscDir), []);
  releaseTree(first);
  releaseTree(second);
});

test('the pinned archive extracts to a private directory', async (t) => {
  const realDir = path.join(__dirname, '..', 'node_modules', 'vue-tsc');
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-archive-'));
  trackTemp(t, vueTscDir);
  const tree = await installVolar({
    vueTscDir,
    vsix: path.join(realDir, 'volar.vsix'),
    unzipper: resolveUnzipper(realDir),
    expectedFiles: EXPECTED_FILES,
  });
  assert.equal(fs.existsSync(intrinsicPath(tree)), true);
  assertTempTree(tree);
  assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
  assert.deepEqual(fs.readdirSync(vueTscDir), []);
  releaseTree(tree);
});

test('the private tree is removed when the process exits', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-exit-'));
  trackTemp(t, vueTscDir);
  const marker = path.join(vueTscDir, 'tree-path');
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const path = require('path');
    const { installVolar, intrinsicPath } = require(process.env.PREPARE);
    installVolar({
      vueTscDir: process.env.VUE_TSC_DIR,
      expectedFiles: 2,
      archive: new Map([
        ['payload', 1],
        ['extension/node_modules/get-intrinsic/package.json', 2],
      ]),
      extract(dir) {
        fs.mkdirSync(path.dirname(intrinsicPath(dir)), { recursive: true });
        fs.writeFileSync(intrinsicPath(dir), 'a\\n');
        fs.writeFileSync(path.join(dir, 'payload'), 'a');
      },
    }).then((tree) => {
      fs.writeFileSync(process.env.TREE_MARKER, tree);
      process.exit(0);
    }).catch((error) => {
      console.error(error);
      process.exit(1);
    });
  `], {
    env: {
      ...process.env,
      PREPARE: preparePath,
      VUE_TSC_DIR: vueTscDir,
      TREE_MARKER: marker,
    },
  });
  trackChild(t, child);
  const result = await collectExit(child);
  assert.equal(result.code, 0, result.err + result.out);
  const tree = fs.readFileSync(marker, 'utf8');
  assert.equal(fs.existsSync(tree), false);
  assert.deepEqual(fs.readdirSync(vueTscDir), ['tree-path']);
});

test('a read-only package directory extracts into the system temp directory', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-ro-pkg-'));
  trackTemp(t, vueTscDir);
  fs.chmodSync(vueTscDir, 0o555);
  try {
    const tree = await installVolar({
      vueTscDir,
      expectedFiles: 2,
      archive: archiveFor('readonly'),
      extract(dir) {
        writeComplete(dir, 'readonly');
      },
    });
    assertTempTree(tree);
    assert.equal(fs.readFileSync(path.join(tree, 'payload'), 'utf8'), 'readonly');
    assert.deepEqual(fs.readdirSync(vueTscDir), []);
    releaseTree(tree);
  } finally {
    fs.chmodSync(vueTscDir, 0o755);
  }
});

test('SIGINT and SIGTERM remove the tree and cancel the process', { timeout: 10000 }, async (t) => {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-signal-'));
    trackTemp(t, vueTscDir);
    const marker = path.join(vueTscDir, 'tree-path');
    const child = spawn(process.execPath, ['-e', `
      const fs = require('fs');
      const path = require('path');
      const { installVolar } = require(process.env.PREPARE);
      installVolar({
        vueTscDir: process.env.VUE_TSC_DIR,
        expectedFiles: 2,
        archive: new Map([
          ['payload', 1],
          ['extension/node_modules/get-intrinsic/package.json', 2],
        ]),
        extract(dir) {
          fs.writeFileSync(path.join(dir, 'partial'), 'x');
          fs.writeFileSync(process.env.TREE_MARKER, dir);
          process.stdin.resume();
          return new Promise(() => {});
        },
      }).catch((error) => {
        console.error(error);
        process.exit(1);
      });
    `], {
      env: {
        ...process.env,
        PREPARE: preparePath,
        VUE_TSC_DIR: vueTscDir,
        TREE_MARKER: marker,
      },
    });
    trackChild(t, child);
    await waitForFile(marker, child);
    const tree = fs.readFileSync(marker, 'utf8');
    assert.equal(fs.readFileSync(path.join(tree, 'partial'), 'utf8'), 'x');
    child.kill(signal);
    const result = await collectExit(child);
    assert.equal(result.signal, signal, result.err + result.out);
    assert.equal(result.code, null);
    assert.equal(fs.existsSync(tree), false);
  }
});
