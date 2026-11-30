# Wait for the flow-layer script before map rendering

Base: 868f5d7caefd8d9a260ca240280e4e92de4d7e7b.

At that base, Home called `$loadScript("/js/CanvasFlowmapLayer.js")` and did
not wait for it. The loading flag was cleared in a trailing `.then` after
`/api/cars`. A failed script download was not part of that chain, so it did
not skip the loading reset. vue-plugin-load-script 2.0.1, which that base
already used, left the failed script element in the document. The next
`$loadScript` call found that element, attached more listeners, and its
promise stayed pending because the error event had already fired. Rendering
did not wait on that promise.

c2c52c1 joined the script promise and `/api/cars` with `Promise.all`. The
requests stay concurrent, and the flow layer is created only after both
succeed. That is what made the stuck element block rendering. That commit
also fed the rejection to `ElMessage.error(err.message)`. A failed download
rejects with a DOM error event that has no message. element-plus
1.0.2-beta.65 throws on `ElMessage.error(undefined)`, which skipped the
trailing loading reset. The skipped reset was not present at 868f5d7. The
element itself was already kept at that base.

The loader rejection is now an Error that names the script. The failed script
element is removed with `$unloadScript`, the cache vue-plugin-load-script
2.0.1 consults on the next call. If that element is already gone, removal is
success, so a second mount that loses the race does not report a removal
failure. Loading is cleared in `finally`. Leaving Home marks that instance
inactive and cancels the leaflet.markercluster 1.5.0 chunk continuation
while that batch still has markers left. Each `addLayers` call tracks its own
progress, and a timer from that batch is kept only when the batch returns.
Home then calls
`map.remove()` and ignores a script result that arrives later so it does not
notify or call `addTo` on the detached map. Those timers are not cleared by
`clearLayers` or `onRemove`; the next batch would call `getMinZoom` on a null
map.

Node tests run the Home.vue script with fake Leaflet and API boundaries, and
one test drives the installed markercluster through 402 points and leaves the
page after the first 200. A failure test rejects the loader with a DOM error
event and calls the installed `ElMessage.error`. Another removes the script
through vue-plugin-load-script 2.0.1 and mounts again. They do not start a
browser or call a backend or tile server.

`npm run build` runs `scripts/vue-tsc.js`. That script reads vue-tsc
0.0.24's `volar.vsix` from the installed package and extracts it into a new
directory under `os.tmpdir()`, named `vue-tsc-volar-` plus random
characters. `mkdtemp` creates it mode 0700. It is not the `volar` path
stock vue-tsc writes, and nothing is written into `node_modules/vue-tsc`.
The script loads `typescript/lib/tsc.js` and resolves `./volar` requires
made by `proxy.js` from that directory, so the stock `vue-tsc.js` extractor
never runs. Removal is armed as soon as the directory exists, before
extraction. The directory is removed when the process exits. On `SIGINT` or
`SIGTERM` it is removed and the same signal is raised again, so the build
ends as cancelled.

Extraction waits for the Extract `close` event. `close` fires only after
every entry is written; `finish`, which stock vue-tsc listens for, fires
earlier. The directory is used only when its paths and uncompressed sizes
match the pinned archive (3188 files). A failed check deletes it. There is
no shared published tree, no rename, and no lock. The next build extracts
again. `unzipper` is resolved from the real path of vue-tsc's install, so a
nested layout and a symlink to that install still resolve. The lockfile is
unchanged. No deployment is performed.

Limits. The comparison is paths and sizes, not file hashes. Each build
extracts the archive again. `SIGKILL` or a crash can leave one
`vue-tsc-volar-*` directory in the system temp directory. The script does
not remove a stock `volar` left by an older build or by running the stock
bin.
