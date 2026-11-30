#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

// vue-tsc 0.0.24 unpacks volar.vsix on the Extract stream's finish event.
// finish means the zip parser has accepted the archive, not that fstream has
// written every entry. On this vsix that event runs while get-intrinsic is
// still queued, vue-tsc then loads the partial tree, and the process exits
// on the missing module. Extract emits close only after each entry's writer
// has closed. A partial tree is removed so a later run does not reuse it.
const vueTscDir = path.join(__dirname, "..", "node_modules", "vue-tsc");
const volarDir = path.join(vueTscDir, "volar");
const vsix = path.join(vueTscDir, "volar.vsix");
const marker = path.join(volarDir, ".extracted");
const intrinsic = path.join(
  volarDir,
  "extension",
  "node_modules",
  "get-intrinsic",
  "package.json"
);
// File count of volar.vsix shipped with vue-tsc 0.0.24, excluding directory entries.
const EXPECTED_FILES = 3188;

function countFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countFiles(full);
    else count += 1;
  }
  return count;
}

function extract() {
  const unzipper = require("unzipper");
  fs.rmSync(volarDir, { recursive: true, force: true });
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const extractor = unzipper.Extract({ path: volarDir });
    extractor.on("error", fail);
    extractor.on("close", () => {
      if (settled) return;
      const files = countFiles(volarDir);
      if (!fs.existsSync(intrinsic) || files !== EXPECTED_FILES) {
        fail(
          new Error(
            "vue-tsc volar extraction closed with " +
              files +
              " files; expected " +
              EXPECTED_FILES +
              " including get-intrinsic"
          )
        );
        return;
      }
      settled = true;
      fs.writeFileSync(marker, "extracted\n");
      resolve();
    });
    fs.createReadStream(vsix).on("error", fail).pipe(extractor);
  });
}

if (!fs.existsSync(marker) || !fs.existsSync(intrinsic)) {
  extract().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
