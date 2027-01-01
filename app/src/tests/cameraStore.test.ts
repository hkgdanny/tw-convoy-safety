import { describe, expect, it } from "vitest";
import { loadCamerasWithOfflineFallback } from "../core/cameraStore.js";
import type { CameraDatasetBundle } from "../types.js";

const SAMPLE_BUNDLE: CameraDatasetBundle = {
  meta: {
    version: "2027.01.01",
    updated_at: "2027-01-01T00:00:00Z",
    updated_date: "2027-01-01",
    total_cameras: 1,
    review_queue_count: 0,
    type_distribution: { fixed: 1 },
    disclaimer: "以現場標誌為準",
    attribution: {
      government_data: { name: "data.gov.tw", license: "OGDL-Taiwan-1.0", url: "https://data.gov.tw/license" },
      map_data: { name: "OpenStreetMap", license: "ODbL 1.0", url: "https://www.openstreetmap.org/copyright" },
    },
  },
  cameras: [
    {
      id: "twcam-demo",
      city: "國道一號",
      region: "",
      address: "國道一號南向301.6公里",
      lat: 23.20419,
      lon: 120.23653,
      direction_raw: "往南",
      direction_mode: "heading",
      heading: 180,
      direction_label: "往南 (180°)",
      speed_limit: 110,
      type: "fixed",
      confidence: "high",
    },
  ],
};

function makeMemoryStorage(): Pick<Storage, "getItem" | "setItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe("Camera Store Offline / Tile-Failure Resilience", () => {
  it("caches official cameras on startup and serves cached cameras cleanly when offline", async () => {
    const storage = makeMemoryStorage();

    // 1. Initial online startup caches dataset locally
    const onlineFetch = (async () =>
      new Response(JSON.stringify(SAMPLE_BUNDLE), { status: 200 })) as unknown as typeof fetch;
    const first = await loadCamerasWithOfflineFallback("/data/cameras.min.json", onlineFetch, storage);
    expect(first.source).toBe("network");
    expect(first.bundle.cameras).toHaveLength(1);

    // 2. Complete network outage -> seamlessly falls back to local cache
    const offlineFetch = (async () => {
      throw new TypeError("Failed to fetch (offline)");
    }) as unknown as typeof fetch;
    const second = await loadCamerasWithOfflineFallback("/data/cameras.min.json", offlineFetch, storage);
    expect(second.source).toBe("local-cache");
    expect(second.bundle.cameras[0].id).toBe("twcam-demo");
    expect(second.warning).toContain("離線");
  });
});
