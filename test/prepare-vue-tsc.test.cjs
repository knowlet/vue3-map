const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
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

test('unzipper resolves from vue-tsc even when it is not hoisted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-nested-'));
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

test('unzipper resolves beside the real package when vue-tsc is a symlink', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-link-'));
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

test('a failed volar check deletes the temp directory and does not publish', async () => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-fail-'));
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

test('removing a tree works where fs.rmSync is absent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-rm-'));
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

test('the published volar root keeps the package directory mode', async () => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-mode-'));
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
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
});

test('a read-only complete cache is used without chmod', async () => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-ro-'));
  const dest = path.join(vueTscDir, 'volar');
  writeComplete(dest, 'cached');
  fs.writeFileSync(path.join(dest, '.extracted'), 'extracted\n');
  fs.chmodSync(dest, 0o555);
  const original = fs.chmodSync;
  fs.chmodSync = function chmodSync() {
    const error = new Error('read-only file system');
    error.code = 'EROFS';
    throw error;
  };
  let promise;
  try {
    promise = installVolar({
      vueTscDir,
      expectedFiles: 2,
      extract() {
        throw new Error('complete cache should not be extracted again');
      },
    });
  } finally {
    fs.chmodSync = original;
  }
  await promise;
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'cached');
  assert.equal(isComplete(dest), true);
  assertPosixMode(dest, 0o555);
});

test('a lock left by a dead process does not block publication', async () => {
  const exited = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const [code] = await once(exited, 'exit');
  assert.equal(code, 0);
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-stale-'));
  fs.writeFileSync(
    path.join(vueTscDir, '.volar.lock'),
    JSON.stringify({ pid: exited.pid, nonce: 'stale' })
  );
  await installVolar({
    vueTscDir,
    expectedFiles: 2,
    extract(dir) {
      writeComplete(dir, 'recovered');
    },
  });
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'recovered');
  assert.equal(fs.existsSync(path.join(vueTscDir, '.volar.lock')), false);
});

test('publication does not spawn a lock command', async () => {
  const childProcess = require('node:child_process');
  const original = childProcess.spawn;
  childProcess.spawn = function spawn() {
    throw new Error('publication spawned a command');
  };
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-spawn-'));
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

function waitForEither(files, children) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let watcher;
    const names = new Set(files.map((file) => path.basename(file)));
    const found = () => files.find((file) => fs.existsSync(file));
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      if (watcher) watcher.close();
      for (const child of children) child.removeListener('exit', onExit);
      if (error) reject(error);
      else resolve(value);
    };
    const onExit = (code) => {
      const hit = found();
      if (hit) finish(hit);
      else {
        finish(
          null,
          new Error(
            'exited ' + code + ' before ' +
              files.map((file) => path.basename(file)).join(' or ')
          )
        );
      }
    };
    for (const child of children) child.on('exit', onExit);
    const arm = () => {
      const hit = found();
      if (hit) {
        finish(hit);
        return;
      }
      watcher = fs.watch(path.dirname(files[0]), (_event, name) => {
        if (name && !names.has(String(name))) return;
        const next = found();
        if (next) finish(next);
      });
      watcher.on('error', (error) => finish(null, error));
      const again = found();
      if (again) finish(again);
    };
    arm();
  });
}

function collectExit(child) {
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  return once(child, 'exit').then(([code]) => ({
    code,
    out: Buffer.concat(out).toString(),
    err: Buffer.concat(err).toString(),
  }));
}

test('two processes publish one tree and the first tree survives', { timeout: 10000 }, async () => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-procs-'));
  const signalDir = path.join(vueTscDir, 'signals');
  fs.mkdirSync(signalDir);
  const worker = path.join(__dirname, 'prepare-vue-tsc-worker.cjs');
  const args = (role) => [worker, role, vueTscDir, signalDir];
  const first = spawn(process.execPath, args('first'), { cwd: path.join(__dirname, '..') });
  const firstExit = collectExit(first);
  let second;
  let secondExit;
  try {
    await waitForFile(path.join(signalDir, 'first-holding'), first);
    second = spawn(process.execPath, args('second'), { cwd: path.join(__dirname, '..') });
    secondExit = collectExit(second);
    await waitForFile(path.join(signalDir, 'second-waiting'), second);
    assert.equal(fs.existsSync(path.join(signalDir, 'second-done')), false);
    assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
    fs.writeFileSync(path.join(signalDir, 'release-first'), '1');
    const firstResult = await firstExit;
    const secondResult = await secondExit;
    assert.equal(firstResult.code, 0, firstResult.err + firstResult.out);
    assert.equal(secondResult.code, 0, secondResult.err + secondResult.out);
  } finally {
    if (first.exitCode === null) first.kill('SIGKILL');
    if (second && second.exitCode === null) second.kill('SIGKILL');
  }
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(isComplete(dest), true);
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(intrinsicPath(dest), 'utf8'), 'first\n');
  assertPosixMode(dest, 0o755);
  const names = fs.readdirSync(vueTscDir);
  assert.equal(names.includes('.volar.lock'), false);
  assert.deepEqual(
    names.filter((name) => name.startsWith('.volar-') || name.includes('.claim-') || name.includes('.recover')),
    []
  );
});

test('a waiter publishes after the lock owner is killed', { timeout: 10000 }, async () => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-kill-'));
  const signalDir = path.join(vueTscDir, 'signals');
  fs.mkdirSync(signalDir);
  const worker = path.join(__dirname, 'prepare-vue-tsc-worker.cjs');
  const spawnRole = (role) => spawn(
    process.execPath,
    [worker, role, vueTscDir, signalDir],
    { cwd: path.join(__dirname, '..') }
  );
  const owner = spawnRole('owner');
  const ownerExit = collectExit(owner);
  let waiter;
  let waiterExit;
  try {
    await waitForFile(path.join(signalDir, 'owner-holding'), owner);
    waiter = spawnRole('waiter');
    waiterExit = collectExit(waiter);
    await waitForFile(path.join(signalDir, 'waiter-listening'), waiter);
    assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
    owner.kill('SIGKILL');
    const killed = await ownerExit;
    assert.notEqual(killed.code, 0);
    const result = await waiterExit;
    assert.equal(result.code, 0, result.err + result.out);
  } finally {
    if (owner.exitCode === null) owner.kill('SIGKILL');
    if (waiter && waiter.exitCode === null) waiter.kill('SIGKILL');
  }
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'waiter');
  assert.equal(fs.readFileSync(intrinsicPath(dest), 'utf8'), 'waiter\n');
  assert.equal(fs.existsSync(path.join(vueTscDir, '.volar.lock')), false);
});

test('two installers recover one stale lock without removing a live one', { timeout: 10000 }, async () => {
  const exited = spawn(process.execPath, ['-e', 'process.exit(0)']);
  const [code] = await once(exited, 'exit');
  assert.equal(code, 0);
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-stale-race-'));
  const signalDir = path.join(vueTscDir, 'signals');
  fs.mkdirSync(signalDir);
  fs.writeFileSync(
    path.join(vueTscDir, '.volar.lock'),
    JSON.stringify({ pid: exited.pid, nonce: 'stale' })
  );
  const worker = path.join(__dirname, 'prepare-vue-tsc-worker.cjs');
  const spawnLabel = (label) => spawn(
    process.execPath,
    [worker, 'stale', vueTscDir, signalDir, label],
    { cwd: path.join(__dirname, '..') }
  );
  const first = spawnLabel('a');
  const second = spawnLabel('b');
  const firstExit = collectExit(first);
  const secondExit = collectExit(second);
  try {
    await waitForFile(path.join(signalDir, 'a-saw-stale'), first);
    await waitForFile(path.join(signalDir, 'b-saw-stale'), second);
    assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
    // Both have read the same stale owner. Let the first replace it, and
    // only then let the second recover, while that new lock is still held.
    fs.writeFileSync(path.join(signalDir, 'a-go'), '1');
    await waitForFile(path.join(signalDir, 'a-holding'), first);
    const liveLock = fs.readFileSync(path.join(vueTscDir, '.volar.lock'), 'utf8');
    fs.writeFileSync(path.join(signalDir, 'b-go'), '1');
    const seen = await waitForEither(
      [
        path.join(signalDir, 'b-waiting'),
        path.join(signalDir, 'b-holding'),
      ],
      [second]
    );
    assert.equal(path.basename(seen), 'b-waiting');
    assert.equal(fs.readFileSync(path.join(vueTscDir, '.volar.lock'), 'utf8'), liveLock);
    assert.equal(fs.existsSync(path.join(vueTscDir, 'volar')), false);
    fs.writeFileSync(path.join(signalDir, 'a-release'), '1');
    fs.writeFileSync(path.join(signalDir, 'b-release'), '1');
    const firstResult = await firstExit;
    const secondResult = await secondExit;
    assert.equal(firstResult.code, 0, firstResult.err + firstResult.out);
    assert.equal(secondResult.code, 0, secondResult.err + secondResult.out);
    assert.equal((firstResult.err + secondResult.err).includes('ENOTEMPTY'), false);
  } finally {
    if (first.exitCode === null) first.kill('SIGKILL');
    if (second.exitCode === null) second.kill('SIGKILL');
  }
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(fs.readFileSync(path.join(dest, 'payload'), 'utf8'), 'a');
  assert.equal(fs.readFileSync(intrinsicPath(dest), 'utf8'), 'a\n');
  assert.equal(isComplete(dest), true);
  assert.equal(fs.existsSync(path.join(vueTscDir, '.volar.lock')), false);
  assert.equal(fs.existsSync(path.join(vueTscDir, '.volar.lock.recover')), false);
});
