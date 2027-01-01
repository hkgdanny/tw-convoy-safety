import { describe, expect, it } from "vitest";
import { PttAudioPlayer, selectSupportedVoiceMimeType, type AudioLike } from "../core/ptt.js";

function makeFakeAudio(): AudioLike & { paused: boolean; played: boolean } {
  const obj = {
    paused: false,
    played: false,
    onended: null as (() => void) | null,
    onerror: null as (() => void) | null,
    play: async () => {
      obj.played = true;
    },
    pause: () => {
      obj.paused = true;
    },
  };
  return obj;
}

describe("Push-to-Talk (PTT) Codec Selection & Safety-Priority Playback", () => {
  it("prefers cross-platform MP4/AAC when supported and falls back to WebM/Opus", () => {
    expect(selectSupportedVoiceMimeType((m) => m === "audio/mp4;codecs=mp4a.40.2" || m === "audio/webm;codecs=opus")).toBe(
      "audio/mp4;codecs=mp4a.40.2"
    );
    expect(selectSupportedVoiceMimeType((m) => m === "audio/mp4")).toBe("audio/mp4");
    expect(selectSupportedVoiceMimeType((m) => m === "audio/webm;codecs=opus")).toBe("audio/webm;codecs=opus");
  });

  it("immediately interrupts convoy chatter when a speed-camera safety alert fires", () => {
    const created: Array<ReturnType<typeof makeFakeAudio>> = [];
    const states: Array<string | null> = [];
    const player = new PttAudioPlayer(
      (clip) => states.push(clip ? clip.nickname : null),
      () => {
        const a = makeFakeAudio();
        created.push(a);
        return a;
      }
    );

    player.enqueue({
      nickname: "阿明",
      mimeType: "audio/webm",
      audioBase64: "AAAA",
      durationMs: 3000,
      at: 1000,
    });
    expect(player.isPlaying()).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0].played).toBe(true);

    // Speed-camera warning fires -> MUST interrupt convoy voice playback immediately!
    player.interruptForSafetyAlert();
    expect(created[0].paused).toBe(true);
    expect(player.isPlaying()).toBe(false);
    expect(states[states.length - 1]).toBeNull();
  });

  it("respects receive mute toggle while ignoring incoming clips", () => {
    const created: Array<ReturnType<typeof makeFakeAudio>> = [];
    const player = new PttAudioPlayer(undefined, () => {
      const a = makeFakeAudio();
      created.push(a);
      return a;
    });

    player.setReceiveEnabled(false);
    const accepted = player.enqueue({
      nickname: "小花",
      mimeType: "audio/mp4",
      audioBase64: "BBBB",
      durationMs: 2000,
      at: 2000,
    });
    expect(accepted).toBe(false);
    expect(created).toHaveLength(0);
  });
});
