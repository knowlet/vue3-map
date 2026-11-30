#!/usr/bin/env node
"use strict";

const Module = require("module");
const fs = require("fs");
const path = require("path");
const {
  EXPECTED_FILES,
  installVolar,
  removeOnExit,
  resolveUnzipper,
} = require("./prepare-vue-tsc.js");

const vueTscDir = path.join(__dirname, "..", "node_modules", "vue-tsc");

async function main() {
  const privateRoot = await installVolar({
    vueTscDir,
    vsix: path.join(vueTscDir, "volar.vsix"),
    unzipper: resolveUnzipper(vueTscDir),
    expectedFiles: EXPECTED_FILES,
  });
  // tsc calls process.exit, which skips the finally below. The exit hook
  // removes the tree in that case. The finally covers a throw.
  const release = removeOnExit(privateRoot);
  try {
    const proxyFile = path.join(vueTscDir, "proxy.js");
    const proxyReal = fs.realpathSync(proxyFile);
    const original = Module._resolveFilename;
    Module._resolveFilename = function (request, parent, isMain, options) {
      const parentFile = parent && parent.filename;
      if (
        parentFile &&
        (parentFile === proxyFile || parentFile === proxyReal) &&
        (request === "./volar" || request.startsWith("./volar/"))
      ) {
        request = privateRoot + request.slice("./volar".length);
      }
      return original.call(this, request, parent, isMain, options);
    };
    // Stock vue-tsc.js extracts into volar when that name is absent. Load
    // the compiler directly so that extractor never runs.
    require(path.join(vueTscDir, "typescript", "lib", "tsc.js"));
  } finally {
    release();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
