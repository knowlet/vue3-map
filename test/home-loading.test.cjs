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
