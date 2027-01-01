export interface SpeechVoiceLike {
  name: string;
  lang: string;
}

function normalizeLang(lang: string): string {
  return (lang || "").replace(/_/g, "-").toLowerCase().trim();
}

function isCantoneseVoice(v: SpeechVoiceLike): boolean {
  const l = normalizeLang(v.lang);
  return (
    l.includes("-hk") ||
    l.startsWith("yue") ||
    /sin-?ji|善怡|cantonese|粵語|廣東話|hong\s*kong|香港/i.test(v.name)
  );
}

/**
 * Explicitly pick a Taiwanese Mandarin (zh-TW / zh-Hant-TW / Meijia) voice so iPhones
 * set to Hong Kong / Cantonese locale still speak in Taiwanese Mandarin.
 */
export function selectMandarinVoice<T extends SpeechVoiceLike>(voices: readonly T[]): T | null {
  if (!voices || voices.length === 0) return null;

  const nonCantonese = voices.filter((v) => !isCantoneseVoice(v));

  // 1. Prefer explicit Taiwan Mandarin voices (zh-TW, zh-Hant-TW, cmn-Hant-TW, or Taiwan voice names)
  const twVoices = nonCantonese.filter((v) => {
    const l = normalizeLang(v.lang);
    return (
      l === "zh-tw" ||
      l.startsWith("zh-tw-") ||
      l.includes("-tw") ||
      /mei-?jia|美佳|yu-?shu|taiwan|台灣|臺灣|國語/i.test(v.name)
    );
  });
  if (twVoices.length > 0) {
    const preferred = twVoices.find((v) => /mei-?jia|美佳|google|國語/i.test(v.name));
    return preferred ?? twVoices[0];
  }

  // 2. Fallback to Mandarin (zh-CN / zh-Hans / cmn), never Cantonese
  const mandarinFallback = nonCantonese.find((v) => {
    const l = normalizeLang(v.lang);
    return (
      l.startsWith("zh-cn") ||
      l.startsWith("zh-hans") ||
      l.startsWith("cmn") ||
      l === "zh" ||
      /ting-?ting|婷婷|putonghua|mandarin/i.test(v.name)
    );
  });
  return mandarinFallback ?? null;
}

export class VoiceAlertController {
  private enabled = true;
  private unlocked = false;
  private cachedVoices: SpeechSynthesisVoice[] = [];

  constructor() {
    this.preloadVoices();
  }

  /** Preload voices early on page mount so iOS Safari populates the list before user tap. */
  preloadVoices(): void {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const refresh = () => {
      const list = window.speechSynthesis.getVoices();
      if (list && list.length > 0) {
        this.cachedVoices = list;
      }
    };
    refresh();
    try {
      window.speechSynthesis.addEventListener("voiceschanged", refresh);
    } catch {
      window.speechSynthesis.onvoiceschanged = refresh;
    }
  }

  private resolveCurrentVoices(): SpeechSynthesisVoice[] {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
    const live = window.speechSynthesis.getVoices();
    if (live && live.length > 0) {
      this.cachedVoices = live;
    }
    return this.cachedVoices;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  isUnlocked(): boolean {
    return this.unlocked;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    if (!on && typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  }

  /**
   * Must be called inside a user click gesture (e.g. "開始駕駛／啟用提醒")
   * to unlock mobile browser audio/speech synthesis in Taiwanese Mandarin (zh-TW).
   */
  unlockWithTestPhrase(): { supported: boolean; message: string } {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return { supported: false, message: "此瀏覽器不支援語音播報，將以視覺警示為主" };
    }
    const voices = this.resolveCurrentVoices();
    const picked = selectMandarinVoice(voices);
    this.unlocked = true;
    if (this.enabled) {
      this.speak("行車安全提醒已啟用，祝您旅途平安", true);
    }
    if (picked) {
      return {
        supported: true,
        message: `國語語音已啟用（${picked.name} / ${picked.lang}）`,
      };
    }
    return {
      supported: true,
      message:
        "語音已啟用（若仍是粵語，請到 iPhone 設定 → 輔助使用 → 語音內容 → 聲音 → 中文（台灣）下載「美佳」）",
    };
  }

  speak(text: string, priority: boolean = false): void {
    if (!this.enabled) return;
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    try {
      if (priority) {
        window.speechSynthesis.cancel();
      }
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = "zh-TW";
      const mandarinVoice = selectMandarinVoice(this.resolveCurrentVoices());
      if (mandarinVoice) {
        utter.voice = mandarinVoice;
        utter.lang = mandarinVoice.lang;
      }
      utter.rate = 1.05;
      utter.volume = 1.0;
      window.speechSynthesis.speak(utter);
    } catch {
      // Never crash driving HUD if TTS throws
    }
  }
}
