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
   * to unlock mobile browser audio/speech synthesis.
   */
  unlockWithTestPhrase(): { supported: boolean; message: string } {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) {
      return { supported: false, message: "此瀏覽器不支援語音合成，將以視覺警示為主" };
    }
    this.unlocked = true;
    if (this.enabled) {
      this.speak("行車安全提醒已啟用，請注意道路速限", true);
    }
    return { supported: true, message: "語音警報已解鎖並啟用" };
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
      utter.rate = 1.08;
      utter.volume = 1.0;
      window.speechSynthesis.speak(utter);
    } catch {
      // Never crash driving HUD if TTS throws
    }
  }
}
