import { createExclusiveTask, createStore } from '../../../shared/state/store';
import type { ClientConfig } from '../../../shared/types/config';
import type { Logger } from '../../../shared/types/logging';
import type { PlayerApi } from '../../../shared/types/protocol';
import { attemptAsync } from '../../../shared/types/result';
import type { PlayableVideo, PreprocessedVideo, QueuedVideo } from '../../../shared/types/video';
import { toCrossfadeSettings, withCrossfadeTiming } from '../../../shared/video/crossfadeTiming';
import { resolveVideoUrl } from '../../../shared/video/videoLocation';

/** How far a fill has got, in the units the loading screen displays. */
export interface QueueProgress {
  readonly current: number;
  readonly target: number;
}

export interface PlaybackQueueDeps {
  readonly api: Pick<PlayerApi, 'takeNextVideo' | 'recordVideoError'>;
  readonly config: ClientConfig;
  readonly logger: Logger;
  /** The page's own origin, or null in Electron where files are read directly. */
  readonly origin: string | null;
  readonly document: Document;
  /**
   * The deck this queue draws from. Left out, it draws from whichever deck is
   * selected on the server, which is all a single queue ever needed.
   */
  readonly deckId?: string;
  /**
   * The decode check to use. Each deck has a queue of its own, and they share
   * one check so that there is one hidden probe element between them and a kind
   * of video is only ever tried once. Left out, the queue makes - and owns -
   * its own.
   */
  readonly probe?: PlayabilityProbe;
}

/** Whether this device can decode a video, as far as a hidden element can tell. */
export interface PlayabilityProbe {
  readonly isPlayable: (video: PlayableVideo) => Promise<boolean>;
  readonly cleanup: () => void;
}

export interface PlaybackQueue {
  /** Fills to the initialization threshold; false when nothing is playable. */
  readonly buildInitial: (onProgress?: (progress: QueueProgress) => void) => Promise<boolean>;
  /** Tops the queue up. A fill already running is joined rather than doubled. */
  readonly fill: (target?: number) => Promise<void>;
  /**
   * Starts a fill if none is running and resolves as soon as there is a video
   * to take, or once the fill has finished without finding one. Unlike waiting
   * on `fill`, this does not hold the caller until the whole queue is built.
   */
  readonly waitForVideo: () => Promise<boolean>;
  readonly takeNext: () => QueuedVideo | null;
  /**
   * Puts a video at the front. One queued further back is moved forward rather
   * than refused: refusing it dropped the video being stepped away from, which
   * is how a "previous" could lose the video it had just left. Returns false
   * only when the video is already at the front.
   */
  readonly pushFront: (video: QueuedVideo) => boolean;
  /**
   * Drops everything after the first `keep` entries, and anything a fill in
   * flight was about to add. Used when the server has built a fresh batch under
   * new settings: the videos already queued here were made under the old ones.
   */
  readonly truncate: (keep: number) => number;
  readonly size: () => number;
  /** The queue as the server stores it, for resuming after a restart. */
  readonly snapshot: () => readonly PreprocessedVideo[];
  /** Arms the periodic top-up and returns the function that stops it. */
  readonly startMonitoring: () => () => void;
  readonly cleanup: () => void;
}

/** Empty answers in a row that mean the server has nothing left to give. */
const MAX_CONSECUTIVE_EMPTY = 3;

/**
 * Unplayable videos in a row that mean the fill is wasting its time. The legacy
 * loop had no such limit: a temp directory of broken files spun it forever.
 */
const MAX_CONSECUTIVE_UNPLAYABLE = 3;

/** Build attempts that may add nothing at all before the queue gives up. */
const MAX_BARREN_ATTEMPTS = 2;

/** How far over capacity the queue may run before the tail is trimmed. */
const OVER_CAPACITY_FRACTION = 0.2;

/** How often `waitForVideo` looks at whether the fill has produced one. */
const WAIT_POLL_MS = 50;

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), milliseconds);
  });

/** The largest frame that counts as ordinary; anything bigger is its own class. */
const STANDARD_FRAME_PIXELS = 1920 * 1088;

/**
 * What a decode verdict is remembered under: the video codec, and whether the
 * frame is larger than 1080p, which is where a device that plays a codec at all
 * most often stops playing it. Null when the file did not say what it holds,
 * and such a file is always probed.
 */
export const decodeClassOf = (video: PlayableVideo): string | null => {
  const stream = video.metadata.video;
  if (stream.codec === null || stream.codec === '') return null;
  const pixels = (stream.width === null ? 0 : stream.width) * (stream.height === null ? 0 : stream.height);
  return `${stream.codec.toLowerCase()}|${pixels > STANDARD_FRAME_PIXELS ? 'large' : 'standard'}`;
};

const containsPath = (videos: readonly QueuedVideo[], path: string): boolean => {
  for (let index = 0; index < videos.length; index += 1) {
    const entry = videos[index];
    if (entry !== undefined && entry.video.originalPath === path) return true;
  }
  return false;
};

export interface PlayabilityProbeDeps {
  readonly config: ClientConfig;
  /** The page's own origin, or null in Electron where files are read directly. */
  readonly origin: string | null;
  readonly document: Document;
}

/**
 * The check that a video can be decoded here, with what it has learned so far.
 */
export const createPlayabilityProbe = (deps: PlayabilityProbeDeps): PlayabilityProbe => {
  const { config, origin } = deps;
  const root = deps.document;

  let probeElement: HTMLVideoElement | null = null;
  /**
   * The kinds of video this device has already been seen to decode.
   *
   * A refill follows every dequeue by a tenth of a second, so the probe below
   * used to open a third decoder - and play the candidate - in the first second
   * or so of every video. On a machine with little decoding to spare that held
   * up the picture of the video that had just started while its sound carried
   * on. One good verdict per kind of video is enough to know the device can
   * decode that kind, so the kinds that passed are remembered and their probes
   * skipped. A file that is damaged rather than unsupported is still caught,
   * by the player, when it fails to load. A kind is never remembered as bad:
   * one broken file says nothing about the next.
   */
  const decodable: { [decodeClass: string]: true } = {};
  let disposed = false;

  /**
   * One hidden element for every probe. Creating one per video left a decoder
   * alive for each of them, which the TV runs out of long before the queue is
   * full.
   */
  const ensureProbeElement = (): HTMLVideoElement | null => {
    if (disposed) return null;
    if (probeElement !== null) return probeElement;

    const element = root.createElement('video');
    element.style.display = 'none';
    element.muted = true;
    element.volume = 0;
    element.preload = 'auto';
    root.body.appendChild(element);

    probeElement = element;
    return element;
  };

  /**
   * Whether the browser can actually decode this file. `canplay` is the verdict:
   * the muted playback attempt only exists to make the browser fetch enough of
   * the file to answer, and a refused autoplay says nothing about the video.
   */
  const probe = (video: PlayableVideo): Promise<boolean> =>
    new Promise((resolve) => {
      const element = ensureProbeElement();
      if (element === null) {
        resolve(false);
        return;
      }

      let timer: ReturnType<typeof setTimeout> | null = null;
      let settled = false;

      const onCanPlay = (): void => {
        finish(true);
      };
      const onError = (): void => {
        finish(false);
      };

      const finish = (playable: boolean): void => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        element.removeEventListener('canplay', onCanPlay);
        element.removeEventListener('error', onError);
        element.pause();
        // Dropping the attribute rather than assigning an empty string is what
        // actually releases the temp file; `src = ''` resolves against the page
        // URL and leaves the element loading something.
        element.removeAttribute('src');
        element.load();
        resolve(playable);
      };

      element.addEventListener('canplay', onCanPlay);
      element.addEventListener('error', onError);

      element.src = resolveVideoUrl(video.location, origin);
      element.muted = true;
      element.volume = 0;

      void attemptAsync(() => element.play());

      timer = setTimeout(() => {
        finish(false);
      }, config.timeouts.videoTestTimeout);
    });

  // One probe at a time: there is a single element, and a second video loaded
  // into it would cut the first one's verdict short.
  let last: Promise<unknown> = Promise.resolve();

  return {
    /** `probe`, skipped for a kind of video this device has already decoded. */
    isPlayable: (video) => {
      const run = last.then(async (): Promise<boolean> => {
        const decodeClass = decodeClassOf(video);
        if (decodeClass !== null && decodable[decodeClass] === true) return true;
        const playable = await probe(video);
        if (playable && decodeClass !== null) decodable[decodeClass] = true;
        return playable;
      });
      last = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    cleanup: () => {
      if (disposed) return;
      disposed = true;
      if (probeElement === null) return;
      probeElement.pause();
      probeElement.removeAttribute('src');
      probeElement.load();
      if (probeElement.parentNode !== null) probeElement.parentNode.removeChild(probeElement);
      probeElement = null;
    },
  };
};

/**
 * The client's own queue of videos to play, kept ahead of the player.
 *
 * The legacy version reached for `window.electronAPI` directly, built video
 * URLs itself, and published its contents by assigning a function to `window`
 * for the main process to evaluate. It talks to the injected `PlayerApi` now,
 * and the contents are handed over by {@link PlaybackQueue.snapshot}.
 */
export const createPlaybackQueue = (deps: PlaybackQueueDeps): PlaybackQueue => {
  const { api, config, logger } = deps;

  const state = createStore<readonly QueuedVideo[]>([]);
  // Fills come from four directions (startup, a dequeue, the monitor, the
  // shell); only one may be talking to the server at a time.
  const fillTask = createExclusiveTask();
  // A function rather than a constant: `config` reads through to the latest
  // settings, and the queue size is one of the things the options panel edits.
  const capacity = (): number => config.video.playbackQueueSize;
  /**
   * Bumped by `truncate`. A fill that took a video from the server before the
   * bump is holding one from the old batch, and must not append it after the
   * truncation has made room for the new one.
   */
  let epoch = 0;

  // Shared with the other decks' queues when one was handed in; otherwise this
  // queue's own, and its to clean up.
  const ownProbe = deps.probe === undefined ? createPlayabilityProbe(deps) : null;
  const playability = deps.probe ?? (ownProbe as PlayabilityProbe);
  let pendingFill: ReturnType<typeof setTimeout> | null = null;
  let monitorTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const size = (): number => state.get().length;

  const fillTo = async (
    target: number,
    onProgress: ((progress: QueueProgress) => void) | null,
  ): Promise<void> => {
    let consecutiveEmpty = 0;
    let consecutiveUnplayable = 0;
    let consecutiveDuplicates = 0;

    while (size() < target) {
      if (disposed) return;
      if (onProgress !== null) onProgress({ current: size(), target });

      const takenIn = epoch;
      const taken = await attemptAsync(() => api.takeNextVideo(deps.deckId));
      if (!taken.ok) {
        logger.warn(`could not take a video from the server - ${taken.error.message}`);
        return;
      }

      const video = taken.value;
      if (video === null) {
        consecutiveEmpty += 1;
        if (consecutiveEmpty >= MAX_CONSECUTIVE_EMPTY) {
          logger.debug(`the server had nothing to give after ${consecutiveEmpty} requests`);
          break;
        }
        // The server is probably still transcoding; asking again at once only
        // burns requests.
        await delay(config.timeouts.errorRecoveryDelay);
        continue;
      }
      consecutiveEmpty = 0;

      // Two copies of one video in the queue play it twice and confuse every
      // step back and forth after that. The server avoids handing one out, but
      // a fill racing a step back can still meet one.
      if (containsPath(state.get(), video.originalPath)) {
        consecutiveDuplicates += 1;
        logger.debug(`skipping ${video.filename}: it is already queued`);
        // A library smaller than the queue has nothing else to give.
        if (consecutiveDuplicates >= MAX_CONSECUTIVE_UNPLAYABLE) break;
        continue;
      }
      consecutiveDuplicates = 0;

      if (!(await playability.isPlayable(video))) {
        consecutiveUnplayable += 1;
        logger.debug(`dropping unplayable video: ${video.filename}`);
        await attemptAsync(() => api.recordVideoError(`unplayable video: ${video.filename}`));
        if (consecutiveUnplayable >= MAX_CONSECUTIVE_UNPLAYABLE) {
          logger.warn(`stopped filling after ${consecutiveUnplayable} unplayable videos in a row`);
          break;
        }
        continue;
      }
      consecutiveUnplayable = 0;
      if (takenIn !== epoch) {
        logger.debug(`discarding ${video.filename}: it was made under the old settings`);
        continue;
      }
      if (containsPath(state.get(), video.originalPath)) continue;

      // Timing is normally computed while transcoding; this fills it in for
      // entries that were cached before the server started doing so.
      const queued: QueuedVideo = {
        video: withCrossfadeTiming(video, toCrossfadeSettings(config)),
        origin: 'queue',
        ...(deps.deckId === undefined ? {} : { deckId: deps.deckId }),
      };
      state.update((previous) => previous.concat([queued]));
      logger.debug(`queued ${video.filename} (${size()}/${target})`);
    }

    if (onProgress !== null) onProgress({ current: size(), target });
  };

  /** The fill in flight, so a second request for one joins it. */
  let inFlight: Promise<void> | null = null;

  const fill = (target?: number): Promise<void> => {
    if (inFlight !== null) return inFlight;
    const run = fillTask
      .runExclusive(() => fillTo(target ?? capacity(), null))
      .then((): void => undefined);
    inFlight = run;
    const forget = (): void => {
      if (inFlight === run) inFlight = null;
    };
    run.then(forget, forget);
    return run;
  };

  const waitForVideo = async (): Promise<boolean> => {
    let finished = false;
    const finish = (): void => {
      finished = true;
    };
    fill().then(finish, finish);
    while (size() === 0 && !finished && !disposed) {
      await delay(WAIT_POLL_MS);
    }
    return size() > 0;
  };

  const scheduleFill = (delayMs: number): void => {
    if (disposed || pendingFill !== null) return;
    pendingFill = setTimeout(() => {
      pendingFill = null;
      void fill();
    }, delayMs);
  };

  const stopMonitoring = (): void => {
    if (monitorTimer === null) return;
    clearInterval(monitorTimer);
    monitorTimer = null;
  };

  return {
    buildInitial: async (onProgress) => {
      const threshold = config.video.playbackQueueInitializationThreshold;
      const maxAttempts = Math.max(1, config.retries.maxQueueBuildAttempts);
      const report = onProgress ?? null;

      logger.info(`building the playback queue (target ${threshold})`);

      let barren = 0;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const before = size();
        await fillTask.runExclusive(() => fillTo(threshold, report));
        const after = size();

        if (after >= threshold) break;

        // Two fruitless attempts in a row mean there is nothing to wait for,
        // rather than a server that is still warming up.
        barren = after === before ? barren + 1 : 0;
        if (barren >= MAX_BARREN_ATTEMPTS) {
          logger.warn(`no videos arrived in ${barren} attempts; starting with what there is`);
          break;
        }

        if (attempt < maxAttempts) {
          // Each retry waits longer, because the usual cause is a transcode
          // that has not finished yet.
          await delay(config.timeouts.backgroundFillRetryDelay * attempt);
        }
      }

      const ready = size();
      if (ready === 0) {
        logger.error('the playback queue is empty; there is nothing to play');
        return false;
      }

      logger.info(`playback queue ready with ${ready} video${ready === 1 ? '' : 's'}`);
      // The rest of the queue is built behind the first video.
      if (ready < capacity()) scheduleFill(config.timeouts.backgroundFillDelay);
      return true;
    },

    fill,
    waitForVideo,

    takeNext: () => {
      const current = state.get();
      const head = current[0];
      if (head === undefined) {
        logger.debug('the playback queue is empty');
        return null;
      }

      state.set(current.slice(1));
      const remaining = size();
      logger.debug(`dequeued ${head.video.filename} (${remaining} left)`);

      if (remaining < capacity()) scheduleFill(config.timeouts.queueRefillDelay);
      return head;
    },

    pushFront: (video) => {
      const path = video.video.originalPath;
      const head = state.get()[0];
      if (head !== undefined && head.video.originalPath === path) {
        logger.debug(`${video.video.filename} is already next`);
        return false;
      }
      const current = state.get().filter((entry) => entry.video.originalPath !== path);

      // A little slack over capacity is fine; a queue that keeps growing every
      // time the viewer goes back is not.
      const maximum = capacity() + Math.floor(capacity() * OVER_CAPACITY_FRACTION);
      const next = [video, ...current];
      state.set(next.length > maximum ? next.slice(0, maximum) : next);
      logger.debug(`re-queued ${video.video.filename} (${size()} total)`);
      return true;
    },

    truncate: (keep) => {
      epoch += 1;
      const current = state.get();
      if (current.length <= keep) return 0;
      state.set(current.slice(0, Math.max(0, keep)));
      const dropped = current.length - size();
      logger.info(`dropped ${dropped} queued videos made under the old settings`);
      return dropped;
    },

    size,

    snapshot: () => state.get().map((entry) => entry.video),

    startMonitoring: () => {
      // A second call replaces the first interval rather than adding one.
      stopMonitoring();
      monitorTimer = setInterval(() => {
        const current = size();
        if (current >= capacity()) return;
        logger.debug(`playback queue below target (${current}/${capacity()})`);
        void fill();
      }, config.timeouts.queueMonitorInterval);
      return stopMonitoring;
    },

    cleanup: () => {
      if (disposed) return;
      disposed = true;

      stopMonitoring();
      if (pendingFill !== null) {
        clearTimeout(pendingFill);
        pendingFill = null;
      }

      if (ownProbe !== null) ownProbe.cleanup();

      logger.debug('playback queue stopped');
    },
  };
};
