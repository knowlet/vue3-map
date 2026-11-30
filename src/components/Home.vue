<template>
  <div id="map" v-loading="fullscreenLoading"></div>
</template>

<script>
import "leaflet/dist/leaflet.css";
import "leaflet.markercluster/dist/MarkerCluster.css";
import "leaflet.markercluster/dist/MarkerCluster.Default.css";
import icon from "leaflet/dist/images/marker-icon.png";
import iconShadow from "leaflet/dist/images/marker-shadow.png";
import L from "leaflet";

import { MarkerClusterGroup } from "leaflet.markercluster/src";
import MyNewPopup from "./MyPopup.vue";

import { createApp, defineComponent, ref, nextTick } from "vue";
import axios from "axios";
import ElementPlus from "element-plus";
import { ElCard, ElMessage } from "element-plus";

const FLOW_LAYER_SRC = "/js/CanvasFlowmapLayer.js";

function scriptFailureDetail(reason) {
  if (reason && typeof reason.message === "string" && reason.message) {
    return reason.message;
  }
  if (reason && typeof reason.type === "string" && reason.type) {
    return reason.type + " event";
  }
  return "";
}

function scriptLoadError(reason) {
  const detail = scriptFailureDetail(reason);
  const message = detail
    ? "Failed to load " + FLOW_LAYER_SRC + " (" + detail + ")"
    : "Failed to load " + FLOW_LAYER_SRC;
  return new Error(message);
}

function scriptElementPresent() {
  return (
    typeof document !== "undefined" &&
    typeof document.querySelector === "function" &&
    !!document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]')
  );
}

function unloadScriptElement(vm) {
  if (typeof vm.$unloadScript === "function") {
    return Promise.resolve().then(function () {
      return vm.$unloadScript(FLOW_LAYER_SRC);
    });
  }
  if (scriptElementPresent()) {
    const el = document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]');
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }
  return Promise.resolve();
}

function discardFailedScript(vm) {
  // vue-plugin-load-script 2.0.1 rejects with no reason when the element is
  // already gone. A remount can lose that race to the mount that removed it.
  return unloadScriptElement(vm).then(
    function () {},
    function (unloadReason) {
      if (!scriptElementPresent()) return;
      return Promise.reject(unloadReason);
    }
  );
}

function timerHost() {
  if (typeof globalThis !== "undefined" && globalThis) return globalThis;
  return null;
}

// leaflet.markercluster 1.5.0 schedules the rest of a chunkedLoading batch with
// setTimeout and never clears that timer. The callback then reads getMinZoom
// on a map that removal has set to null. chunkProgress(processed, total) runs
// before that timer, and a finished batch (processed === total) schedules no
// continuation. Each addLayers call keeps its own processed/total count, so a
// nested call cannot drop the outer continuation. Record a timer only after
// that batch returns, and only while it still has markers left. Forward its
// extra arguments, and clear it before map.remove().
function trackChunkTimeouts(group) {
  if (!group) return group;
  if (typeof group.addLayers !== "function") {
    group.cancelPendingChunks = function () {};
    return group;
  }
  const host = timerHost();
  const setTimer = host && host.setTimeout;
  const clearTimer = host && host.clearTimeout;
  if (typeof setTimer !== "function" || typeof clearTimer !== "function") {
    group.cancelPendingChunks = function () {};
    return group;
  }
  const pending = new Set();
  const progressUsers = new WeakMap();
  let cancelled = false;
  function userProgress(fn) {
    if (typeof fn !== "function") return fn;
    return progressUsers.has(fn) ? progressUsers.get(fn) : fn;
  }
  function retain(id, remains) {
    if (id == null || !remains) return;
    if (cancelled) {
      clearTimer(id);
      return;
    }
    pending.add(id);
  }
  function schedule(fn, args, delay, batch) {
    const id = setTimer(function () {
      const tracked = pending.delete(id);
      if (tracked && cancelled) return;
      if (!tracked) {
        fn.apply(undefined, args);
        return;
      }
      const previous = host.setTimeout;
      batch.remains = false;
      batch.latest = null;
      host.setTimeout = function (next) {
        const nextArgs = Array.prototype.slice.call(arguments, 2);
        batch.latest = schedule(next, nextArgs, arguments[1], batch);
        return batch.latest;
      };
      let succeeded = false;
      try {
        fn.apply(undefined, args);
        succeeded = true;
      } finally {
        host.setTimeout = previous;
        if (succeeded) retain(batch.latest, batch.remains);
      }
    }, delay);
    return id;
  }
  const originalAddLayers = group.addLayers;
  group.addLayers = function () {
    const previous = host.setTimeout;
    const batch = { remains: false, latest: null };
    let restoreProgress = null;
    const options = this.options;
    if (options && typeof options === "object") {
      const inherited = Object.getPrototypeOf(this);
      // The default options object is shared. Shadow it on this instance
      // before replacing chunkProgress, which addLayers reads once up front.
      if (inherited && inherited.options === options) {
        this.options = Object.create(options);
      }
      const target = this.options;
      const hadOwn = Object.prototype.hasOwnProperty.call(target, "chunkProgress");
      const currentProgress = target.chunkProgress;
      const user = userProgress(currentProgress);
      const wrapped = function (processed, total) {
        batch.remains = processed < total;
        if (typeof user === "function") return user.apply(this, arguments);
      };
      progressUsers.set(wrapped, user);
      target.chunkProgress = wrapped;
      restoreProgress = function () {
        if (hadOwn) target.chunkProgress = currentProgress;
        else delete target.chunkProgress;
      };
    }
    host.setTimeout = function (fn) {
      const args = Array.prototype.slice.call(arguments, 2);
      batch.latest = schedule(fn, args, arguments[1], batch);
      return batch.latest;
    };
    let succeeded = false;
    try {
      const result = originalAddLayers.apply(this, arguments);
      succeeded = true;
      return result;
    } finally {
      host.setTimeout = previous;
      if (restoreProgress) restoreProgress();
      if (succeeded) retain(batch.latest, batch.remains);
    }
  };
  group.cancelPendingChunks = function () {
    cancelled = true;
    for (const id of pending) clearTimer(id);
    pending.clear();
  };
  return group;
}

function loadFlowLayerScript(vm) {
  return Promise.resolve(vm.$loadScript(FLOW_LAYER_SRC)).then(
    (loaded) => loaded,
    (reason) =>
      Promise.resolve(discardFailedScript(vm)).then(
        () => {
          throw scriptLoadError(reason);
        },
        (unloadReason) => {
          const error = scriptLoadError(reason);
          const unloadDetail = scriptFailureDetail(unloadReason);
          error.message += unloadDetail
            ? "; failed to remove the script element (" + unloadDetail + ")"
            : "; failed to remove the script element";
          throw error;
        }
      )
  );
}

export default {
  data() {
    return {
      fullscreenLoading: false,
    };
  },
  mounted() {
    this.mapActive = true;
    L.Marker.prototype.options.icon = L.icon({
      iconUrl: icon,
      shadowUrl: iconShadow,
    });
    this.map = L.map("map", {
      minZoom: 4,
      maxZoom: 12,
    }).setView([35, 110], 6);
    L.tileLayer("http://{s}.tile.osm.org/{z}/{x}/{y}.png").addTo(this.map);
    const markers = trackChunkTimeouts(
      new MarkerClusterGroup({ chunkedLoading: true })
    );
    this.markers = markers;
    this.fullscreenLoading = true;
    Promise.all([loadFlowLayerScript(this), axios.get("/api/cars")])
      .then(([, response]) => {
        if (!this.mapActive) {
          return;
        }
        // handle success
        console.log(response);
        ElMessage.success("地图载入成功！");

        var geoJsonFeatureCollection = {
          // collection of GeoJSON point features
          // with origin and destination attribute properties
          type: "FeatureCollection",
          features: response.data,

          // see discussion above, demos, and CSV example data sources
        };

        var oneToManyFlowmapLayer = L.canvasFlowmapLayer(
          geoJsonFeatureCollection,
          {
            // required property for this custom layer,
            // which relies on the property names of your own data
            originAndDestinationFieldIds: {
              // all kinds of important stuff here...see docs below
              // however, this isn't required if your own data
              // is in the same format as the layer source code
              originUniqueIdField: "origin_id",
              originGeometry: {
                x: "origin_lon",
                y: "origin_lat",
              },
              destinationUniqueIdField: "destination_id",
              destinationGeometry: {
                x: "destination_lon",
                y: "destination_lat",
              },
            },
            pathDisplayMode: "selection",
            animationStarted: true,
            animationEasingFamily: "Cubic",
            animationEasingType: "In",
            animationDuration: 2000,
          }
        ).addTo(this.map);

        // since this demo is using the optional "pathDisplayMode" as "selection",
        // it is up to the developer to wire up a click or mouseover listener
        // and then call the "selectFeaturesForPathDisplay()" method to inform the layer
        // which Bezier paths need to be drawn
        oneToManyFlowmapLayer.on("click", (e) => {
          if (e.layer.feature.properties && e.layer.feature.properties.name) {
            const div = document.createElement("div");
            createApp(MyNewPopup, e.layer.feature.properties)
              .use(ElementPlus)
              .mount(div);
            L.popup().setLatLng(e.latlng).setContent(div).openOn(this.map);
          }
          if (e.sharedOriginFeatures.length) {
            oneToManyFlowmapLayer.selectFeaturesForPathDisplay(
              e.sharedOriginFeatures,
              "SELECTION_NEW"
            );
          }
          if (e.sharedDestinationFeatures.length) {
            oneToManyFlowmapLayer.selectFeaturesForPathDisplay(
              e.sharedDestinationFeatures,
              "SELECTION_NEW"
            );
          }
          oneToManyFlowmapLayer.selectFeaturesForPathDisplayById(
            "origin_id",
            0,
            false,
            "SELECTION_ADD"
          );
        });

        markers.addLayer(oneToManyFlowmapLayer);

        this.map.addLayer(markers);
      })
      .catch((err) => {
        // handle error
        console.log(err);
        if (!this.mapActive) {
          return;
        }
        ElMessage.error(err?.response?.data.error ?? err.message);
      })
      .finally(() => {
        this.fullscreenLoading = false;
      });
  },
  beforeUnmount() {
    this.mapActive = false;
    if (this.markers && typeof this.markers.cancelPendingChunks === "function") {
      this.markers.cancelPendingChunks();
    }
    if (this.map) {
      this.map.remove();
    }
  },
};
</script>

<style>
#map {
  height: 90vh;
}

.wrapper {
  min-width: 240px;
}
</style>