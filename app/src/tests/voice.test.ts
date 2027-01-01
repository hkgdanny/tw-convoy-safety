import { describe, expect, it } from "vitest";
import { selectMandarinVoice } from "../core/voice.js";

describe("Taiwanese Mandarin (zh-TW) Voice Selection", () => {
  it("always selects zh-TW Mandarin over zh-HK Cantonese on iOS/desktop voice lists", () => {
    const iosVoices = [
      { name: "Sin-ji", lang: "zh-HK" },
      { name: "Ting-Ting", lang: "zh-CN" },
      { name: "Mei-Jia", lang: "zh-TW" },
    ];
    const picked = selectMandarinVoice(iosVoices);
    expect(picked?.name).toBe("Mei-Jia");
    expect(picked?.lang).toBe("zh-TW");
  });

  it("never selects Cantonese (zh-HK) when only Cantonese and Mandarin CN exist", () => {
    const voices = [
      { name: "Sin-ji", lang: "zh-HK" },
      { name: "Ting-Ting", lang: "zh-CN" },
    ];
    const picked = selectMandarinVoice(voices);
    expect(picked?.lang).toBe("zh-CN");
  });
});
