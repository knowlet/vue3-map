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

function discardFailedScript(vm) {
  if (typeof vm.$unloadScript === "function") {
    return Promise.resolve(vm.$unloadScript(FLOW_LAYER_SRC));
  }
  if (
    typeof document !== "undefined" &&
    typeof document.querySelector === "function"
  ) {
    const el = document.querySelector('script[src="' + FLOW_LAYER_SRC + '"]');
    if (el && el.parentNode) {
      el.parentNode.removeChild(el);
    }
  }
  return Promise.resolve();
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
    const markers = new MarkerClusterGroup({ chunkedLoading: true });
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