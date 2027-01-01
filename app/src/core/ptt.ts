export interface RecordedVoiceClip {
  mimeType: string;
  audioBase64: string;
  durationMs: number;
}

export interface IncomingVoiceClip {
  nickname: string;
  mimeType: string;
  audioBase64: string;
  durationMs: number;
  at: number;
}

export const PTT_MIN_DURATION_MS = 400;
export const PTT_MAX_DURATION_MS = 15_000;
export const PTT_AUDIO_BITRATE = 24_000;

const PREFERRED_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

export function selectSupportedVoiceMimeType(
  isTypeSupported?: (mime: string) => boolean
): string {
  const checker =
    isTypeSupported ??
    (typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
      ? (m: string) => MediaRecorder.isTypeSupported(m)
      : null);

  if (!checker) return "audio/webm";
  for (const candidate of PREFERRED_MIME_TYPES) {
    try {
      if (checker(candidate)) return candidate;
    } catch {
      // ignore unsupported check errors
    }
  }
  return "audio/mp4";
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const result = String(reader.result || "");
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error("讀取錄音資料失敗"));
    reader.readAsDataURL(blob);
  });
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

/**
 * Push-to-Talk (PTT) microphone recorder:
 *  - Requests mic ONLY while holding the button and immediately releases tracks on release
 *    (avoids locking iPhone Bluetooth into low-quality HFP call mode while driving).
 *  - Auto-stops at 15s to keep clips tiny (~30-45 KB) and highway-friendly.
 *  - Discards accidental taps shorter than 400ms.
 */
export class PttRecorder {
  private mediaStream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private maxTimer: number | null = null;
  private active = false;
  private stopResolver: ((clip: RecordedVoiceClip | null) => void) | null = null;

  isRecording(): boolean {
    return this.active;
  }

  async start(onAutoStop?: (clip: RecordedVoiceClip | null) => void): Promise<void> {
    if (this.active) return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      throw new Error("此瀏覽器不支援麥克風錄音（手機實測請確保透過 HTTPS 開啟）");
    }

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });

    this.mediaStream = stream;
    this.chunks = [];
    const mimeType = selectSupportedVoiceMimeType();

    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        mimeType,
        audioBitsPerSecond: PTT_AUDIO_BITRATE,
      });
    } catch {
      recorder = new MediaRecorder(stream);
    }

    this.recorder = recorder;
    this.startedAt = Date.now();
    this.active = true;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    recorder.onstop = () => {
      void this.finalizeRecording(onAutoStop);
    };

    recorder.start(250);
    this.maxTimer = window.setTimeout(() => {
      if (this.active) {
        void this.stop();
      }
    }, PTT_MAX_DURATION_MS);
  }

  stop(): Promise<RecordedVoiceClip | null> {
    if (!this.active || !this.recorder) {
      return Promise.resolve(null);
    }
    this.active = false;
    if (this.maxTimer !== null) {
      window.clearTimeout(this.maxTimer);
      this.maxTimer = null;
    }

    return new Promise((resolve) => {
      this.stopResolver = resolve;
      try {
        if (this.recorder && this.recorder.state !== "inactive") {
          this.recorder.stop();
        } else {
          void this.finalizeRecording();
        }
      } catch {
        this.releaseMic();
        resolve(null);
      }
    });
  }

  private async finalizeRecording(onAutoStop?: (clip: RecordedVoiceClip | null) => void): Promise<void> {
    const durationMs = Math.max(0, Date.now() - this.startedAt);
    const mimeType = this.recorder?.mimeType || selectSupportedVoiceMimeType();
    const chunks = this.chunks.slice();
    this.chunks = [];
    this.recorder = null;
    this.releaseMic();

    let clip: RecordedVoiceClip | null = null;
    if (durationMs >= PTT_MIN_DURATION_MS && chunks.length > 0) {
      const blob = new Blob(chunks, { type: mimeType });
      if (blob.size > 0) {
        const audioBase64 = await blobToBase64(blob);
        clip = { mimeType, audioBase64, durationMs };
      }
    }

    if (this.stopResolver) {
      const res = this.stopResolver;
      this.stopResolver = null;
      res(clip);
    } else if (onAutoStop) {
      onAutoStop(clip);
    }
  }

  private releaseMic(): void {
    if (this.mediaStream) {
      for (const track of this.mediaStream.getTracks()) {
        track.stop();
      }
      this.mediaStream = null;
    }
  }
}

export interface AudioLike {
  play(): Promise<void>;
  pause(): void;
  onended: (() => void) | null;
  onerror: (() => void) | null;
}

/**
 * Sequential Push-to-Talk playback queue with HARD safety priority:
 *  - Speed-camera alerts can immediately interrupt/stop incoming chatter
 *  - Users can mute convoy PTT reception while keeping speed-camera voice alerts active
 */
export class PttAudioPlayer {
  private receiveEnabled = true;
  private queue: IncomingVoiceClip[] = [];
  private currentAudio: AudioLike | null = null;
  private currentUrl: string | null = null;
  private playing = false;

  constructor(
    private readonly onPlayingStateChange?: (playingClip: IncomingVoiceClip | null) => void,
    private readonly audioFactory?: (url: string) => AudioLike
  ) {}

  isReceiveEnabled(): boolean {
    return this.receiveEnabled;
  }

  setReceiveEnabled(enabled: boolean): void {
    this.receiveEnabled = enabled;
    if (!enabled) {
      this.stopAndClear();
    }
  }

  isPlaying(): boolean {
    return this.playing;
  }

  enqueue(clip: IncomingVoiceClip): boolean {
    if (!this.receiveEnabled) return false;
    // Cap queue to latest 5 clips to avoid stale chatter buildup
    if (this.queue.length >= 5) {
      this.queue.shift();
    }
    this.queue.push(clip);
    if (!this.playing) {
      this.playNext();
    }
    return true;
  }

  /**
   * Safety hard rule: speed-camera voice warnings ALWAYS take priority over convoy chatter.
   * Immediately interrupts active playback so the driver hears the speed limit warning clearly.
   */
  interruptForSafetyAlert(): void {
    this.stopCurrent();
  }

  stopAndClear(): void {
    this.queue = [];
    this.stopCurrent();
  }

  private stopCurrent(): void {
    if (this.currentAudio) {
      try {
        this.currentAudio.pause();
      } catch {
        // ignore
      }
      this.currentAudio = null;
    }
    if (this.currentUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      URL.revokeObjectURL(this.currentUrl);
      this.currentUrl = null;
    }
    if (this.playing) {
      this.playing = false;
      this.onPlayingStateChange?.(null);
    }
  }

  private playNext(): void {
    const next = this.queue.shift();
    if (!next || !this.receiveEnabled) {
      this.playing = false;
      this.onPlayingStateChange?.(null);
      return;
    }

    this.playing = true;
    this.onPlayingStateChange?.(next);

    try {
      let url = "";
      if (!this.audioFactory) {
        const blob = base64ToBlob(next.audioBase64, next.mimeType);
        url = URL.createObjectURL(blob);
        this.currentUrl = url;
      }

      const audio: AudioLike = this.audioFactory
        ? this.audioFactory(url)
        : (new Audio(url) as unknown as AudioLike);
      this.currentAudio = audio;

      const finish = () => {
        this.stopCurrent();
        if (this.queue.length > 0 && this.receiveEnabled) {
          this.playNext();
        }
      };

      audio.onended = finish;
      audio.onerror = finish;
      void audio.play().catch(finish);
    } catch {
      this.stopCurrent();
      if (this.queue.length > 0 && this.receiveEnabled) {
        this.playNext();
      }
    }
  }
}
