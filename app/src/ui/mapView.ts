import maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import type { GpsFix, MemberPublicState, SpeedCamera, Waypoint } from "../types.js";

export interface MapConfig {
  tileUrl: string;
  attribution: string;
}

export function resolveMapConfig(): MapConfig {
  const rawUrl =
    (import.meta.env.VITE_MAP_TILE_URL as string | undefined) ||
    "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  const apiKey = (import.meta.env.VITE_MAP_API_KEY as string | undefined) || "";
  const tileUrl = rawUrl.includes("{key}") ? rawUrl.replace("{key}", apiKey) : rawUrl;
  const attribution =
    (import.meta.env.VITE_MAP_ATTRIBUTION as string | undefined) ||
    "© OpenStreetMap contributors (ODbL)";
  return { tileUrl, attribution };
}

export class ConvoyMapView {
  private map: maplibregl.Map | null = null;
  private selfMarker: maplibregl.Marker | null = null;
  private memberMarkers = new Map<string, maplibregl.Marker>();
  private waypointMarkers = new Map<string, maplibregl.Marker>();
  private camerasPending: SpeedCamera[] = [];
  private tileErrorCount = 0;
  private tileFailureNotified = false;
  private simulatedOffline = false;
  private autoFollow = true;
  private lastSelfFix: GpsFix | null = null;
  private onFollowChange?: (following: boolean) => void;

  constructor(
    private readonly container: HTMLElement,
    private readonly config: MapConfig,
    private readonly onTileStatusChange: (offline: boolean, message?: string) => void,
    onFollowChange?: (following: boolean) => void
  ) {
    this.onFollowChange = onFollowChange;
    this.initMap(config.tileUrl);
  }

  private buildStyle(tileUrl: string): maplibregl.StyleSpecification {
    return {
      version: 8,
      sources: {
        "online-raster": {
          type: "raster",
          tiles: [tileUrl],
          tileSize: 256,
          attribution: this.config.attribution,
        },
      },
      layers: [
        {
          id: "online-raster-layer",
          type: "raster",
          source: "online-raster",
          minzoom: 0,
          maxzoom: 19,
        },
      ],
    };
  }

  private initMap(tileUrl: string): void {
    this.tileErrorCount = 0;
    this.tileFailureNotified = false;

    const map = new maplibregl.Map({
      container: this.container,
      style: this.buildStyle(tileUrl),
      center: [120.97, 23.97], // Taiwan center
      zoom: 7.4,
      attributionControl: false,
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: true }), "bottom-right");
    map.addControl(
      new maplibregl.AttributionControl({
        compact: false,
        customAttribution: `${this.config.attribution} | 官方測速資料 OGDL-Taiwan-1.0`,
      }),
      "bottom-left"
    );

    map.on("dragstart", () => {
      if (this.autoFollow) {
        this.autoFollow = false;
        this.onFollowChange?.(false);
      }
    });

    map.on("load", () => {
      this.ensureCameraLayer();
      if (this.camerasPending.length > 0) {
        this.setCameras(this.camerasPending);
      }
    });

    map.on("error", () => {
      this.tileErrorCount += 1;
      if (this.tileErrorCount >= 2 && !this.tileFailureNotified) {
        this.tileFailureNotified = true;
        this.onTileStatusChange(
          true,
          "地圖圖磚載入失敗或離線（畫面可能空白）— 核心 GPS 測速與語音提醒仍使用本機資料照常運作"
        );
      }
    });

    map.on("sourcedata", (e) => {
      if (e.sourceId === "online-raster" && e.isSourceLoaded && !this.simulatedOffline && this.tileFailureNotified) {
        this.tileFailureNotified = false;
        this.tileErrorCount = 0;
        this.onTileStatusChange(false);
      }
    });

    this.map = map;
  }

  /** Toggle simulated tile server outage to verify graceful degradation without crashing alerts. */
  setSimulatedTileOutage(offline: boolean): void {
    this.simulatedOffline = offline;
    if (!this.map) return;
    const center = this.map.getCenter();
    const zoom = this.map.getZoom();
    const url = offline ? "http://127.0.0.1:1/offline-tile-test/{z}/{x}/{y}.png" : this.config.tileUrl;
    this.tileErrorCount = 0;
    this.tileFailureNotified = false;
    this.map.setStyle(this.buildStyle(url));
    this.map.once("style.load", () => {
      this.map?.jumpTo({ center, zoom });
      this.ensureCameraLayer();
      if (this.camerasPending.length > 0) {
        this.setCameras(this.camerasPending);
      }
    });
    if (offline) {
      this.tileFailureNotified = true;
      this.onTileStatusChange(
        true,
        "已模擬圖磚斷線（地圖空白）— 本機測速資料與前方走廊提醒仍正常運作"
      );
    } else {
      this.onTileStatusChange(false);
    }
  }

  private ensureCameraLayer(): void {
    if (!this.map) return;
    if (!this.map.getSource("tw-cameras")) {
      this.map.addSource("tw-cameras", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
    }
    if (!this.map.getLayer("tw-cameras-circle")) {
      this.map.addLayer({
        id: "tw-cameras-circle",
        type: "circle",
        source: "tw-cameras",
        paint: {
          "circle-radius": ["interpolate", ["linear"], ["zoom"], 7, 3, 12, 6, 15, 9],
          "circle-color": [
            "match",
            ["get", "type"],
            "section",
            "#a855f7",
            "tech",
            "#38bdf8",
            "red_light",
            "#f97316",
            "#ef4444",
          ],
          "circle-stroke-width": 1.5,
          "circle-stroke-color": "#ffffff",
        },
      });
    }
  }

  setCameras(cameras: SpeedCamera[]): void {
    this.camerasPending = cameras;
    if (!this.map || !this.map.getSource("tw-cameras")) return;
    const src = this.map.getSource("tw-cameras") as maplibregl.GeoJSONSource;
    src.setData({
      type: "FeatureCollection",
      features: cameras.map((c) => ({
        type: "Feature",
        geometry: { type: "Point", coordinates: [c.lon, c.lat] },
        properties: {
          id: c.id,
          type: c.type,
          limit: c.speed_limit ?? "",
          label: `${c.address} (${c.direction_label})`,
        },
      })),
    });
  }

  updateSelfLocation(fix: GpsFix, follow?: boolean): void {
    this.lastSelfFix = fix;
    if (!this.map) return;
    if (!this.selfMarker) {
      const el = document.createElement("div");
      el.className = "map-marker-self";
      el.textContent = "▲";
      this.selfMarker = new maplibregl.Marker({ element: el })
        .setLngLat([fix.lon, fix.lat])
        .addTo(this.map);
    } else {
      this.selfMarker.setLngLat([fix.lon, fix.lat]);
    }
    if (fix.heading !== null) {
      const el = this.selfMarker.getElement();
      el.textContent = "▲";
      this.selfMarker.setRotation(fix.heading);
    }
    const shouldFollow = follow ?? this.autoFollow;
    if (shouldFollow) {
      this.map.easeTo({
        center: [fix.lon, fix.lat],
        zoom: Math.max(this.map.getZoom(), 14),
        duration: 450,
      });
    }
  }

  recenterOnSelf(): void {
    this.autoFollow = true;
    this.onFollowChange?.(true);
    if (this.lastSelfFix) {
      this.map?.flyTo({
        center: [this.lastSelfFix.lon, this.lastSelfFix.lat],
        zoom: Math.max(this.map.getZoom(), 14),
        duration: 450,
      });
    } else {
      // Show whole Taiwan overview if no GPS fix yet
      this.map?.flyTo({ center: [120.97, 23.97], zoom: 7.4, duration: 500 });
    }
  }

  updateConvoyMembers(members: MemberPublicState[], selfDeviceId: string): void {
    if (!this.map) return;
    const seen = new Set<string>();

    for (const m of members) {
      if (m.deviceId === selfDeviceId) continue;
      if (!m.sharing || !m.location) continue;
      seen.add(m.deviceId);
      const existing = this.memberMarkers.get(m.deviceId);
      const speedLabel = m.location.speedKmh !== null ? ` ${Math.round(m.location.speedKmh)}km/h` : "";
      const arrivedBadge = m.arrived ? " ✓已到" : "";
      const text = `${m.nickname}${speedLabel}${arrivedBadge}`;

      if (!existing) {
        const el = document.createElement("div");
        el.className = "map-marker-member";
        el.textContent = text;
        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([m.location.lon, m.location.lat])
          .addTo(this.map);
        this.memberMarkers.set(m.deviceId, marker);
      } else {
        existing.getElement().textContent = text;
        existing.setLngLat([m.location.lon, m.location.lat]);
      }
    }

    for (const [id, marker] of this.memberMarkers.entries()) {
      if (!seen.has(id)) {
        marker.remove();
        this.memberMarkers.delete(id);
      }
    }
  }

  updateWaypoints(waypoints: Waypoint[]): void {
    if (!this.map) return;
    const seen = new Set<string>();

    for (const wp of waypoints) {
      seen.add(wp.id);
      const icon = wp.kind === "destination" ? "🏕️" : wp.kind === "service_area" ? "☕" : "📍";
      const label = `${icon} ${wp.name}`;
      const existing = this.waypointMarkers.get(wp.id);
      if (!existing) {
        const el = document.createElement("div");
        el.className = "map-marker-wp";
        el.textContent = label;
        const marker = new maplibregl.Marker({ element: el })
          .setLngLat([wp.lon, wp.lat])
          .addTo(this.map);
        this.waypointMarkers.set(wp.id, marker);
      } else {
        existing.getElement().textContent = label;
        existing.setLngLat([wp.lon, wp.lat]);
      }
    }

    for (const [id, marker] of this.waypointMarkers.entries()) {
      if (!seen.has(id)) {
        marker.remove();
        this.waypointMarkers.delete(id);
      }
    }
  }

  flyTo(lat: number, lon: number, zoom: number = 14): void {
    this.map?.flyTo({ center: [lon, lat], zoom, duration: 500 });
  }
}
