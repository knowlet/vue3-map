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

`npm run build` runs `scripts/vue-tsc.js`, which extracts vue-tsc 0.0.24's
`volar.vsix` into `node_modules/vue-tsc/.vue-tsc-volar`. That directory is
not the `volar` path stock vue-tsc writes. The script does not create,
replace, or delete a `volar` entry. It loads `typescript/lib/tsc.js` and
resolves `./volar` requires made by `proxy.js` from the private directory,
so the stock `vue-tsc.js` extractor never runs.

Extraction waits for the Extract `close` event. `close` fires only after
every entry is written; `finish`, which stock vue-tsc listens for, fires
earlier. The fresh tree is accepted only when its paths and uncompressed
sizes match the pinned archive (3188 files). `.extracted` is written in
the staging directory only after that check, and it is not part of the
check. The staging directory is mode 0700 from `mkdtemp` and is set to
0755 before publication. Publication is one same-volume rename onto
`.vue-tsc-volar` that fails if any filesystem entry already has that name.
A failed check deletes the staging directory and does not publish.

The same path and size check is used when `.vue-tsc-volar` is already
present and when the rename reports that the name is taken. An existing
tree is never modified, so a matching unmarked tree does not gain a marker
and a read-only tree is compared to the archive on every build. `EEXIST`
and `ENOTEMPTY`, and `EPERM` on Windows, mean the name may already be
there. A matching tree is kept and the staging copy is discarded. Any
other entry at the name, including an empty directory, a regular file, or
a dangling symlink, is reported and left in place. `EPERM` is rethrown
when no filesystem entry exists at the destination. `unzipper` is resolved
from the real path of vue-tsc's install, so a nested layout and a symlink
to that install still resolve. The lockfile is unchanged. No deployment is
performed.

Limits. The comparison is paths and sizes, not file hashes. A crash after
the staging directory is created and before the rename leaves that
`.vue-tsc-volar-*` directory behind; a later build does not remove it,
because another build may still be writing one. A non-matching entry
already at `.vue-tsc-volar` is reported and left. The script does not
remove a stock `volar` left by an older build or by running the stock bin,
and it does not wait for that bin. The rename is same-volume because the
staging directory is a sibling; a cross-device error is rethrown, and there
is no fallback to a rename that replaces the destination. The Linux
no-replace rename was run here. The macOS and Windows builds of that helper
were not. If the helper cannot be loaded, installation stops. A crash
during the rename on a filesystem that does not apply it atomically can
leave a partial `.vue-tsc-volar`, which a later build reports and does not
repair.
