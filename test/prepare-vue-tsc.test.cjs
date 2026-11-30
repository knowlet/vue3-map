const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  installVolar,
  intrinsicPath,
  isComplete,
  removeTree,
  resolveUnzipper,
} = require('../scripts/prepare-vue-tsc.js');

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

test('two installs publish one complete tree', async () => {
  const vueTscDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vue-tsc-race-'));
  let label = 0;
  function extract(dir) {
    writeComplete(dir, 'tree-' + (++label));
  }
  await Promise.all([
    installVolar({ vueTscDir, expectedFiles: 2, extract }),
    installVolar({ vueTscDir, expectedFiles: 2, extract }),
  ]);
  const dest = path.join(vueTscDir, 'volar');
  assert.equal(isComplete(dest), true);
  const payload = fs.readFileSync(path.join(dest, 'payload'), 'utf8');
  assert.equal(fs.readFileSync(intrinsicPath(dest), 'utf8'), payload + '\n');
  assert.equal(fs.existsSync(path.join(dest, '.extracted')), true);
  assert.deepEqual(
    fs.readdirSync(vueTscDir).filter((name) => name.startsWith('.volar-')),
    []
  );
});
