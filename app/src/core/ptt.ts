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

export const PTT_MIN_DURATION_MS = 350;
export const PTT_MAX_DURATION_MS = 15_000;
export const PTT_AUDIO_BITRATE = 32_000;

/**
 * Prefer MP4/AAC FIRST because it plays natively on BOTH iPhone Safari AND Android Chrome
 * (whereas Android WebM/Opus fails to play on iPhone Safari).
 */
const PREFERRED_MIME_TYPES = [
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/webm;codecs=opus",
  "audio/webm",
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

  if (!checker) return "audio/mp4";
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

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const bytes = base64ToUint8Array(base64);
  return new Blob([bytes.buffer as ArrayBuffer], { type: mimeType });
}

/**
 * Push-to-Talk (PTT) microphone recorder hardened for iOS Safari & Android Chrome:
 *  - Handles release-during-permission/init cleanly via `starting` + `cancelRequested`
 *  - Calls `recorder.start()` WITHOUT a timeslice so iOS Safari writes a valid MP4 container
 *  - Releases microphone tracks immediately on stop so iPhone exits HFP call mode right away
 *  - Auto-stops at 15s and discards accidental taps < 350ms
 */
export class PttRecorder {
  private mediaStream: MediaStream | null = null;
  private recorder: MediaRecorder | null = null;
  private chunks: Blob[] = [];
  private startedAt = 0;
  private maxTimer: number | null = null;
  private active = false;
  private starting = false;
  private cancelRequested = false;
  private chosenMime = "audio/mp4";
  private stopResolver: ((clip: RecordedVoiceClip | null) => void) | null = null;

  isRecording(): boolean {
    return this.active || this.starting;
  }

  async start(onAutoStop?: (clip: RecordedVoiceClip | null) => void): Promise<void> {
    if (this.active || this.starting) return;
    if (
      typeof navigator === "undefined" ||
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined"
    ) {
      throw new Error("此瀏覽器不支援麥克風錄音（手機請透過 HTTPS 開啟）");
    }

    this.starting = true;
    this.cancelRequested = false;

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (err) {
      this.starting = false;
      throw err;
    }

    // If user already released finger while waiting for mic init/permission, abort cleanly!
    if (this.cancelRequested) {
      this.starting = false;
      for (const track of stream.getTracks()) track.stop();
      if (this.stopResolver) {
        const res = this.stopResolver;
        this.stopResolver = null;
        res(null);
      }
      return;
    }

    this.mediaStream = stream;
    this.chunks = [];
    this.chosenMime = selectSupportedVoiceMimeType();

    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        mimeType: this.chosenMime,
        audioBitsPerSecond: PTT_AUDIO_BITRATE,
      });
    } catch {
      recorder = new MediaRecorder(stream);
    }

    this.recorder = recorder;
    this.startedAt = Date.now();
    this.starting = false;
    this.active = true;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    recorder.onstop = () => {
      void this.finalizeRecording(onAutoStop);
    };

    // IMPORTANT: Do NOT pass timeslice to start(); iOS Safari produces broken MP4 chunks when sliced.
    recorder.start();
    this.maxTimer = window.setTimeout(() => {
      if (this.active) {
        void this.stop();
      }
    }, PTT_MAX_DURATION_MS);
  }

  stop(): Promise<RecordedVoiceClip | null> {
    if (this.starting) {
      this.cancelRequested = true;
      return new Promise((resolve) => {
        this.stopResolver = resolve;
      });
    }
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
    const rawMime = (this.recorder?.mimeType || this.chosenMime || "audio/mp4").trim();
    const mimeType = rawMime === "" ? "audio/mp4" : rawMime;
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
  src?: string;
  play(): Promise<void>;
  pause(): void;
  onended: (() => void) | null;
  onerror: (() => void) | null;
}

/**
 * Sequential Push-to-Talk playback queue hardened for iOS Safari autoplay & safety priority:
 *  - `unlockAudio()` unlocks both a shared AudioContext and a reusable <audio> element inside user tap
 *  - Plays incoming clips via unlocked AudioContext first, falling back to the reusable <audio> element
 *  - Calls `onPlaybackBlocked` if browser still requires a tap so no voice message is silently lost
 *  - `interruptForSafetyAlert()` immediately stops chatter whenever a speed-camera alert fires
 */
export class PttAudioPlayer {
  private receiveEnabled = true;
  private queue: IncomingVoiceClip[] = [];
  private currentAudio: AudioLike | null = null;
  private currentSource: AudioBufferSourceNode | null = null;
  private currentUrl: string | null = null;
  private playing = false;
  private audioCtx: AudioContext | null = null;
  private sharedAudioEl: HTMLAudioElement | null = null;
  private lastBlockedClip: IncomingVoiceClip | null = null;

  constructor(
    private readonly onPlayingStateChange?: (playingClip: IncomingVoiceClip | null) => void,
    private readonly audioFactory?: (url: string) => AudioLike,
    private readonly onPlaybackBlocked?: (clip: IncomingVoiceClip) => void
  ) {}

  /** Call inside any user tap gesture (Start Driving / Join Group / PTT press) to unlock iOS Safari audio. */
  unlockAudio(): void {
    if (typeof window === "undefined") return;
    try {
      const AudioCtxCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtxCtor) {
        if (!this.audioCtx) {
          this.audioCtx = new AudioCtxCtor();
        }
        if (this.audioCtx.state === "suspended") {
          void this.audioCtx.resume();
        }
        // Play a 1-sample silent buffer to firmly unlock iOS WebAudio hardware
        const buf = this.audioCtx.createBuffer(1, 1, 22050);
        const src = this.audioCtx.createBufferSource();
        src.buffer = buf;
        src.connect(this.audioCtx.destination);
        src.start(0);
      }
    } catch {
      // ignore AudioContext unlock failure
    }

    try {
      if (!this.sharedAudioEl && typeof Audio !== "undefined") {
        const el = new Audio();
        el.setAttribute("playsinline", "true");
        el.preload = "auto";
        // Tiny valid silent WAV data URI to unlock HTMLAudioElement on iOS
        el.src =
          "data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA";
        void el.play().then(() => el.pause()).catch(() => undefined);
        this.sharedAudioEl = el;
      }
    } catch {
      // ignore HTMLAudio unlock failure
    }
  }

  replayLastBlocked(): void {
    if (!this.lastBlockedClip) return;
    const clip = this.lastBlockedClip;
    this.lastBlockedClip = null;
    this.unlockAudio();
    this.enqueue(clip);
  }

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
    if (this.queue.length >= 5) {
      this.queue.shift();
    }
    this.queue.push(clip);
    if (!this.playing) {
      void this.playNext();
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
    if (this.currentSource) {
      try {
        this.currentSource.onended = null;
        this.currentSource.stop();
      } catch {
        // ignore
      }
      this.currentSource = null;
    }
    if (this.currentAudio) {
      try {
        this.currentAudio.onended = null;
        this.currentAudio.onerror = null;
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

  private async playNext(): Promise<void> {
    const next = this.queue.shift();
    if (!next || !this.receiveEnabled) {
      this.playing = false;
      this.onPlayingStateChange?.(null);
      return;
    }

    this.playing = true;
    this.onPlayingStateChange?.(next);

    const finish = () => {
      this.stopCurrent();
      if (this.queue.length > 0 && this.receiveEnabled) {
        void this.playNext();
      }
    };

    // Custom factory path (used in unit tests)
    if (this.audioFactory) {
      const audio = this.audioFactory("");
      this.currentAudio = audio;
      audio.onended = finish;
      audio.onerror = finish;
      try {
        await audio.play();
      } catch {
        finish();
      }
      return;
    }

    // Path 1: Unlocked Web Audio API (most reliable on iOS Safari once unlocked!)
    if (this.audioCtx) {
      try {
        if (this.audioCtx.state === "suspended") {
          await this.audioCtx.resume();
        }
        const bytes = base64ToUint8Array(next.audioBase64);
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const decoded = await this.audioCtx.decodeAudioData(arrayBuf as ArrayBuffer);
        if (!this.playing) return; // interrupted while decoding
        const source = this.audioCtx.createBufferSource();
        source.buffer = decoded;
        source.connect(this.audioCtx.destination);
        this.currentSource = source;
        source.onended = finish;
        source.start(0);
        return;
      } catch {
        // Fall through to HTMLAudioElement fallback
      }
    }

    // Path 2: Reusable unlocked HTMLAudioElement fallback
    try {
      const blob = base64ToBlob(next.audioBase64, next.mimeType);
      const url = URL.createObjectURL(blob);
      this.currentUrl = url;
      const el = this.sharedAudioEl ?? new Audio();
      el.setAttribute("playsinline", "true");
      el.src = url;
      this.currentAudio = el as unknown as AudioLike;
      el.onended = finish;
      el.onerror = finish;
      await el.play();
    } catch {
      this.lastBlockedClip = next;
      this.onPlaybackBlocked?.(next);
      finish();
    }
  }
}
