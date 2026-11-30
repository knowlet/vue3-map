const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { ElMessage: RealElMessage } = require('element-plus');

const FLOW_LAYER_SRC = '/js/CanvasFlowmapLayer.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  // Keep the deliberately rejected dependency observable without an unhandled
  // rejection on the old implementation that ignores the loader promise.
  promise.catch(() => {});
  return { promise, resolve, reject };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

function createDocument() {
  function Node() {
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = Object.create(null);
    this.listeners = Object.create(null);
  }
  Node.prototype.setAttribute = function (name, value) {
    this.attributes[name] = String(value);
  };
  Node.prototype.hasAttribute = function (name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name);
  };
  Node.prototype.addEventListener = function (type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  };
  Node.prototype.dispatchEvent = function (event) {
    const list = this.listeners[event.type] ? this.listeners[event.type].slice() : [];
    for (const fn of list) fn.call(this, event);
    return true;
  };
  Node.prototype.appendChild = function (child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  };
  Node.prototype.removeChild = function (child) {
    const index = this.childNodes.indexOf(child);
    if (index === -1) throw new Error('Node is not a child');
    this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  };

  function Element(tag) {
    Node.call(this);
    this.tagName = String(tag).toUpperCase();
  }
  Element.prototype = Object.create(Node.prototype);
  Object.defineProperty(Element.prototype, 'src', {
    get() { return this.attributes.src || ''; },
    set(value) { this.setAttribute('src', value); },
  });

  const document = new Node();
  document.createElement = function (tag) { return new Element(tag); };
  document.head = document.createElement('head');
  document.appendChild(document.head);
  document.querySelector = function (selector) {
    const match = /^script\[src="([^"]*)"\]$/.exec(selector);
    if (!match) throw new Error('unsupported selector ' + selector);
    const stack = [document];
    while (stack.length) {
      const node = stack.pop();
      if (node.tagName === 'SCRIPT' && node.attributes && node.attributes.src === match[1]) {
        return node;
      }
      if (node.childNodes) stack.push(...node.childNodes);
    }
    return null;
  };
  return document;
}

function loadRealScriptPlugin(document) {
  const source = fs.readFileSync('node_modules/vue-plugin-load-script/index.js', 'utf8')
    .replace('export default LoadScript;', 'module.exports = LoadScript;');
  const pluginModule = { exports: {} };
  vm.runInNewContext(source, {
    module: pluginModule,
    exports: pluginModule.exports,
    document,
    console,
  });
  const app = { config: { globalProperties: {} } };
  pluginModule.exports.install(app);
  return app.config.globalProperties;
}

function setup(options = {}) {
  const script = fs.readFileSync('src/components/Home.vue', 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default', 'module.exports =');
  const dependency = deferred();
  const request = deferred();
  const errors = [];
  const successes = [];
  const flows = [];
  const layers = [];
  let ready = false;
  const map = {
    setView() { return this; },
    layers: [],
    addLayer(layer) { this.layers.push(layer); },
    remove() { this.removed = true; },
  };
  const context = {
    module: { exports: {} }, console: { log() {} }, icon: '', iconShadow: '',
    L: {
      Marker: { prototype: { options: {} } }, icon() {}, map: () => map,
      tileLayer: () => ({ addTo() {} }),
      canvasFlowmapLayer(...args) {
        const layer = {
          addedTo: null,
          addTo(target) {
            this.addedTo = target;
            return this;
          },
          on() {},
        };
        flows.push(args);
        layers.push(layer);
        assert.equal(ready, true, 'flow plugin used before it finished loading');
        return layer;
      },
    },
    MarkerClusterGroup: class { addLayer() {} },
    axios: { get: () => request.promise },
    ElMessage: {
      success(value) {
        const result = RealElMessage.success(value);
        successes.push(value);
        return result;
      },
      error(value) {
        const result = RealElMessage.error(value);
        errors.push(value);
        return result;
      },
    },
  };
  vm.runInNewContext(script, context);
  const instance = {
    fullscreenLoading: false,
    $loadScript: options.loadScript || (() => dependency.promise),
    $unloadScript: options.unloadScript,
  };
  const component = context.module.exports;
  component.mounted.call(instance);
  return {
    instance,
    component,
    request,
    dependency,
    errors,
    successes,
    flows,
    layers,
    map,
    ready: () => { ready = true; },
  };
}

test('fast API response waits for the flow layer dependency', async () => {
  const s = setup();
  s.request.resolve({ data: [] });
  await flush();
  assert.equal(s.flows.length, 0);
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.successes, []);
  assert.equal(s.instance.fullscreenLoading, true);
  s.ready(); s.dependency.resolve();
  await flush();
  assert.equal(s.flows.length, 1);
  assert.equal(s.layers.length, 1);
  assert.equal(s.layers[0].addedTo, s.map);
  assert.deepEqual(s.successes, ['地图载入成功！']);
  assert.equal(s.instance.fullscreenLoading, false);
});

test('dependency failure is surfaced and clears loading without rendering', async () => {
  const s = setup();
  s.dependency.reject(new Event('error'));
  await flush();
  assert.deepEqual(s.errors, ['Failed to load /js/CanvasFlowmapLayer.js (error event)']);
  assert.equal(s.instance.fullscreenLoading, false);
  assert.equal(s.flows.length, 0);
  assert.deepEqual(s.successes, []);
  s.request.resolve({ data: [] });
  await flush();
  assert.equal(s.flows.length, 0);
  assert.deepEqual(s.successes, []);
});

test('slow API still renders once after dependency readiness', async () => {
  const s = setup();
  s.ready(); s.dependency.resolve();
  await flush();
  assert.equal(s.flows.length, 0);
  s.request.resolve({ data: [] });
  await flush();
  assert.equal(s.flows.length, 1);
  assert.equal(s.layers[0].addedTo, s.map);
  assert.deepEqual(s.successes, ['地图载入成功！']);
  assert.deepEqual(s.errors, []);
  assert.equal(s.instance.fullscreenLoading, false);
});

test('API failure is surfaced without waiting for the dependency', async () => {
  const s = setup();
  s.request.reject(new Error('API unavailable'));
  await flush();
  assert.deepEqual(s.errors, ['API unavailable']);
  assert.equal(s.instance.fullscreenLoading, false);
  s.ready(); s.dependency.resolve();
  await flush();
  assert.equal(s.flows.length, 0);
  assert.deepEqual(s.successes, []);
});

test('a failed script element is removed so the next mount can load it', { timeout: 5000 }, async () => {
  const document = createDocument();
  const plugin = loadRealScriptPlugin(document);
  const first = setup({
    loadScript: plugin.$loadScript,
    unloadScript: plugin.$unloadScript,
  });
  const failed = document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]');
  assert.ok(failed);
  failed.dispatchEvent(new Event('error'));
  await flush();
  assert.equal(document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]'), null);
  assert.equal(first.instance.fullscreenLoading, false);
  assert.equal(first.flows.length, 0);
  assert.deepEqual(first.errors, ['Failed to load /js/CanvasFlowmapLayer.js (error event)']);
  assert.deepEqual(first.successes, []);

  const second = setup({
    loadScript: plugin.$loadScript,
    unloadScript: plugin.$unloadScript,
  });
  const retry = document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]');
  assert.ok(retry);
  assert.notEqual(retry, failed);
  second.ready();
  second.request.resolve({ data: [] });
  retry.dispatchEvent(new Event('load'));
  await flush();
  assert.equal(second.flows.length, 1);
  assert.equal(second.layers[0].addedTo, second.map);
  assert.deepEqual(second.successes, ['地图载入成功！']);
  assert.deepEqual(second.errors, []);
  assert.equal(second.instance.fullscreenLoading, false);
  assert.equal(first.flows.length, 0);
});

test('leaving the page while the script loads does not notify or attach the layer', async () => {
  const s = setup();
  s.request.resolve({ data: [] });
  await flush();
  assert.equal(s.flows.length, 0);
  assert.deepEqual(s.successes, []);
  assert.equal(s.instance.fullscreenLoading, true);
  s.component.beforeUnmount.call(s.instance);
  assert.equal(s.instance.mapActive, false);
  assert.equal(s.map.removed, true);
  s.ready();
  s.dependency.resolve();
  await flush();
  assert.equal(s.flows.length, 0);
  assert.equal(s.layers.length, 0);
  assert.deepEqual(s.successes, []);
  assert.deepEqual(s.errors, []);
});

test('a script error after leaving the page does not notify', async () => {
  const s = setup();
  s.component.beforeUnmount.call(s.instance);
  assert.equal(s.map.removed, true);
  s.dependency.reject(new Event('error'));
  await flush();
  assert.deepEqual(s.errors, []);
  assert.deepEqual(s.successes, []);
  assert.equal(s.flows.length, 0);
  assert.equal(s.instance.fullscreenLoading, false);
});

test('a script element another mount already removed is a successful unload', async () => {
  const document = createDocument();
  const plugin = loadRealScriptPlugin(document);
  const first = setup({
    loadScript: plugin.$loadScript,
    unloadScript: plugin.$unloadScript,
  });
  const second = setup({
    loadScript: plugin.$loadScript,
    unloadScript: plugin.$unloadScript,
  });
  const el = document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]');
  assert.ok(el);
  el.dispatchEvent(new Event('error'));
  await flush();
  const message = 'Failed to load /js/CanvasFlowmapLayer.js (error event)';
  assert.deepEqual(first.errors, [message]);
  assert.deepEqual(second.errors, [message]);
  assert.equal(document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]'), null);
  assert.equal(first.instance.fullscreenLoading, false);
  assert.equal(second.instance.fullscreenLoading, false);
  assert.equal(first.flows.length, 0);
  assert.equal(second.flows.length, 0);
});

function element(tag) {
  const node = {
    tagName: String(tag).toUpperCase(),
    style: {},
    className: '',
    childNodes: [],
    appendChild(child) {
      this.childNodes.push(child);
      child.parentNode = this;
      return child;
    },
    insertBefore(child) {
      this.childNodes.push(child);
      child.parentNode = this;
      return child;
    },
    removeChild(child) {
      return child;
    },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener() {},
    removeEventListener() {},
    getContext() { return {}; },
  };
  return node;
}

function loadInSandbox(sandbox, file) {
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), sandbox, { filename: file });
}

test('unmount cancels the chunk timer and keeps arguments on other timers', async () => {
  const script = fs.readFileSync('src/components/Home.vue', 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default', 'module.exports =');
  const events = [];
  const context = {
    module: { exports: {} },
    console: { log() {}, error() {}, warn() {} },
    icon: '',
    iconShadow: '',
    events,
    setTimeout,
    clearTimeout,
    L: {
      Marker: { prototype: { options: {} } },
      icon() {},
      map() {
        return { setView() { return this; }, addLayer() {}, remove() { this.removed = true; } };
      },
      tileLayer: () => ({ addTo() {} }),
      canvasFlowmapLayer() { return { addTo() { return this; }, on() {} }; },
    },
    axios: { get: () => new Promise(() => {}) },
    ElMessage: { success() {}, error() {} },
  };
  vm.runInNewContext(
    'MarkerClusterGroup = class {' +
      'constructor() { this.options = {}; }' +
      'addLayers() {' +
        'setTimeout((value) => { events.push(["other", value]); }, 0, "kept");' +
        'this.options.chunkProgress(200, 402);' +
        'setTimeout((value) => { events.push(["chunk", value]); }, 0, "layer");' +
      '}' +
    '};',
    context
  );
  vm.runInNewContext(script, context, { filename: 'src/components/Home.vue' });
  const component = context.module.exports;
  const instance = { fullscreenLoading: false, $loadScript: () => new Promise(() => {}) };
  component.mounted.call(instance);
  instance.markers.addLayers([]);
  component.beforeUnmount.call(instance);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flush();
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'other');
  assert.equal(events[0][1], 'kept');
  assert.equal(instance.mapActive, false);
});

test('unmount leaves a timer scheduled by a finished marker batch', async () => {
  const script = fs.readFileSync('src/components/Home.vue', 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default', 'module.exports =');
  const events = [];
  const context = {
    module: { exports: {} },
    console: { log() {}, error() {}, warn() {} },
    icon: '',
    iconShadow: '',
    events,
    setTimeout,
    clearTimeout,
    L: {
      Marker: { prototype: { options: {} } },
      icon() {},
      map() {
        return { setView() { return this; }, addLayer() {}, remove() { this.removed = true; } };
      },
      tileLayer: () => ({ addTo() {} }),
      canvasFlowmapLayer() { return { addTo() { return this; }, on() {} }; },
    },
    axios: { get: () => new Promise(() => {}) },
    ElMessage: { success() {}, error() {} },
  };
  vm.runInNewContext(
    'MarkerClusterGroup = class {' +
      'constructor() { this.options = {}; }' +
      'addLayers() {' +
        'setTimeout((value) => { events.push(["listener", value]); }, 0, "done");' +
        'this.options.chunkProgress(402, 402);' +
      '}' +
    '};',
    context
  );
  vm.runInNewContext(script, context, { filename: 'src/components/Home.vue' });
  const component = context.module.exports;
  const instance = { fullscreenLoading: false, $loadScript: () => new Promise(() => {}) };
  component.mounted.call(instance);
  instance.markers.addLayers([]);
  component.beforeUnmount.call(instance);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flush();
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'listener');
  assert.equal(events[0][1], 'done');
});

test('a nested addLayers during chunk progress keeps the outer continuation', async () => {
  const script = fs.readFileSync('src/components/Home.vue', 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default', 'module.exports =');
  const events = [];
  const context = {
    module: { exports: {} },
    console: { log() {}, error() {}, warn() {} },
    icon: '',
    iconShadow: '',
    events,
    setTimeout,
    clearTimeout,
    L: {
      Marker: { prototype: { options: {} } },
      icon() {},
      map() {
        return { setView() { return this; }, addLayer() {}, remove() { this.removed = true; } };
      },
      tileLayer: () => ({ addTo() {} }),
      canvasFlowmapLayer() { return { addTo() { return this; }, on() {} }; },
    },
    axios: { get: () => new Promise(() => {}) },
    ElMessage: { success() {}, error() {} },
  };
  vm.runInNewContext(
    'MarkerClusterGroup = class {' +
      'constructor() { this.options = {}; }' +
      'addLayers(layers) {' +
        'const progress = this.options.chunkProgress;' +
        'const count = layers && layers.length ? layers.length : 0;' +
        'if (count === 0) {' +
          'if (progress) progress(0, 0);' +
          'return;' +
        '}' +
        'if (progress) progress(200, 402);' +
        'setTimeout((value) => { events.push(["chunk", value]); }, 0, "layer");' +
      '}' +
    '};',
    context
  );
  vm.runInNewContext(script, context, { filename: 'src/components/Home.vue' });
  const component = context.module.exports;
  const instance = { fullscreenLoading: false, $loadScript: () => new Promise(() => {}) };
  component.mounted.call(instance);
  let nested = false;
  instance.markers.options.chunkProgress = function () {
    if (nested) return;
    nested = true;
    instance.markers.addLayers([]);
  };
  instance.markers.addLayers([1]);
  component.beforeUnmount.call(instance);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flush();
  assert.equal(nested, true);
  assert.equal(events.length, 0);
  assert.equal(instance.mapActive, false);
});

test('a progress callback that throws does not cancel its own timer', async () => {
  const script = fs.readFileSync('src/components/Home.vue', 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default', 'module.exports =');
  const events = [];
  const context = {
    module: { exports: {} },
    console: { log() {}, error() {}, warn() {} },
    icon: '',
    iconShadow: '',
    events,
    setTimeout,
    clearTimeout,
    L: {
      Marker: { prototype: { options: {} } },
      icon() {},
      map() {
        return { setView() { return this; }, addLayer() {}, remove() { this.removed = true; } };
      },
      tileLayer: () => ({ addTo() {} }),
      canvasFlowmapLayer() { return { addTo() { return this; }, on() {} }; },
    },
    axios: { get: () => new Promise(() => {}) },
    ElMessage: { success() {}, error() {} },
  };
  vm.runInNewContext(
    'MarkerClusterGroup = class {' +
      'constructor() { this.options = {}; MarkerClusterGroup.current = this; }' +
      'addLayers(layers) {' +
        'const progress = this.options.chunkProgress;' +
        'const count = layers && layers.length ? layers.length : 0;' +
        'if (count === 0) {' +
          'if (progress) progress(0, 0);' +
          'return;' +
        '}' +
        'if (progress) progress(200, 402);' +
        'setTimeout((value) => { events.push(["chunk", value]); }, 0, "layer");' +
      '}' +
    '};' +
    'progressHook = function () {' +
      'if (MarkerClusterGroup.entered) return;' +
      'MarkerClusterGroup.entered = true;' +
      'setTimeout((value) => { events.push(["other", value]); }, 0, "kept");' +
      'MarkerClusterGroup.current.addLayers([]);' +
      'throw new Error("progress failed");' +
    '};',
    context
  );
  vm.runInNewContext(script, context, { filename: 'src/components/Home.vue' });
  const component = context.module.exports;
  const instance = { fullscreenLoading: false, $loadScript: () => new Promise(() => {}) };
  component.mounted.call(instance);
  instance.markers.options.chunkProgress = context.progressHook;
  assert.throws(() => instance.markers.addLayers([1]), /progress failed/);
  component.beforeUnmount.call(instance);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flush();
  assert.equal(events.length, 1);
  assert.equal(events[0][0], 'other');
  assert.equal(events[0][1], 'kept');
});

test('leaving the page during marker clustering does not throw on the next chunk', { timeout: 5000 }, async () => {
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    devicePixelRatio: 1,
    navigator: { userAgent: 'node', platform: 'linux' },
    document: {
      documentElement: { style: {} },
      body: element('body'),
      createElement: element,
      createElementNS(_ns, tag) { return element(tag); },
    },
  };
  sandbox.window = sandbox;
  sandbox.module = { exports: {} };
  sandbox.exports = sandbox.module.exports;
  loadInSandbox(sandbox, 'node_modules/leaflet/dist/leaflet-src.js');
  const L = sandbox.module.exports;
  sandbox.L = L;
  L.Browser.touch = true;
  sandbox.module = { exports: {} };
  sandbox.exports = sandbox.module.exports;
  loadInSandbox(sandbox, 'node_modules/leaflet.markercluster/dist/leaflet.markercluster-src.js');

  const progress = [];
  const state = {};
  const Group = L.MarkerClusterGroup.extend({
    initialize(options) {
      L.MarkerClusterGroup.prototype.initialize.call(this, L.extend({}, options, {
        chunkInterval: 0,
        chunkDelay: 0,
        chunkProgress(processed) {
          progress.push(processed);
          // addLayers schedules the next batch after this returns. Leave on
          // the following microtask, while that timer is still pending.
          if (processed === 200 && !state.left) {
            queueMicrotask(() => {
              state.left = true;
              state.component.beforeUnmount.call(state.instance);
            });
          }
        },
      }));
    },
  });
  const bounds = L.latLngBounds([[0, 0], [60, 140]]);
  const layers = [];
  const map = {
    options: { crs: L.CRS.EPSG3857, zoomAnimation: false },
    _zoom: 6,
    _mapPane: { className: '' },
    layers: [],
    removed: false,
    setView() { return this; },
    getMinZoom() { return 4; },
    getMaxZoom() { return 12; },
    getBounds() { return bounds; },
    project(latlng, zoom) { return L.CRS.EPSG3857.latLngToPoint(latlng, zoom); },
    on() {},
    off() {},
    addLayer(layer) {
      this.layers.push(layer);
      if (layer && layer.onAdd && !layer._map) layer.onAdd(this);
      return this;
    },
    removeLayer(layer) {
      const index = this.layers.indexOf(layer);
      if (index >= 0) this.layers.splice(index, 1);
      if (layer && layer.onRemove && layer._map) layer.onRemove(this);
      return this;
    },
    remove() {
      this.removed = true;
      const attached = this.layers.splice(0);
      for (const layer of attached) {
        if (layer && layer.onRemove) layer.onRemove(this);
      }
    },
  };
  const points = [];
  for (let i = 0; i < 402; i++) {
    points.push(L.marker([20 + (i % 50) * 0.2, 100 + (i % 40) * 0.2]));
  }
  const flow = L.layerGroup(points);
  flow.addTo = function () { return this; };
  L.canvasFlowmapLayer = function () { return flow; };
  L.map = function () { return map; };
  L.tileLayer = function () { return { addTo() {} }; };

  const script = fs.readFileSync('src/components/Home.vue', 'utf8')
    .match(/<script>([\s\S]*?)<\/script>/)[1]
    .replace(/^import .*;\s*$/gm, '')
    .replace('export default', 'module.exports =');
  sandbox.module = { exports: {} };
  sandbox.exports = sandbox.module.exports;
  sandbox.console = { log() {}, error() {}, warn() {} };
  sandbox.icon = '';
  sandbox.iconShadow = '';
  sandbox.MarkerClusterGroup = Group;
  sandbox.axios = { get: () => Promise.resolve({ data: [] }) };
  sandbox.ElMessage = {
    success(value) { return RealElMessage.success(value); },
    error(value) { return RealElMessage.error(value); },
  };
  vm.runInNewContext(script, sandbox, { filename: 'src/components/Home.vue' });
  const component = sandbox.module.exports;
  const instance = { fullscreenLoading: false, $loadScript: () => Promise.resolve() };
  state.component = component;
  state.instance = instance;
  // The installed library yields only when elapsed time exceeds chunkInterval.
  // A fixed clock makes the offset-200 check the first one that does.
  let dateReads = 0;
  function Clock() {}
  Clock.prototype.getTime = function () {
    dateReads += 1;
    return dateReads <= 3 ? 0 : 1;
  };
  sandbox.Date = Clock;
  component.mounted.call(instance);
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flush();
  assert.deepEqual(progress, [200]);
  assert.equal(map.removed, true);
  assert.equal(instance.mapActive, false);
  assert.equal(instance.markers._map, null);
  assert.equal(instance.fullscreenLoading, false);
});
