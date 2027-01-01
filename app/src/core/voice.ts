export interface SpeechVoiceLike {
  name: string;
  lang: string;
}

/**
 * Explicitly pick a Taiwanese Mandarin (zh-TW) voice so devices configured
 * with Cantonese (zh-HK) system locale still speak in Taiwanese Mandarin.
 */
export function selectMandarinVoice<T extends SpeechVoiceLike>(voices: readonly T[]): T | null {
  if (!voices || voices.length === 0) return null;

  const norm = (v: T) => v.lang.replace("_", "-").toLowerCase();

  // 1. Prefer explicit Taiwan Mandarin (zh-TW) voices (e.g. Mei-Jia / Google 國語（臺灣）)
  const twVoices = voices.filter((v) => norm(v) === "zh-tw" || norm(v).startsWith("zh-tw-"));
  if (twVoices.length > 0) {
    const preferred = twVoices.find((v) => /mei-?jia|美佳|google|台灣|臺灣|國語/i.test(v.name));
    return preferred ?? twVoices[0];
  }

  // 2. Fallback to Mandarin (zh-CN / cmn), explicitly excluding Cantonese (zh-HK / yue)
  const mandarinFallback = voices.find((v) => {
    const l = norm(v);
    if (l.startsWith("zh-hk") || l.includes("yue") || /cantonese|粵語|廣東話|sin-?ji/i.test(v.name)) {
      return false;
    }
    return l.startsWith("zh-cn") || l.startsWith("cmn") || l === "zh";
  });
  return mandarinFallback ?? null;
}

export class VoiceAlertController {
  private enabled = true;
  private unlocked = false;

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
    // Warm up voice list on Safari/Chrome
    window.speechSynthesis.getVoices();
    this.unlocked = true;
    if (this.enabled) {
      this.speak("行車安全提醒已啟用，祝您旅途平安", true);
    }
    return { supported: true, message: "國語語音提醒已解鎖並啟用" };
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
      const voices = window.speechSynthesis.getVoices();
      const mandarinVoice = selectMandarinVoice(voices);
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
