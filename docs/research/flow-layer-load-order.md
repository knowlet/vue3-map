# Wait for the flow-layer script before map rendering

Base: 868f5d7caefd8d9a260ca240280e4e92de4d7e7b.

Home joins CanvasFlowmapLayer.js and /api/cars with Promise.all. The requests
stay concurrent, and the flow layer is created only after both succeed.

A failed download rejects with a DOM error event that has no message.
element-plus 1.0.2-beta.65 throws on ElMessage.error(undefined), which used to
skip the loading reset. The loader rejection is converted to an Error that
names the script. The failed script element is removed with $unloadScript, the
same cache vue-plugin-load-script 2.0.1 consults on the next call, so a later
mount creates a new element instead of listening to one whose error event has
already fired. Loading is cleared in finally. Leaving Home marks that instance
inactive, calls map.remove(), and ignores a script result that arrives later
so it does not notify or call addTo on the detached map.

Node tests run the Home.vue script with fake Leaflet and API boundaries. A
failure test rejects the loader with a DOM error event and calls the installed
ElMessage.error. Another removes the script through vue-plugin-load-script
2.0.1 and mounts again. A third leaves the page while the script is still
loading. They do not start a browser or call a backend or tile server.

npm run build extracts vue-tsc 0.0.24's volar.vsix and waits for the Extract
close event before vue-tsc runs. That package listens for finish, which fires
before the rest of the archive is written; get-intrinsic is one of the files
still queued, and the process then exits on the missing module and keeps the
partial tree. close fires only after every entry is written. The lockfile is
unchanged. No deployment is performed.
