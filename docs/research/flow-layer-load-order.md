# Wait for the flow-layer script before map rendering

Base: 868f5d7caefd8d9a260ca240280e4e92de4d7e7b.

At that base, Home called `$loadScript("/js/CanvasFlowmapLayer.js")` and did
not wait for it. The loading flag was cleared in a trailing `.then` after
`/api/cars`. A failed script download was not part of that chain, so it did
not skip the loading reset and did not leave a script element that the next
mount would wait on.

c2c52c1 joined the script promise and `/api/cars` with `Promise.all`. The
requests stay concurrent, and the flow layer is created only after both
succeed. That commit also fed the rejection to `ElMessage.error(err.message)`.
A failed download rejects with a DOM error event that has no message.
element-plus 1.0.2-beta.65 throws on `ElMessage.error(undefined)`, which
skipped the trailing loading reset. The failed script element stayed in the
document, and the next mount attached listeners after its error event, so
`Promise.all` never settled. Neither of those followed from 868f5d7.

The loader rejection is now an Error that names the script. The failed script
element is removed with `$unloadScript`, the cache vue-plugin-load-script
2.0.1 consults on the next call. If that element is already gone, removal is
success, so a second mount that loses the race does not report a removal
failure. Loading is cleared in `finally`. Leaving Home marks that instance
inactive, cancels leaflet.markercluster 1.5.0 chunk timers, calls
`map.remove()`, and ignores a script result that arrives later so it does not
notify or call `addTo` on the detached map. Those timers are not cleared by
`clearLayers` or `onRemove`; the next batch would call `getMinZoom` on a null
map.

Node tests run the Home.vue script with fake Leaflet and API boundaries, and
one test drives the installed markercluster through 402 points and leaves the
page after the first 200. A failure test rejects the loader with a DOM error
event and calls the installed `ElMessage.error`. Another removes the script
through vue-plugin-load-script 2.0.1 and mounts again. They do not start a
browser or call a backend or tile server.

`npm run build` extracts vue-tsc 0.0.24's `volar.vsix` into a unique directory
beside `volar`, waits for the Extract `close` event, and checks that all 3188
archive files and `get-intrinsic` are present. It then renames that directory
into place under an exclusive lock. `close` fires only after every entry is
written; `finish`, which that package listens for, fires earlier. A failed
check deletes the temporary directory and does not publish it. `unzipper` is
loaded from vue-tsc's own install, so a nested layout still resolves. The
lockfile is unchanged. No deployment is performed.
