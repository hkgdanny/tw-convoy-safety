import { describe, expect, it } from "vitest";
import { selectMandarinVoice } from "../core/voice.js";

describe("Taiwanese Mandarin (zh-TW) Voice Selection", () => {
  it("always selects zh-TW / zh-Hant-TW Meijia over zh-HK Cantonese on iOS", () => {
    const iosVoices = [
      { name: "Sinji", lang: "zh-HK" },
      { name: "Tingting", lang: "zh-CN" },
      { name: "Meijia", lang: "zh-TW" },
    ];
    const picked = selectMandarinVoice(iosVoices);
    expect(picked?.name).toBe("Meijia");
    expect(picked?.lang).toBe("zh-TW");

    const hantTwVoices = [
      { name: "Sin-ji", lang: "zh-Hant-HK" },
      { name: "Shelley (Chinese (Taiwan))", lang: "zh-Hant-TW" },
    ];
    const picked2 = selectMandarinVoice(hantTwVoices);
    expect(picked2?.lang).toBe("zh-Hant-TW");
  });

  it("never selects Cantonese (zh-HK / yue) when only Cantonese and Mandarin CN exist", () => {
    const voices = [
      { name: "Sin-ji", lang: "zh-HK" },
      { name: "Tingting", lang: "zh-CN" },
    ];
    const picked = selectMandarinVoice(voices);
    expect(picked?.lang).toBe("zh-CN");
  });

  it("returns null rather than picking Cantonese if only Cantonese is present", () => {
    const onlyCantonese = [{ name: "Sinji", lang: "zh-HK" }];
    expect(selectMandarinVoice(onlyCantonese)).toBeNull();
  });
});
