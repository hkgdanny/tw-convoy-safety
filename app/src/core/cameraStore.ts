import type { CameraDatasetBundle } from "../types.js";

const LOCAL_STORAGE_KEY = "tw-convoy-safety:cameras-bundle:v1";

export interface CameraLoadResult {
  bundle: CameraDatasetBundle;
  source: "network" | "local-cache";
  warning?: string;
}

/**
 * Loads the versioned Taiwan official speed-camera dataset in the background
 * and caches it locally so core safety alerts work even when map tiles fail
 * or the network drops completely (tunnels / mountain roads / offline).
 */
export async function loadCamerasWithOfflineFallback(
  dataUrl: string = "/data/cameras.min.json",
  fetchFn: typeof fetch = fetch,
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage !== "undefined" ? localStorage : null
): Promise<CameraLoadResult> {
  try {
    const resp = await fetchFn(dataUrl, { cache: "no-cache" });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    const bundle = (await resp.json()) as CameraDatasetBundle;
    if (!bundle?.meta?.version || !Array.isArray(bundle.cameras)) {
      throw new Error("Invalid camera bundle schema");
    }
    try {
      storage?.setItem(LOCAL_STORAGE_KEY, JSON.stringify(bundle));
    } catch {
      // Ignore storage quota errors (Service Worker Cache API still backs it up)
    }
    return { bundle, source: "network" };
  } catch (networkErr) {
    const cachedRaw = storage?.getItem(LOCAL_STORAGE_KEY);
    if (cachedRaw) {
      const bundle = JSON.parse(cachedRaw) as CameraDatasetBundle;
      if (bundle?.meta?.version && Array.isArray(bundle.cameras)) {
        return {
          bundle,
          source: "local-cache",
          warning: `目前離線或無法連線伺服器，已載入本機快取測速資料 (v${bundle.meta.version})`,
        };
      }
    }
    throw new Error(
      `無法載入測速資料且本機尚無快取：${networkErr instanceof Error ? networkErr.message : String(networkErr)}`
    );
  }
}

export { LOCAL_STORAGE_KEY };
