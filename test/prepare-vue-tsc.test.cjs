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
  isComplete,
  publishedMode,
  removeTree,
  resolveUnzipper,
} = require('../scripts/prepare-vue-tsc.js');

function assertPosixMode(file, mode) {
  if (process.platform === 'win32') return;
  assert.equal(fs.statSync(file).mode & 0o777, mode);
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

function assertPublished(vueTscDir) {
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.lstatSync(dest).isSymbolicLink(), true);
  const target = path.resolve(vueTscDir, fs.readlinkSync(dest));
  assert.equal(path.dirname(target), path.resolve(vueTscDir));
  assert.equal(path.basename(target).startsWith('.volar-'), true);
  assert.equal(fs.statSync(target).isDirectory(), true);
  const extras = fs.readdirSync(vueTscDir).filter((name) => {
    return name.startsWith('.volar-') && path.resolve(vueTscDir, name) !== target;
  });
  assert.deepEqual(extras, []);
  return target;
}

function codeError(code) {
  const error = new Error('publish ' + code);
  error.code = code;
  return error;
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
    const onExit = (code) => {
      finish(new Error('exited ' + code + ' before ' + path.basename(file)));
    };
    child.on('exit', onExit);
    const arm = () => {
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
    };
    arm();
  });
}

function collectExit(child) {
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  return new Promise((resolve) => {
    child.once('exit', (code) => {
      resolve({
        code,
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

test('a failed volar check deletes the temp directory and does not publish', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-fail-'));
  trackTemp(t, vueTscDir);
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        fs.writeFileSync(path.join(dir, 'partial'), 'x');
      },
    }),
    /expected 2/
  );
  assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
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

test('the published volar root keeps the package directory mode', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-mode-'));
  trackTemp(t, vueTscDir);
  const stageProbe = fs.mkdtempSync(path.join(vueTscDir, '.volar-'));
  assertPosixMode(stageProbe, 0o700);
  fs.rmdirSync(stageProbe);
  await installVolar({
    vueTscDir,
    expectedFiles: 2,
    extract(dir) {
      writeComplete(dir, 'mode');
    },
  });
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'mode');
  assertPosixMode(dest, publishedMode);
  assert.equal(publishedMode, 0o755);
  assertPublished(vueTscDir);
});

test('a read-only complete cache is used without chmod', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-ro-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  writeComplete(dest, 'cached');
  fs.writeFileSync(path.join(dest, '.extracted'), 'extracted\n');
  fs.chmodSync(dest, 0o555);
  const originalChmod = fs.chmodSync;
  const originalWrite = fs.writeFileSync;
  let wrote = false;
  fs.chmodSync = function chmodSync(file, mode) {
    const resolved = path.resolve(String(file));
    if (resolved === dest || resolved.startsWith(dest + path.sep)) {
      const error = new Error('read-only file system');
      error.code = 'EROFS';
      throw error;
    }
    return originalChmod.call(this, file, mode);
  };
  fs.writeFileSync = function writeFileSync(file) {
    const resolved = path.resolve(String(file));
    if (resolved === dest || resolved.startsWith(dest + path.sep)) wrote = true;
    return originalWrite.apply(this, arguments);
  };
  try {
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      archive: archiveFor('cached'),
      extract() {
        throw new Error('complete cache should not be extracted again');
      },
    });
  } finally {
    fs.chmodSync = originalChmod;
    fs.writeFileSync = originalWrite;
  }
  assert.equal(wrote, false);
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'cached');
  assert.equal(isComplete(dest), true);
  assertPosixMode(dest, 0o555);
});

test('an empty volar directory is reported and left in place', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-empty-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  fs.mkdirSync(dest);
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract() {
        throw new Error('empty volar should not be replaced');
      },
    }),
    /incomplete/
  );
  assert.deepEqual(fs.readdirSync(dest), []);
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
});

test('an empty volar created immediately before publish is not replaced', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-empty-race-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'incoming');
      },
      beforePublish() {
        fs.mkdirSync(dest);
      },
    }),
    /incomplete/
  );
  const stat = fs.lstatSync(dest);
  assert.equal(stat.isSymbolicLink(), false);
  assert.equal(stat.isDirectory(), true);
  assert.deepEqual(fs.readdirSync(dest), []);
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
});

test('an incomplete volar directory is reported and left in place', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-partial-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  fs.mkdirSync(dest);
  fs.writeFileSync(path.join(dest, 'partial'), 'kept');
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'incoming');
      },
    }),
    /incomplete/
  );
  assert.equal(fs.readFileSync(path.join(dest, 'partial'), 'utf8'), 'kept');
  assert.equal(isComplete(dest), false);
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
});

test('a leftover lock file does not block publication', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-lockfile-'));
  trackTemp(t, vueTscDir);
  const lockFile = path.join(vueTscDir, '.volar.lock');
  fs.writeFileSync(lockFile, '{"pid":1,"nonce":"old"}\n');
  await installVolar({
    vueTscDir,
    expectedFiles: 2,
    extract(dir) {
      writeComplete(dir, 'published');
    },
  });
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'published');
  assert.equal(isComplete(dest), true);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), '{"pid":1,"nonce":"old"}\n');
});

test('publication does not spawn a lock command', async (t) => {
  const childProcess = require('node:child_process');
  const original = childProcess.spawn;
  childProcess.spawn = function spawn() {
    throw new Error('publication spawned a command');
  };
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-spawn-'));
  trackTemp(t, vueTscDir);
  try {
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract(dir) {
        writeComplete(dir, 'nospawn');
      },
    });
  } finally {
    childProcess.spawn = original;
  }
  assert.equal(
    fs.readFileSync(path.join(vueTscDir, 'volar', 'payload'), 'utf8'),
    'nospawn'
  );
});

test('two installers publish one verified tree', { timeout: 10000 }, async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-race-'));
  trackTemp(t, vueTscDir);
  const signalDir = path.join(vueTscDir, 'signals');
  fs.mkdirSync(signalDir);
  const worker = path.join(__dirname, 'prepare-vue-tsc-worker.cjs');
  const spawnLabel = (label) => {
    const child = spawn(
      process.execPath,
      [worker, label, vueTscDir, signalDir],
      { cwd: path.join(__dirname, '..') }
    );
    trackChild(t, child);
    return child;
  };
  const first = spawnLabel('a');
  const firstReady = waitForFile(path.join(signalDir, 'a-ready'), first);
  const firstExit = collectExit(first);
  const second = spawnLabel('b');
  const secondReady = waitForFile(path.join(signalDir, 'b-ready'), second);
  const secondExit = collectExit(second);
  await Promise.all([firstReady, secondReady]);
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.existsSync(dest), false);
  fs.writeFileSync(path.join(signalDir, 'a-go'), '1');
  await waitForFile(path.join(signalDir, 'a-done'), first);
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'a');
  fs.writeFileSync(path.join(signalDir, 'b-go'), '1');
  const firstResult = await firstExit;
  const secondResult = await secondExit;
  assert.equal(firstResult.code, 0, firstResult.err + firstResult.out);
  assert.equal(secondResult.code, 0, secondResult.err + secondResult.out);
  assert.equal(firstResult.err + secondResult.err, '');
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(intrinsicPath(dest), 'utf8'), 'a\n');
  assert.equal(isComplete(dest), true);
  assertPosixMode(dest, 0o755);
  assertPublished(vueTscDir);
});

for (const code of ['EEXIST', 'ENOTEMPTY']) {
  test(code + ' during publish keeps an unmarked matching tree', async (t) => {
    const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-' + code + '-'));
    trackTemp(t, vueTscDir);
    const dest = path.join(vueTscDir, 'volar');
    await installVolar({
      vueTscDir,
      expectedFiles: 2,
      platform: 'linux',
      archive: archiveFor('winner'),
      extract(dir) {
        writeComplete(dir, 'loser');
      },
      linkSync() {
        writeComplete(dest, 'winner');
        throw codeError(code);
      },
    });
    assert.equal(fs.lstatSync(dest).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'winner');
    assert.equal(fs.existsSync(path.join(dest, '.extracted')), false);
    assert.deepEqual(
      fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
      []
    );
  });
}

test('windows EPERM after a complete publish keeps that tree', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-eperm-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  await installVolar({
    vueTscDir,
    expectedFiles: 2,
    platform: 'win32',
    extract(dir) {
      writeComplete(dir, 'loser');
    },
    archive: archiveFor('winner'),
    linkSync() {
      writeComplete(dest, 'winner');
      throw codeError('EPERM');
    },
  });
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'winner');
  assert.equal(fs.existsSync(path.join(dest, '.extracted')), false);
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
});

test('posix EPERM is rethrown when a destination is present', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-eperm-posix-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      platform: 'linux',
      archive: archiveFor('winner'),
      extract(dir) {
        writeComplete(dir, 'loser');
      },
      linkSync() {
        writeComplete(dest, 'winner');
        throw codeError('EPERM');
      },
    }),
    (error) => error.code === 'EPERM'
  );
});

test('windows EPERM with no destination is rethrown', async (t) => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-eperm-miss-'));
  trackTemp(t, vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      expectedFiles: 2,
      platform: 'win32',
      extract(dir) {
        writeComplete(dir, 'blocked');
      },
      linkSync() {
        throw codeError('EPERM');
      },
    }),
    (error) => error.code === 'EPERM'
  );
  assert.equal(fs.existsSync(dest), false);
});

test('an unmarked tree that matches the pinned archive is reused', async (t) => {
  const realDir = path.join(__dirname, '..', 'node_modules', 'vue-tsc');
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-upgrade-'));
  trackTemp(t, vueTscDir);
  const unzipper = resolveUnzipper(realDir);
  await installVolar({
    vueTscDir,
    vsix: path.join(realDir, 'volar.vsix'),
    unzipper,
    expectedFiles: EXPECTED_FILES,
  });
  const target = assertPublished(vueTscDir);
  const dest = path.join(vueTscDir, 'volar');
  const marker = path.join(dest, '.extracted');
  const intrinsic = intrinsicPath(dest);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'extracted\n');
  fs.unlinkSync(marker);
  const stamped = fs.statSync(intrinsic).mtimeMs;
  await installVolar({
    vueTscDir,
    vsix: path.join(realDir, 'volar.vsix'),
    unzipper,
    expectedFiles: EXPECTED_FILES,
    extract() {
      throw new Error('unmarked complete tree should be reused');
    },
  });
  assert.equal(fs.existsSync(marker), false);
  assert.equal(fs.statSync(intrinsic).mtimeMs, stamped);
  assert.equal(path.resolve(vueTscDir, fs.readlinkSync(dest)), target);
  fs.appendFileSync(intrinsic, 'x');
  await assert.rejects(
    () => installVolar({
      vueTscDir,
      vsix: path.join(realDir, 'volar.vsix'),
      unzipper,
      expectedFiles: EXPECTED_FILES,
      extract() {
        throw new Error('mismatched tree should not be extracted');
      },
    }),
    /incomplete/
  );
  assert.equal(fs.readFileSync(intrinsic, 'utf8').endsWith('x'), true);
  assert.equal(fs.existsSync(marker), false);
});
