interface WakeLockSentinelLike {
  released: boolean;
  release(): Promise<void>;
  addEventListener?(event: string, listener: () => void): void;
}

export interface WakeLockStatus {
  supported: boolean;
  active: boolean;
  message: string;
}

export class ScreenWakeLockManager {
  private sentinel: WakeLockSentinelLike | null = null;
  private desired = false;

  constructor() {
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible" && this.desired) {
          void this.request();
        }
      });
    }
  }

  async request(): Promise<WakeLockStatus> {
    this.desired = true;
    const nav = typeof navigator !== "undefined" ? (navigator as unknown as { wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> } }) : null;
    if (!nav?.wakeLock) {
      return {
        supported: false,
        active: false,
        message: "此瀏覽器不支援自動防熄屏，請手動將手機螢幕設為常亮",
      };
    }

    try {
      this.sentinel = await nav.wakeLock.request("screen");
      this.sentinel.addEventListener?.("release", () => {
        this.sentinel = null;
      });
      return {
        supported: true,
        active: true,
        message: "已啟用螢幕常亮（Screen Wake Lock）",
      };
    } catch {
      return {
        supported: true,
        active: false,
        message: "無法啟用自動防熄屏（可能處於省電模式），請手動設定螢幕常亮",
      };
    }
  }

  async release(): Promise<void> {
    this.desired = false;
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch {
        // ignore
      }
      this.sentinel = null;
    }
  }
}
