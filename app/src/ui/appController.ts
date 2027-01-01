import QRCode from "qrcode";
import { SafetyAlertEngine } from "../core/alerts.js";
import { loadCamerasWithOfflineFallback } from "../core/cameraStore.js";
import { ConvoyClient, type ConnectionState } from "../core/convoyClient.js";
import { evaluateDrivingSafety } from "../core/drivingSafety.js";
import { estimateEtaMinutes, formatDistance, haversineDistanceM } from "../core/geo.js";
import { PttAudioPlayer, PttRecorder } from "../core/ptt.js";
import { DEMO_OFF_CORRIDOR_CAMERA, RouteSimulator } from "../core/simulator.js";
import { LocationBroadcastThrottle } from "../core/throttle.js";
import { VoiceAlertController } from "../core/voice.js";
import { ScreenWakeLockManager } from "../core/wakeLock.js";
import {
  PRESET_MESSAGES,
  type CameraDatasetBundle,
  type GpsFix,
  type PresetMessageCode,
  type RoomPublicSnapshot,
  type SpeedCamera,
  type WaypointKind,
} from "../types.js";
import { ConvoyMapView, resolveMapConfig } from "./mapView.js";

const QUICK_WAYPOINTS: Array<{ id: string; kind: WaypointKind; name: string; lat: number; lon: number }> = [
  { id: "wp-taian", kind: "service_area", name: "國1 泰安服務區", lat: 24.3186, lon: 120.7518 },
  { id: "wp-guanxi", kind: "service_area", name: "國3 關西服務區", lat: 24.7836, lon: 121.1981 },
  { id: "wp-qingshui", kind: "service_area", name: "國3 清水服務區", lat: 24.2943, lon: 120.6003 },
  { id: "wp-wuling", kind: "destination", name: "武陵農場露營區", lat: 24.3556, lon: 121.3106 },
  { id: "wp-madou", kind: "meetup", name: "國1 麻豆交流道集合點", lat: 23.1825, lon: 120.2328 },
];

function resolveDefaultRoomCode(): string {
  const configured = (import.meta.env.VITE_DEFAULT_ROOM_CODE as string | undefined)?.trim();
  if (configured && /^\d{6}$/.test(configured)) return configured;
  return "888888";
}

function resolveWsUrl(): string {
  const configured = import.meta.env.VITE_WS_URL as string | undefined;
  if (configured) return configured;
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.hostname}:8799`;
}

function formatRelativeTime(ts: number): string {
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 5) return "剛剛";
  if (sec < 60) return `${sec} 秒前`;
  return `${Math.floor(sec / 60)} 分鐘前`;
}

export class AppController {
  private mapView!: ConvoyMapView;
  private bundle: CameraDatasetBundle | null = null;
  private cameras: SpeedCamera[] = [];
  private readonly alertEngine = new SafetyAlertEngine();
  private readonly throttle = new LocationBroadcastThrottle();
  private readonly voice = new VoiceAlertController();
  private readonly wakeLock = new ScreenWakeLockManager();
  private readonly simulator = new RouteSimulator();
  private readonly pttRecorder = new PttRecorder();
  private readonly pttPlayer: PttAudioPlayer;
  private convoyClient: ConvoyClient;

  private drivingActive = false;
  private gpsWatchId: number | null = null;
  private lastFix: GpsFix | null = null;
  private currentRoom: RoomPublicSnapshot | null = null;
  private simulatedOutage = false;
  private includeDemoOffCorridor = false;
  private connectionState: ConnectionState = "disconnected";
  private relativeTimeTimer: number | null = null;

  constructor(private readonly root: HTMLElement) {
    this.pttPlayer = new PttAudioPlayer(
      (playingClip) => {
        const banner = this.root.querySelector<HTMLElement>("#ptt-playing-banner");
        if (!banner) return;
        if (playingClip) {
          banner.textContent = `🎙️ ${playingClip.nickname} 對講中...（${Math.max(1, Math.round(playingClip.durationMs / 1000))}秒）`;
          banner.classList.remove("hidden");
        } else {
          banner.classList.add("hidden");
        }
      },
      undefined,
      (blockedClip) => {
        const banner = this.root.querySelector<HTMLElement>("#ptt-playing-banner");
        if (banner) {
          banner.textContent = `🔊 收到 ${blockedClip.nickname} 語音（點此解鎖並播放）`;
          banner.classList.remove("hidden");
          banner.style.cursor = "pointer";
          banner.onclick = () => {
            banner.onclick = null;
            this.pttPlayer.replayLastBlocked();
          };
        }
      }
    );

    this.convoyClient = new ConvoyClient(resolveWsUrl(), {
      onConnectionChange: (state, detail) => {
        this.connectionState = state;
        this.updateConnectionPill(state, detail);
      },
      onRoomUpdate: (room) => {
        this.currentRoom = room;
        this.renderConvoyState();
        if (room) {
          this.mapView?.updateConvoyMembers(room.members, this.convoyClient.getDeviceId());
          this.mapView?.updateWaypoints(room.waypoints);
        } else {
          this.mapView?.updateConvoyMembers([], this.convoyClient.getDeviceId());
          this.mapView?.updateWaypoints([]);
        }
      },
      onPresetAlert: (alert) => {
        this.showToast(`📢 ${alert.nickname}：${alert.label}`);
        this.voice.speak(`隊友 ${alert.nickname} 回報：${alert.label}`);
      },
      onVoiceClip: (clip) => {
        if (this.pttPlayer.isReceiveEnabled()) {
          this.pttPlayer.enqueue(clip);
        }
      },
      onVoiceClipAck: (ack) => {
        const sec = Math.max(1, Math.round(ack.durationMs / 1000));
        if (ack.deliveredTo > 0) {
          this.showToast(`🎙️ 已傳送對講語音給 ${ack.deliveredTo} 位隊友（${sec} 秒）`);
        } else {
          this.showToast(`🎙️ 語音已送出（${sec} 秒），但目前沒有其他隊友在線`);
        }
      },
      onRoomExpired: (roomCode) => {
        this.pttPlayer.stopAndClear();
        this.showToast(`⏰ 房間 ${roomCode} 已過期，所有位置資料已自伺服器記憶體清除`);
        this.renderConvoyState();
      },
      onError: (_code, message) => {
        this.showToast(`⚠️ ${message}`);
      },
    });
  }

  async mount(): Promise<void> {
    this.renderShell();
    const mapEl = this.el<HTMLElement>("#map");
    this.mapView = new ConvoyMapView(
      mapEl,
      resolveMapConfig(),
      (offline, message) => {
        const banner = this.el<HTMLElement>("#tile-offline-banner");
        if (offline) {
          banner.textContent = message || "地圖圖磚離線 — 本機測速資料仍照常運作";
          banner.classList.remove("hidden");
        } else {
          banner.classList.add("hidden");
        }
      },
      (following) => {
        this.el("#btn-recenter").classList.toggle("active", following);
      }
    );

    this.bindEvents();
    this.applyInviteLinkFromUrl();
    await this.loadCameraDataset();

    // Keep relative timestamps fresh every 3s
    this.relativeTimeTimer = window.setInterval(() => {
      if (this.currentRoom) this.renderMembersList();
    }, 3000);
  }

  private el<T extends HTMLElement>(selector: string): T {
    const found = this.root.querySelector<T>(selector);
    if (!found) throw new Error(`Missing DOM element: ${selector}`);
    return found;
  }

  private renderShell(): void {
    this.root.innerHTML = `
      <div class="layout">
        <header class="topbar">
          <div class="brand">
            <span>🛡️ 台灣行車安全提醒＋露營車隊定位</span>
          </div>
          <div class="status-pills">
            <span id="pill-data" class="pill">資料載入中...</span>
            <span id="pill-wakelock" class="pill">螢幕常亮未啟用</span>
            <span id="pill-ws" class="pill">車隊未連線</span>
            <span id="pill-sharing" class="pill hidden">🟢 位置分享中</span>
          </div>
        </header>

        <main class="map-stage">
          <div id="map"></div>

          <div class="hud-overlay">
            <div class="hud-row">
              <div class="hud-card speed-box">
                <div>
                  <div id="hud-speed" class="speed-val">0</div>
                  <div class="speed-unit">km/h · <span id="hud-heading">航向 --°</span></div>
                </div>
                <div id="hud-limit" class="limit-sign empty">速限</div>
              </div>
              <div class="hud-card corridor-card">
                <div id="hud-corridor-status" style="color: #94a3b8;">前方走廊待命中（距離 ≤1150m｜橫偏 ≤40m｜航向差 ≤40°）</div>
                <div id="hud-sim-label" style="color: #38bdf8; margin-top: 4px;" class="hidden"></div>
              </div>
            </div>

            <div id="alert-banner" class="alert-banner hidden"></div>
            <div id="ptt-playing-banner" class="alert-banner tile-offline hidden"></div>
            <div id="roster-strip" class="roster-strip hidden"></div>
            <div id="section-banner" class="alert-banner hidden" style="border-color: #a855f7; background: rgba(88, 28, 135, 0.94);"></div>
            <div id="safety-lock-banner" class="alert-banner safety-lock hidden"></div>
            <div id="tile-offline-banner" class="alert-banner tile-offline hidden"></div>
          </div>

          <div class="map-float-tools">
            <button id="btn-recenter" class="fab-btn active" title="回到我的位置／全台總覽">🎯</button>
          </div>

          <div class="start-bar">
            <button id="btn-start-driving" class="btn btn-primary">🚗 開始駕駛／啟用提醒</button>
            <button id="btn-ptt-hud" class="btn btn-ptt">🎙️ 按住對講</button>
            <button id="btn-voice-toggle" class="btn">🔊 語音：開</button>
            <button id="btn-open-drawer" class="btn mobile-only">🏕️ 車隊／測試</button>
            <button id="btn-sim-route" class="btn desktop-sim-btn">🧪 模擬國道1號路線</button>
            <button id="btn-sim-offline" class="btn desktop-sim-btn">📡 模擬圖磚斷線</button>
          </div>
        </main>

        <aside id="side-drawer" class="side-panel">
          <div class="drawer-header">
            <strong style="color: var(--accent);">🏕️ 車隊定位與測試工具</strong>
            <button id="btn-close-drawer" class="btn btn-sm">🗺️ 收起看地圖</button>
          </div>

          <div id="toast-box" class="toast hidden"></div>

          <!-- Mobile Demo / Fault Test Tools (kept out of driving map view on phone) -->
          <section class="card mobile-only" style="flex-direction: column; align-items: stretch;">
            <h3>🧪 模擬測試工具</h3>
            <div style="display:flex; gap:8px;">
              <button id="btn-sim-route-mobile" class="btn btn-sm" style="flex:1;">🧪 模擬國道1號路線</button>
              <button id="btn-sim-offline-mobile" class="btn btn-sm" style="flex:1;">📡 模擬圖磚斷線</button>
            </div>
          </section>

          <!-- Direct Single-Group Join Card -->
          <section id="convoy-join-card" class="card">
            <h3>🏕️ 加入露營車隊（免註冊、純記憶體）</h3>
            <div class="field">
              <label for="input-nickname">你的暱稱（1–24字）</label>
              <input id="input-nickname" class="safety-lockable" type="text" maxlength="24" placeholder="例如：阿明" value="" />
            </div>
            <label class="checkbox-row">
              <input id="input-consent" class="safety-lockable" type="checkbox" />
              <span>我明確同意與車隊朋友即時分享我的位置（不存歷史軌跡、24 小時自動過期清除，隨時可暫停或離開）。</span>
            </label>
            <button id="btn-quick-join-group" class="btn btn-primary" style="width:100%; font-size:15px;">🏕️ 一鍵加入露營車隊（即時定位＋對講機）</button>
            <details style="margin-top:4px; font-size:12px; color:var(--muted);">
              <summary style="cursor:pointer;">進階：切換其他 6 位房間碼／另開新房</summary>
              <div style="display:flex; flex-direction:column; gap:6px; margin-top:8px;">
                <input id="input-room-code" class="safety-lockable" type="text" maxlength="6" placeholder="固定群組碼：888888" inputmode="numeric" value="${resolveDefaultRoomCode()}" />
                <div style="display: flex; gap: 8px;">
                  <button id="btn-join-room" class="btn btn-sm" style="flex:1;">加入指定房間碼</button>
                  <button id="btn-create-room" class="btn btn-sm" style="flex:1;">另建隨機新房</button>
                </div>
              </div>
            </details>
          </section>

          <!-- Active Room Card -->
          <section id="convoy-active-card" class="card hidden">
            <h3>
              <span>🏕️ 車隊房間中</span>
              <span id="active-share-badge" class="pill ok">🟢 位置分享中</span>
            </h3>
            <div id="active-room-code" class="room-code-big">------</div>
            <div class="qr-wrap"><img id="room-qr-img" alt="邀請連結 QR Code" /></div>
            <div style="display: flex; gap: 6px; flex-wrap: wrap;">
              <button id="btn-copy-link" class="btn btn-sm" style="flex:1;">🔗 複製邀請連結</button>
              <button id="btn-toggle-share" class="btn btn-warn btn-sm" style="flex:1;">⏸️ 暫停分享</button>
              <button id="btn-leave-room" class="btn btn-danger btn-sm">離開房間</button>
            </div>
            <div style="font-size: 11px; color: var(--muted);" id="room-expiry-info"></div>

            <div style="margin-top: 4px; font-size: 12px; color: var(--accent); font-weight: 700;">車隊對講機（按住說話、不存錄音、測速提醒優先）</div>
            <div style="display: flex; gap: 6px;">
              <button id="btn-ptt-drawer" class="btn btn-ptt" style="flex:1; padding: 13px 10px; font-size: 15px;">🎙️ 按住說話（最長 15 秒）</button>
              <button id="btn-ptt-mute" class="btn btn-sm">📻 收聽：開</button>
            </div>

            <div style="margin-top: 4px; font-size: 12px; color: var(--accent); font-weight: 700;">一鍵回報（行車中免打字）</div>
            <div class="preset-grid">
              <button class="btn preset-btn" data-preset="at_service_area">☕ 我到服務區</button>
              <button class="btn preset-btn" data-preset="traffic_jam">🚗 塞車</button>
              <button class="btn preset-btn" data-preset="follow_me">🧭 跟著我</button>
              <button class="btn preset-btn" data-preset="arrived">🏕️ 已到達</button>
            </div>

            <div id="members-list-heading" style="margin-top: 6px; font-size: 12px; color: var(--accent); font-weight: 700;">👥 隊友即時狀態</div>
            <div id="members-list" style="display: flex; flex-direction: column; gap: 6px;"></div>

            <div style="margin-top: 6px; font-size: 12px; color: var(--accent); font-weight: 700;">目的地／集合點／服務區</div>
            <div id="waypoints-list" style="display: flex; flex-direction: column; gap: 4px; font-size: 12px;"></div>
            <div style="display: flex; gap: 6px;">
              <select id="select-quick-wp" class="safety-lockable" style="flex:1;">
                ${QUICK_WAYPOINTS.map((w, i) => `<option value="${i}">${w.name}</option>`).join("")}
              </select>
              <button id="btn-add-quick-wp" class="btn btn-sm safety-lockable">設定集合點</button>
            </div>
          </section>

          <!-- Privacy & Data Attribution Card -->
          <section class="card" style="font-size: 12px; color: var(--muted); line-height: 1.5;">
            <h3>ℹ️ 資料來源與隱私說明</h3>
            <div id="data-meta-detail">載入中...</div>
            <div>• 測速資料：內政部警政署等官方開放資料（OGDL-Taiwan-1.0）</div>
            <div>• 地圖圖磚：OpenStreetMap contributors（ODbL 1.0），支援環境變數 <code>VITE_MAP_TILE_URL</code> 自訂</div>
            <div>• 無廣告、無追蹤器、不記錄歷史軌跡；手機實測 GPS 與螢幕常亮請透過 HTTPS 開啟</div>
          </section>
        </aside>

        <footer class="disclaimer-bar">
          <span>⚠️ 測速資料可能延遲／遺漏，請務必以現場標誌與速限為準。本開源工具僅供行車安全提醒與車隊集合，不鼓勵超速。</span>
          <span>MIT License · Open Source</span>
        </footer>
      </div>
    `;
  }

  private bindEvents(): void {
    this.el("#btn-start-driving").addEventListener("click", () => void this.toggleDrivingMode());
    this.el("#btn-voice-toggle").addEventListener("click", () => this.toggleVoice());
    this.el("#btn-sim-route").addEventListener("click", () => this.toggleSimulation());
    this.el("#btn-sim-offline").addEventListener("click", () => this.toggleSimulatedOffline());
    this.el("#btn-sim-route-mobile").addEventListener("click", () => {
      this.toggleSimulation();
      this.setDrawerOpen(false);
    });
    this.el("#btn-sim-offline-mobile").addEventListener("click", () => {
      this.toggleSimulatedOffline();
      this.setDrawerOpen(false);
    });
    this.el("#btn-recenter").addEventListener("click", () => this.mapView.recenterOnSelf());
    this.el("#btn-open-drawer").addEventListener("click", () => this.setDrawerOpen(true));
    this.el("#btn-close-drawer").addEventListener("click", () => this.setDrawerOpen(false));
    this.el("#pill-sharing").style.cursor = "pointer";
    this.el("#pill-sharing").addEventListener("click", () => this.setDrawerOpen(true));
    this.el("#btn-ptt-mute").addEventListener("click", () => this.togglePttReceive());
    this.bindPttButton(this.el("#btn-ptt-hud"));
    this.bindPttButton(this.el("#btn-ptt-drawer"));

    this.el("#btn-quick-join-group").addEventListener("click", () => this.handleQuickJoinDefaultGroup());
    this.el("#btn-create-room").addEventListener("click", () => this.handleCreateRoom());
    this.el("#btn-join-room").addEventListener("click", () => this.handleJoinRoom());
    this.el("#btn-copy-link").addEventListener("click", () => void this.handleCopyInviteLink());
    this.el("#btn-toggle-share").addEventListener("click", () => this.handleToggleSharing());
    this.el("#btn-leave-room").addEventListener("click", () => this.convoyClient.leaveRoom());

    this.root.querySelectorAll<HTMLButtonElement>("[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const code = btn.dataset.preset as PresetMessageCode;
        if (code in PRESET_MESSAGES) {
          this.convoyClient.sendPreset(code);
        }
      });
    });

    this.el("#btn-add-quick-wp").addEventListener("click", () => {
      const sel = this.el<HTMLSelectElement>("#select-quick-wp");
      const wp = QUICK_WAYPOINTS[Number(sel.value)];
      if (wp) {
        this.convoyClient.setWaypoint(wp);
        this.showToast(`已更新集合點：${wp.name}`);
      }
    });
  }

  private applyInviteLinkFromUrl(): void {
    const params = new URLSearchParams(window.location.search);
    const room = params.get("room");
    if (room && /^\d{6}$/.test(room)) {
      this.el<HTMLInputElement>("#input-room-code").value = room;
      this.setDrawerOpen(true);
      this.showToast(`已透過連結選定車隊房間 ${room}，輸入暱稱按「一鍵加入露營車隊」即可！`);
    }
  }

  private setDrawerOpen(open: boolean): void {
    this.el("#side-drawer").classList.toggle("drawer-open", open);
  }

  private async loadCameraDataset(): Promise<void> {
    const pill = this.el("#pill-data");
    try {
      const res = await loadCamerasWithOfflineFallback("./data/cameras.min.json");
      this.bundle = res.bundle;
      this.cameras = res.bundle.cameras;
      this.mapView.setCameras(this.cameras);

      const meta = res.bundle.meta;
      pill.textContent = `測速點 ${meta.total_cameras} 筆 (v${meta.version})`;
      pill.classList.add(res.source === "network" ? "ok" : "warn");

      this.el("#data-meta-detail").textContent =
        `版本 v${meta.version}（更新日 ${meta.updated_date}），共 ${meta.total_cameras} 筆官方核定點位（另有 ${meta.review_queue_count} 筆方向未明列入待核清單未納入提醒）。來源：${
          res.source === "network" ? "即時載入並已本機快取" : "本機離線快取"
        }`;

      if (res.warning) {
        this.showToast(res.warning);
      }
    } catch (err) {
      pill.textContent = "測速資料載入失敗";
      pill.classList.add("danger");
      this.showToast(err instanceof Error ? err.message : String(err));
    }
  }

  private async toggleDrivingMode(): Promise<void> {
    const btn = this.el<HTMLButtonElement>("#btn-start-driving");
    const wakePill = this.el("#pill-wakelock");

    if (this.drivingActive) {
      this.drivingActive = false;
      btn.textContent = "🚗 開始駕駛／啟用提醒";
      btn.classList.remove("active");
      if (this.gpsWatchId !== null && "geolocation" in navigator) {
        navigator.geolocation.clearWatch(this.gpsWatchId);
        this.gpsWatchId = null;
      }
      await this.wakeLock.release();
      wakePill.textContent = "螢幕常亮未啟用";
      wakePill.className = "pill";
      return;
    }

    this.drivingActive = true;
    btn.textContent = "✅ 駕駛提醒運作中（點擊停止）";
    btn.classList.add("active");

    // 1. Unlock mobile voice & PTT audio playback inside click gesture
    this.pttPlayer.unlockAudio();
    const voiceRes = this.voice.unlockWithTestPhrase();
    // 2. Request Screen Wake Lock API (with fallback notice if unsupported)
    const wakeRes = await this.wakeLock.request();
    wakePill.textContent = wakeRes.active ? "☀️ 螢幕常亮中" : "⚠️ 請手動設常亮";
    wakePill.className = `pill ${wakeRes.active ? "ok" : "warn"}`;
    this.showToast(`${voiceRes.message}｜${wakeRes.message}`);

    // 3. Start browser Geolocation watch (if available and not running simulator)
    if (!this.simulator.isRunning() && "geolocation" in navigator) {
      this.gpsWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          const speedKmh =
            typeof pos.coords.speed === "number" && Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0
              ? pos.coords.speed * 3.6
              : 0;
          const heading =
            typeof pos.coords.heading === "number" && Number.isFinite(pos.coords.heading)
              ? pos.coords.heading
              : this.lastFix?.heading ?? null;

          this.handleGpsFix({
            lat: pos.coords.latitude,
            lon: pos.coords.longitude,
            heading,
            speedKmh,
            accuracyM: pos.coords.accuracy || 15,
            timestamp: pos.timestamp || Date.now(),
          });
        },
        (err) => {
          this.showToast(`定位暫時無法取得（${err.message}），手機實測請確保已開啟 HTTPS 與定位權限`);
        },
        { enableHighAccuracy: true, maximumAge: 1000, timeout: 10_000 }
      );
    }
  }

  private toggleVoice(): void {
    const next = !this.voice.isEnabled();
    this.voice.setEnabled(next);
    this.el("#btn-voice-toggle").textContent = next ? "🔊 語音：開" : "🔇 語音：關";
  }

  private toggleSimulation(): void {
    const btn = this.el("#btn-sim-route");
    const btnMob = this.el("#btn-sim-route-mobile");
    const simLabel = this.el("#hud-sim-label");
    if (this.simulator.isRunning()) {
      this.simulator.stop();
      this.includeDemoOffCorridor = false;
      btn.textContent = "🧪 模擬國道1號路線";
      btnMob.textContent = "🧪 模擬國道1號路線";
      simLabel.classList.add("hidden");
      this.applyDrivingSafetyLock(0);
      return;
    }

    this.includeDemoOffCorridor = true;
    this.alertEngine.reset();
    btn.textContent = "⏹️ 停止模擬路線";
    btnMob.textContent = "⏹️ 停止模擬路線";
    simLabel.classList.remove("hidden");
    this.simulator.start((fix, label) => {
      simLabel.textContent = `🧪 模擬中：${label}`;
      this.handleGpsFix(fix);
    }, 1500);
  }

  private toggleSimulatedOffline(): void {
    this.simulatedOutage = !this.simulatedOutage;
    const label = this.simulatedOutage ? "📡 恢復線上圖磚" : "📡 模擬圖磚斷線";
    this.el("#btn-sim-offline").textContent = label;
    this.el("#btn-sim-offline-mobile").textContent = label;
    this.mapView.setSimulatedTileOutage(this.simulatedOutage);
  }

  private handleGpsFix(fix: GpsFix): void {
    this.lastFix = fix;
    this.mapView.updateSelfLocation(fix);

    // Update speed & heading HUD
    this.el("#hud-speed").textContent = String(Math.round(fix.speedKmh));
    this.el("#hud-heading").textContent =
      fix.heading !== null ? `航向 ${Math.round(fix.heading)}°` : "航向 --°";

    // Driving safety lock (>25 km/h locks typing & complex settings)
    this.applyDrivingSafetyLock(fix.speedKmh);

    // Evaluate forward corridor against local cached cameras (works even if map tiles fail!)
    const activeCameras = this.includeDemoOffCorridor
      ? [...this.cameras, DEMO_OFF_CORRIDOR_CAMERA]
      : this.cameras;
    const evalRes = this.alertEngine.evaluate(fix, activeCameras);

    const limitEl = this.el("#hud-limit");
    const alertBanner = this.el("#alert-banner");
    const corridorStatus = this.el("#hud-corridor-status");

    if (evalRes.primaryAlert) {
      const a = evalRes.primaryAlert;
      if (a.camera.speed_limit !== null) {
        limitEl.textContent = String(a.camera.speed_limit);
        limitEl.classList.remove("empty");
      } else {
        limitEl.textContent = "注意";
        limitEl.classList.add("empty");
      }
      alertBanner.textContent = a.message;
      alertBanner.classList.remove("hidden");
      alertBanner.classList.toggle("overspeed", a.isOverspeed);

      corridorStatus.textContent = `前方走廊鎖定：${a.camera.address}（橫向偏移 ${Math.round(
        Math.abs(evalRes.corridorMatches[0].crossTrackM)
      )}m）`;

      if (evalRes.newlyTriggeredAlert) {
        // Hard safety rule: speed-camera warning always takes priority over convoy chatter
        this.pttPlayer.interruptForSafetyAlert();
        this.voice.speak(evalRes.newlyTriggeredAlert.spokenText, evalRes.newlyTriggeredAlert.isOverspeed);
      }
    } else {
      limitEl.textContent = "速限";
      limitEl.classList.add("empty");
      alertBanner.classList.add("hidden");
      alertBanner.classList.remove("overspeed");
      corridorStatus.textContent =
        evalRes.corridorMatches.length > 0
          ? `前方 ${Math.round(evalRes.corridorMatches[0].alongTrackM)}m 有測速點（尚未進入 1000m 提醒）`
          : "前方走廊內無同向測速點（已自動排除對面線與側向偏離點）";
    }

    // Section speed HUD (only when official paired start+end exists)
    const sectionBanner = this.el("#section-banner");
    if (evalRes.sectionState) {
      sectionBanner.textContent = `📏 ${evalRes.sectionState.statusMessage}`;
      sectionBanner.classList.remove("hidden");
    } else {
      sectionBanner.classList.add("hidden");
    }

    // Throttled convoy broadcast (25m or 5s; reduced when stationary)
    if (this.currentRoom && this.throttle.shouldSend(fix)) {
      this.convoyClient.sendLocation(fix.lat, fix.lon, fix.heading, fix.speedKmh, fix.accuracyM);
      this.throttle.markSent(fix);
    }
  }

  private applyDrivingSafetyLock(speedKmh: number): void {
    const state = evaluateDrivingSafety(speedKmh);
    const lockBanner = this.el("#safety-lock-banner");
    lockBanner.textContent = `🔒 ${state.notice}`;
    lockBanner.classList.toggle("hidden", !state.locked);

    this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>(".safety-lockable").forEach((el) => {
      el.disabled = state.locked;
    });
  }

  private handleQuickJoinDefaultGroup(): void {
    const nickname = this.el<HTMLInputElement>("#input-nickname").value.trim();
    const consent = this.el<HTMLInputElement>("#input-consent").checked;
    const rawCode = this.el<HTMLInputElement>("#input-room-code").value.trim();
    const roomCode = /^\d{6}$/.test(rawCode) ? rawCode : resolveDefaultRoomCode();
    if (!nickname) {
      this.showToast("請先輸入你的暱稱（例如：阿明）");
      this.el<HTMLInputElement>("#input-nickname").focus();
      return;
    }
    if (!consent) {
      this.showToast("請先勾選明確同意分享即時位置");
      return;
    }
    this.pttPlayer.unlockAudio();
    this.throttle.reset();
    this.convoyClient.joinOrCreateRoom(roomCode, nickname, true);
    this.setDrawerOpen(false);
  }

  private handleCreateRoom(): void {
    const nickname = this.el<HTMLInputElement>("#input-nickname").value.trim();
    const consent = this.el<HTMLInputElement>("#input-consent").checked;
    if (!nickname) {
      this.showToast("請先輸入暱稱");
      return;
    }
    if (!consent) {
      this.showToast("請先勾選明確同意分享即時位置");
      return;
    }
    this.throttle.reset();
    this.convoyClient.createRoom(nickname, true);
  }

  private handleJoinRoom(): void {
    const nickname = this.el<HTMLInputElement>("#input-nickname").value.trim();
    const roomCode = this.el<HTMLInputElement>("#input-room-code").value.trim();
    const consent = this.el<HTMLInputElement>("#input-consent").checked;
    if (!nickname) {
      this.showToast("請先輸入暱稱");
      return;
    }
    if (!/^\d{6}$/.test(roomCode)) {
      this.showToast("請輸入 6 位數字房間碼");
      return;
    }
    if (!consent) {
      this.showToast("請先勾選明確同意分享即時位置");
      return;
    }
    this.throttle.reset();
    this.convoyClient.joinRoom(roomCode, nickname, true);
  }

  private async handleCopyInviteLink(): Promise<void> {
    if (!this.currentRoom) return;
    const url = `${window.location.origin}${window.location.pathname}?room=${this.currentRoom.roomCode}`;
    try {
      await navigator.clipboard.writeText(url);
      this.showToast(`已複製邀請連結：${url}`);
    } catch {
      this.showToast(`邀請連結：${url}`);
    }
  }

  private handleToggleSharing(): void {
    if (!this.currentRoom) return;
    const self = this.currentRoom.members.find((m) => m.deviceId === this.convoyClient.getDeviceId());
    if (self?.sharing) {
      this.convoyClient.pauseSharing();
      this.showToast("已暫停分享位置（伺服器已立即清除你的座標）");
    } else {
      this.throttle.reset();
      this.convoyClient.resumeSharing();
      this.showToast("已恢復即時位置分享");
    }
  }

  private bindPttButton(btn: HTMLElement): void {
    let activePointerId: number | null = null;

    const startTalk = (ev: PointerEvent) => {
      ev.preventDefault();
      this.pttPlayer.unlockAudio();
      if (!this.currentRoom) {
        this.setDrawerOpen(true);
        this.showToast("🎙️ 請先輸入暱稱並按「一鍵加入露營車隊」，即可按住對講！");
        return;
      }
      if (this.pttRecorder.isRecording()) return;
      activePointerId = ev.pointerId;
      try {
        btn.setPointerCapture?.(ev.pointerId);
      } catch {
        // ignore pointer capture unsupported
      }
      this.setPttVisualRecording(true);
      void this.pttRecorder
        .start((autoClip) => {
          activePointerId = null;
          this.setPttVisualRecording(false);
          if (autoClip) {
            this.convoyClient.sendVoiceClip(autoClip.mimeType, autoClip.audioBase64, autoClip.durationMs);
          }
        })
        .catch((err) => {
          activePointerId = null;
          this.setPttVisualRecording(false);
          this.showToast(`⚠️ 無法啟用麥克風：${err instanceof Error ? err.message : String(err)}`);
        });
    };

    const stopTalk = (ev: PointerEvent) => {
      if (activePointerId !== null && ev.pointerId !== activePointerId) return;
      ev.preventDefault();
      activePointerId = null;
      try {
        if (btn.hasPointerCapture?.(ev.pointerId)) {
          btn.releasePointerCapture(ev.pointerId);
        }
      } catch {
        // ignore
      }
      if (!this.pttRecorder.isRecording()) return;
      this.setPttVisualRecording(false);
      void this.pttRecorder.stop().then((clip) => {
        if (!clip) {
          this.showToast("🎙️ 按住時間過短（需至少 0.35 秒），已取消傳送");
          return;
        }
        this.convoyClient.sendVoiceClip(clip.mimeType, clip.audioBase64, clip.durationMs);
      });
    };

    btn.addEventListener("pointerdown", startTalk);
    btn.addEventListener("pointerup", stopTalk);
    btn.addEventListener("pointercancel", stopTalk);
    btn.addEventListener("contextmenu", (e) => e.preventDefault());
  }

  private setPttVisualRecording(recording: boolean): void {
    const hudBtn = this.el("#btn-ptt-hud");
    const drawerBtn = this.el("#btn-ptt-drawer");
    hudBtn.classList.toggle("recording", recording);
    drawerBtn.classList.toggle("recording", recording);
    hudBtn.textContent = recording ? "🔴 說話中..." : "🎙️ 按住對講";
    drawerBtn.textContent = recording ? "🔴 說話中...（放開即傳送）" : "🎙️ 按住說話（最長 15 秒）";
  }

  private togglePttReceive(): void {
    const next = !this.pttPlayer.isReceiveEnabled();
    this.pttPlayer.setReceiveEnabled(next);
    this.el("#btn-ptt-mute").textContent = next ? "📻 收聽：開" : "🔇 收聽：關";
  }

  private renderConvoyState(): void {
    const joinCard = this.el("#convoy-join-card");
    const activeCard = this.el("#convoy-active-card");
    const topSharePill = this.el("#pill-sharing");
    const hudPttBtn = this.el("#btn-ptt-hud");

    if (!this.currentRoom) {
      joinCard.classList.remove("hidden");
      activeCard.classList.add("hidden");
      topSharePill.classList.add("hidden");
      this.el("#roster-strip").classList.add("hidden");
      hudPttBtn.textContent = "🎙️ 按住對講";
      return;
    }

    joinCard.classList.add("hidden");
    activeCard.classList.remove("hidden");
    topSharePill.classList.remove("hidden");
    this.el("#roster-strip").classList.remove("hidden");
    hudPttBtn.textContent = "🎙️ 按住對講";

    const room = this.currentRoom;
    this.el("#active-room-code").textContent = room.roomCode;
    const inviteUrl = `${window.location.origin}${window.location.pathname}?room=${room.roomCode}`;
    void QRCode.toDataURL(inviteUrl, { width: 160, margin: 1 }).then((dataUrl) => {
      this.el<HTMLImageElement>("#room-qr-img").src = dataUrl;
    });

    const expDate = new Date(room.expiresAt).toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit" });
    this.el("#room-expiry-info").textContent = `此房間將於 ${expDate} 自動過期並清除所有記憶體位置資料`;

    const self = room.members.find((m) => m.deviceId === this.convoyClient.getDeviceId());
    const isSharing = self?.sharing ?? false;
    const shareBadge = this.el("#active-share-badge");
    const toggleBtn = this.el("#btn-toggle-share");

    const memberCount = room.members.length;
    if (isSharing) {
      shareBadge.textContent = "🟢 位置分享中";
      shareBadge.className = "pill ok";
      topSharePill.textContent = `🟢 車隊 ${memberCount} 人`;
      topSharePill.className = "pill ok";
      toggleBtn.textContent = "⏸️ 暫停分享";
    } else {
      shareBadge.textContent = "⏸️ 已暫停分享";
      shareBadge.className = "pill warn";
      topSharePill.textContent = `⏸️ 車隊 ${memberCount} 人（暫停）`;
      topSharePill.className = "pill warn";
      toggleBtn.textContent = "▶️ 恢復分享";
    }

    this.renderMembersList();
    this.renderWaypointsList();
  }

  private renderMembersList(): void {
    if (!this.currentRoom) return;
    const container = this.el("#members-list");
    const rosterStrip = this.el("#roster-strip");
    const room = this.currentRoom;
    this.el("#members-list-heading").textContent = `👥 隊友即時狀態（共 ${room.members.length} 人）`;
    const targetWp =
      room.waypoints.find((w) => w.kind === "destination") ??
      room.waypoints.find((w) => w.kind === "meetup") ??
      room.waypoints[0] ??
      null;

    // Render live floating member chips directly on top of the map (tap to fly to friend!)
    rosterStrip.innerHTML = room.members
      .map((m) => {
        const isSelf = m.deviceId === this.convoyClient.getDeviceId();
        const dot = m.arrived ? "✅" : m.sharing ? "🟢" : "⏸️";
        const spd =
          m.sharing && m.location?.speedKmh !== null && m.location?.speedKmh !== undefined
            ? ` ${Math.round(m.location.speedKmh)}km/h`
            : "";
        return `<button class="roster-chip ${m.sharing ? "" : "paused"}" data-locate-member="${m.deviceId}">${dot} ${m.nickname}${isSelf ? "(我)" : ""}${spd}</button>`;
      })
      .join("");

    rosterStrip.querySelectorAll<HTMLButtonElement>("[data-locate-member]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = room.members.find((u) => u.deviceId === btn.dataset.locateMember);
        if (!target) return;
        if (target.sharing && target.location) {
          this.mapView.flyTo(target.location.lat, target.location.lon, 14.5);
          this.showToast(`📍 已將地圖移動到 ${target.nickname} 的位置`);
        } else {
          this.showToast(`ℹ️ ${target.nickname} 目前尚未開啟定位或已暫停分享`);
        }
      });
    });

    container.innerHTML = room.members
      .map((m) => {
        const isSelf = m.deviceId === this.convoyClient.getDeviceId();
        const speedText =
          m.sharing && m.location?.speedKmh !== null && m.location?.speedKmh !== undefined
            ? `${Math.round(m.location.speedKmh)} km/h`
            : "--";
        const updatedText = m.location ? formatRelativeTime(m.location.updatedAt) : formatRelativeTime(m.lastSeenAt);

        let destInfo = "";
        if (targetWp && m.sharing && m.location) {
          const distM = haversineDistanceM(m.location.lat, m.location.lon, targetWp.lat, targetWp.lon);
          const etaMin = estimateEtaMinutes(distM, m.location.speedKmh);
          destInfo = `<span>距 ${targetWp.name} ${formatDistance(distM)}${etaMin ? `（約 ${etaMin} 分）` : ""}</span>`;
        }

        const presetBadge = m.lastPreset ? `<span style="color:#38bdf8;">「${m.lastPreset.label}」</span>` : "";
        const stateBadge = m.arrived
          ? `<span style="color:#4ade80;">✓ 已到達</span>`
          : m.sharing
          ? `<span style="color:#86efac;">分享中</span>`
          : `<span style="color:#fbbf24;">已暫停分享</span>`;

        return `
          <div class="member-item">
            <div class="member-top">
              <span>${m.nickname}${isSelf ? "（我）" : ""}</span>
              ${stateBadge}
            </div>
            <div class="member-meta">
              <span>車速 ${speedText}</span>
              <span>更新：${updatedText}</span>
              ${destInfo}
              ${presetBadge}
            </div>
          </div>
        `;
      })
      .join("");
  }

  private renderWaypointsList(): void {
    if (!this.currentRoom) return;
    const list = this.el("#waypoints-list");
    if (this.currentRoom.waypoints.length === 0) {
      list.innerHTML = `<div style="color: var(--muted);">尚未設定露營地或集合點</div>`;
      return;
    }
    list.innerHTML = this.currentRoom.waypoints
      .map((w) => {
        const icon = w.kind === "destination" ? "🏕️" : w.kind === "service_area" ? "☕" : "📍";
        return `<div style="display:flex;justify-content:space-between;align-items:center;background:#0f172a;padding:5px 8px;border-radius:6px;">
          <span>${icon} ${w.name}</span>
          <span style="color:var(--muted);font-size:11px;">by ${w.updatedBy}</span>
        </div>`;
      })
      .join("");
  }

  private updateConnectionPill(state: ConnectionState, detail?: string): void {
    const pill = this.el("#pill-ws");
    pill.textContent = detail || state;
    pill.className = "pill";
    if (state === "connected") pill.classList.add("ok");
    else if (state === "reconnecting" || state === "connecting") pill.classList.add("warn");
  }

  private showToast(msg: string): void {
    const box = this.el("#toast-box");
    box.textContent = msg;
    box.classList.remove("hidden");
  }

  destroy(): void {
    if (this.relativeTimeTimer !== null) {
      window.clearInterval(this.relativeTimeTimer);
    }
    this.simulator.stop();
  }
}
