import { authApi } from "../api";
import type { Track } from "../types";
import { playRecorder } from "./plays";
import { type QueueItem, queue } from "./queue";
import { settings } from "./settings";

interface AudioEvent {
  duration: number;
  currentTime: number;
  progressPercentage: number;
  isPlaying: boolean;
  isBuffering?: boolean;
}

interface AudioTrack extends Track {
  queueIndex: number;
  transcode?: boolean;
}

type AudioEventName = "timeupdate" | "ended" | "buffering";
type AudioEventHandler = (event: AudioEvent) => void;

// These are events where the buffering state might have changed
// and we want to emit our own buffering event.
const BUFFERING_EVENTS = [
  "loadstart",
  "waiting",
  "playing",
  "canplay",
  "play",
  "pause",
  "error",
];
type AudioEventUnsubscriber = () => void;

// Naming is hard. But this defines the amount of seconds before
// we start the prefetch for the next audio track.
const PREFETCH_NEXT_AFTER = 10;

export class AudioService {
  #audioRef: HTMLAudioElement;
  #eventListeners: Map<AudioEventName, Set<AudioEventHandler>> = new Map();
  #currentTrack?: AudioTrack;
  #playToken?: string;
  #playTokenFetchedAt?: Date;
  #playTokenMaxAge: number = 1800 * 1000;
  #endedTimer?: ReturnType<typeof setTimeout>;
  #startingPlayback = false;

  // this contains information needed to determine if/when and which track
  // we should ask the service worker to prefetch.
  #prefetch: {
    queueItem?: QueueItem;
    listened: number;
    lastTime: number;
    url?: string;
  } = { listened: 0, lastTime: 0 };

  // The audio service subscribes to the queue to know which track to
  // prefetch next. On destroy it should also unsubscribe.
  #queueUnsubscribe: () => void;

  constructor() {
    this.#audioRef = new Audio();
    this.#audioRef.preload = "auto";
    this.#audioRef.addEventListener("timeupdate", this.#emitStateChange);
    this.#audioRef.addEventListener("ended", this.#emitStateChange);
    this.#audioRef.addEventListener("play", this.#emitStateChange);
    this.#audioRef.addEventListener("pause", this.#emitStateChange);
    this.#audioRef.addEventListener("play", this.#handlePlayEvent);
    this.#audioRef.addEventListener("pause", this.#handlePauseEvent);
    for (const name of BUFFERING_EVENTS) {
      this.#audioRef.addEventListener(name, this.#emitBuffering);
    }

    this.#refreshPlayToken();
    this.#queueUnsubscribe = queue.subscribe(this.#handleQueueChange);

    // Plays that could not be sent before, e.g. while offline.
    playRecorder.flush();
  }

  destroy() {
    this.stop();
    this.#eventListeners = new Map();
    this.#queueUnsubscribe();

    this.#audioRef.removeEventListener("timeupdate", this.#emitStateChange);
    this.#audioRef.removeEventListener("ended", this.#emitStateChange);
    this.#audioRef.removeEventListener("play", this.#emitStateChange);
    this.#audioRef.removeEventListener("pause", this.#emitStateChange);
    this.#audioRef.removeEventListener("play", this.#handlePlayEvent);
    this.#audioRef.removeEventListener("pause", this.#handlePauseEvent);
    for (const name of BUFFERING_EVENTS) {
      this.#audioRef.removeEventListener(name, this.#emitBuffering);
    }
    this.#audioRef.onerror = null;
    this.#audioRef.src = "";
  }

  stop() {
    this.#startingPlayback = false;
    this.#currentTrack = undefined;
    playRecorder.stop();
    clearTimeout(this.#endedTimer);
    this.#audioRef.pause();
  }

  on(
    name: AudioEventName,
    callback: AudioEventHandler,
  ): AudioEventUnsubscriber {
    const currentHandlers = this.#eventListeners.get(name) || new Set();
    currentHandlers.add(callback);
    this.#eventListeners.set(name, currentHandlers);

    return () => {
      const currentHandlers = this.#eventListeners.get(name) || new Set();
      currentHandlers.delete(callback);
      this.#eventListeners.set(name, currentHandlers);
    };
  }

  async play(audioTrack: AudioTrack) {
    await this.#refreshPlayToken();

    this.#log("play", audioTrack.id);

    const isCurrentTrack =
      this.#currentTrack?.id === audioTrack.id &&
      this.#currentTrack?.queueIndex === audioTrack.queueIndex;

    // Playing a track again from the start counts as a new play.
    playRecorder.start(audioTrack);

    if (isCurrentTrack) {
      this.scrubTo(0, true);
      return;
    }

    this.#currentTrack = audioTrack;
    this.#setSource(audioTrack);

    this.#audioRef.volume = 1;

    if (this.#audioRef.readyState >= 3) {
      this.#audioRef.play().catch((err) => console.warn("blocked:", err.name));
    } else {
      this.#startingPlayback = true;
      this.#emitBuffering();
      const canPlay = () => {
        this.#startingPlayback = false;
        this.#audioRef
          .play()
          .catch((err) => console.warn("blocked:", err.name));
        this.#audioRef.removeEventListener("canplay", canPlay);
        this.#audioRef.onerror = null;
      };
      this.#audioRef.addEventListener("canplay", canPlay);
    }
  }

  resume() {
    this.#audioRef.play().catch((err) => console.warn("blocked:", err.name));
  }

  pause() {
    this.#startingPlayback = false;
    this.#audioRef.pause();
    this.#emitBuffering();
  }

  scrubTo(updatedTime: number, forcePlay: boolean = false) {
    const duration = this.#duration();
    this.#audioRef.currentTime = Math.max(0, Math.min(updatedTime, duration));

    this.#monitorEnded();

    if (forcePlay === true) this.resume();
  }

  get isPlaying() {
    return !this.#audioRef.paused && !this.#audioRef.ended;
  }

  #sources(track: Track, transcode: boolean = false): string[] {
    const originalUrl = `${track.streamUrl}?transcode=0&token=${this.#playToken}`;
    const transcodeUrl = `${track.streamUrl}?transcode=1&token=${this.#playToken}`;
    const transcodePreset = settings.transcodingPreset.get();

    if (transcode === true) {
      return [transcodeUrl];
    } else if (transcodePreset) {
      return [
        `${transcodeUrl}&preset=${encodeURIComponent(transcodePreset)}`,
        originalUrl,
        transcodeUrl,
      ];
    }

    // Play original file, or default transcode if that fails (e.g. unsupported audio)
    return [originalUrl, transcodeUrl];
  }

  #handleQueueChange = () => {
    // If the queue item changed we can reset our prefetch data.
    const { currentItem } = queue.get();
    if (currentItem !== this.#prefetch.queueItem) {
      this.#prefetch = { queueItem: currentItem, listened: 0, lastTime: 0 };
    }

    this.#maybePrefetchNextTrack();
  };

  #maybePrefetchNextTrack() {
    // We only want to prefetch if it played at least x amount of time
    // and there actually is a next track to prefetch.
    if (this.#prefetch.listened < PREFETCH_NEXT_AFTER) return;
    const next = queue.getNextTrack();
    if (!next) return;

    // Ask the service worker to prefetch the next track
    const url = this.#sources(next)[0];
    if (url === this.#prefetch.url) return;
    this.#prefetch.url = url;
    navigator.serviceWorker?.controller?.postMessage({
      type: "PREFETCH_TRACK",
      url,
    });
  }

  #setSource(audioTrack: AudioTrack) {
    const sources = this.#sources(audioTrack, audioTrack.transcode);

    this.#audioRef.src = sources[0];
    this.#audioRef.load();

    if (sources.length === 1) return;

    let sourceIndex = 0;
    const nextSource = () => {
      // MEDIA_ERR_ABORTED || MEDIA_ERR_NETWORK
      if (
        this.#audioRef.error?.code === 1 ||
        this.#audioRef.error?.code === 12
      ) {
        this.#audioRef.onerror = null;
        this.#log("audio aborted");
        return;
      }

      if (sourceIndex >= sources.length) {
        this.#audioRef.onerror = null;
        this.#log("no sources left");
        return;
      }

      this.#audioRef.src = sources[++sourceIndex];
      this.#audioRef.load();
    };

    this.#audioRef.onerror = nextSource;
  }

  #duration(): number {
    // We will trust the library duration over the audio stream, because the
    // transcoded streams don't always let us know the correct duration.
    const known = this.#currentTrack?.duration ?? 0;
    if (known > 0) return known;
    const streamDuration = this.#audioRef.duration;
    return Number.isFinite(streamDuration) && streamDuration > 0
      ? streamDuration
      : 0;
  }

  // In some scenarios (mostly related to live transcoding) the ended event
  // was not triggered properly. This is why we also add a monitor to force
  // "end" it when it should have ended.
  #monitorEnded() {
    clearTimeout(this.#endedTimer);
    this.#endedTimer = undefined;

    const trackId = this.#currentTrack?.id;
    const queueIndex = this.#currentTrack?.queueIndex;

    const startMonitor = () => {
      if (
        this.#currentTrack?.id !== trackId ||
        this.#currentTrack?.queueIndex !== queueIndex
      ) {
        return;
      }

      const duration = this.#duration();
      if (duration <= 0) return;

      const remaining = (duration - this.#audioRef.currentTime) * 1000;
      if (remaining <= 0) return;

      clearTimeout(this.#endedTimer);
      this.#endedTimer = setTimeout(() => {
        if (
          this.#currentTrack?.id !== trackId ||
          this.#currentTrack?.queueIndex !== queueIndex
        ) {
          return;
        }
        this.#log("monitoring ended");
        this.#endedTimer = undefined;
        this.#emitEnded();
      }, remaining + 500);

      this.#log("started monitoring for ended", {
        trackId,
        remaining: remaining + 500,
      });
    };

    if (this.#audioRef.readyState >= 1) {
      startMonitor();
    } else {
      const onMetadata = () => {
        this.#audioRef.removeEventListener("loadedmetadata", onMetadata);
        startMonitor();
      };
      this.#audioRef.addEventListener("loadedmetadata", onMetadata);
    }
  }

  #handlePlayEvent = () => {
    this.#log("play event", { currentTrackId: this.#currentTrack?.id });
    this.#monitorEnded();
  };

  #handlePauseEvent = () => {
    this.#log("pause event");
    clearTimeout(this.#endedTimer);
    this.#endedTimer = undefined;
  };

  // We only emit this event when trying to play a new track
  #emitBuffering = () => {
    const wantsToPlay = this.#startingPlayback || !this.#audioRef.paused;
    this.#emit("buffering", {
      currentTime: this.#audioRef.currentTime,
      duration: this.#duration(),
      progressPercentage: 0,
      isPlaying: !this.#audioRef.paused && !this.#audioRef.ended,
      isBuffering: wantsToPlay && this.#audioRef.readyState < 3,
    });
  };

  #emitStateChange = (event: Event) => {
    if (this.#audioRef.readyState < 3) return;

    const duration = this.#duration();

    let progressPercentage = (this.#audioRef.currentTime / duration) * 100;
    if (Number.isNaN(progressPercentage)) progressPercentage = 0;

    const audioEvent: AudioEvent = {
      currentTime: this.#audioRef.currentTime,
      duration,
      progressPercentage,
      isPlaying: !this.#audioRef.paused && !this.#audioRef.ended,
    };

    this.#emit("timeupdate", audioEvent);

    // update prefetch information and see if it's time to prefetch
    const delta = audioEvent.currentTime - this.#prefetch.lastTime;
    this.#prefetch.lastTime = audioEvent.currentTime;
    if (audioEvent.isPlaying && delta > 0 && delta < 5) {
      this.#prefetch.listened += delta;
    }
    this.#maybePrefetchNextTrack();

    playRecorder.progress(
      audioEvent.currentTime,
      audioEvent.isPlaying,
      audioEvent.duration,
    );

    if (event.type === "ended") {
      this.#log("event ended");
      clearTimeout(this.#endedTimer);
      this.#emitEnded();
    }
  };

  #emitEnded() {
    const duration = this.#duration();
    const currentTime = this.#audioRef.currentTime || 0;
    let progressPercentage = duration > 0 ? (currentTime / duration) * 100 : 0;
    if (Number.isNaN(progressPercentage)) progressPercentage = 0;

    this.#emit("ended", {
      duration,
      currentTime,
      progressPercentage,
      isPlaying: !this.#audioRef.paused && !this.#audioRef.ended,
    });
  }

  #emit(name: AudioEventName, event: AudioEvent) {
    const listeners = this.#eventListeners.get(name) || new Set();
    listeners.forEach((listener) => {
      listener(event);
    });
  }

  async #refreshPlayToken() {
    let needsRefresh = !this.#playToken;
    if (!needsRefresh && this.#playTokenFetchedAt) {
      needsRefresh =
        Date.now() - this.#playTokenFetchedAt.getTime() > this.#playTokenMaxAge;
    }

    if (needsRefresh) {
      const response = await authApi.getPlayToken();
      if (response.ok) {
        this.#playToken = response.playToken;
        this.#playTokenFetchedAt = new Date();
      } else {
        this.#playToken = undefined;
      }
    }

    return this.#playToken;
  }

  #log(...args: unknown[]): void {
    if (import.meta.env.MODE === "dev") {
      console.log(...args);
    }
  }
}
