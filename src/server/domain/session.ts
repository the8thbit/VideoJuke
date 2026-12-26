import { classifyLibraryChange } from '../../shared/config/changeImpact';
import { createExclusiveTask, createSerialTask, createStore, type Store } from '../../shared/state/store';
import type { Clock } from '../../shared/time/clock';
import {
  MAIN_DECK_ID,
  findDeck,
  toLibraryConfig,
  type AppConfig,
  type DeckConfig,
  type LibraryConfig,
} from '../../shared/types/config';
import { attemptAsync, err, ok, type Result } from '../../shared/types/result';
import type { LeaderPublication, LeaderState } from '../../shared/types/protocol';
import {
  INITIAL_PIPELINE_STATE,
  type DeckStatus,
  type DetailedStats,
  type PhaseState,
  type PipelineState,
  type ServiceStatus,
} from '../../shared/types/status';
import type { PreprocessedVideo } from '../../shared/types/video';
import { prependBounded, removeWhere } from '../../shared/util/arrays';
import { isFiniteNumber, ratio } from '../../shared/util/numbers';
import { readProperty } from '../../shared/util/objects';
import type { MediaToolkit } from '../infra/ffmpeg';
import type { FileSystem } from '../infra/fileSystem';
import type { ServerLogging } from '../infra/logger';
import { deckPaths, type AppPaths } from '../infra/paths';
import type { SystemServices } from '../infra/system';
import { createArchiveFlagsStore, createFavoritesStore } from './archiveFlags';
import type { ConfigService } from './configService';
import { createHistoryStore } from './historyStore';
import { createPipelineTracker, scaleProgress, type PipelineTracker } from './pipeline';
import {
  createPreprocessedQueue,
  describeFill,
  type FillProgress,
  type PreprocessedQueue,
} from './preprocessedQueue';
import { createPreprocessor } from './preprocessor';
import { createQueuePersistence, type QueuePersistence } from './queuePersistence';
import { createSessionStatsStore } from './sessionStats';
import { createVideoIndex, type ScanProgress, type VideoIndex } from './videoIndex';
import { createVideoPathGuard, type VideoPathGuard } from './videoPaths';

export interface SessionDeps {
  readonly fileSystem: FileSystem;
  readonly media: MediaToolkit;
  readonly paths: AppPaths;
  readonly clock: Clock;
  readonly logging: ServerLogging;
  readonly system: SystemServices;
  readonly configService: ConfigService;
}

/**
 * Everything the two transports do with the server, and nothing about how they
 * talk to a client. Electron and the web server differ only in how they carry
 * these calls; the legacy build expressed that difference by duplicating the
 * entire server around it.
 */
export interface Session {
  readonly config: () => AppConfig;
  /**
   * The gate every transport must put a client-supplied video record through.
   * It lives here because it is derived from the temp directory and the
   * configured libraries, which is knowledge the session already holds.
   */
  readonly videoPaths: VideoPathGuard;
  readonly status: () => ServiceStatus;
  readonly detailedStats: () => DetailedStats;
  readonly pipeline: () => PipelineState;
  readonly onPipelineChange: (listener: (state: PipelineState) => void) => () => void;
  /** Indexes every deck, or re-scans the ones already indexed. Returns at once. */
  readonly startIndex: () => void;
  /**
   * Starts preparing the queues, the selected deck's first; refused until
   * something is indexed. Returns at once.
   */
  readonly startQueue: () => void;
  /** Forgets every deck's index and queue, on disk too. Returns at once. */
  readonly clearIndex: () => void;
  /** Forgets every deck's queue and deletes its transcodes. Returns at once. */
  readonly clearQueue: () => void;
  /** Clears the queues and prepares fresh ones. Returns at once. */
  readonly requeue: () => void;
  /**
   * Selects the deck videos are drawn from, and so the one whose queue is built
   * first. Nothing already handed out changes.
   */
  readonly setActiveDeck: (deckId: string) => void;
  /** This session's choice only; `startup.autoQueueAfterIndex` is the default. */
  readonly setAutoQueue: (enabled: boolean) => void;
  /** This session's choice only; `startup.autoPlayAfterQueue` is the default. */
  readonly setAutoPlay: (enabled: boolean) => void;
  /** From the named deck's queue, or the selected deck's when none is named. */
  readonly takeNextVideo: (deckId?: string) => PreprocessedVideo | null;
  readonly takePreviousVideo: () => PreprocessedVideo | null;
  readonly ensurePlayable: (video: PreprocessedVideo) => Promise<PreprocessedVideo | null>;
  readonly recordVideoEnded: (video: PreprocessedVideo) => void;
  readonly recordVideoError: (message: string) => void;
  readonly recordManualSkip: (video: PreprocessedVideo | null) => void;
  readonly recordReturnToPrevious: (video: PreprocessedVideo | null) => void;
  readonly syncPlaybackQueue: (videos: readonly PreprocessedVideo[], deckId?: string) => void;
  /** Flags or unflags a video for archiving; resolves to its new state. */
  readonly toggleArchiveFlag: (video: PreprocessedVideo) => Promise<boolean>;
  /** Adds the video to the favorites or takes it out; resolves to whether it is one now. */
  readonly toggleFavorite: (video: PreprocessedVideo) => Promise<boolean>;

  /** Records what the leading screen is playing, stamped with this server's clock. */
  readonly publishLeaderState: (state: LeaderPublication) => void;
  readonly leaderState: () => LeaderState | null;
  readonly onLeaderStateChange: (listener: (state: LeaderState) => void) => () => void;
  /**
   * A fresh location for a video a follower was told about, or null when its
   * transcode is gone. Never transcodes - a follower asking repeatedly must not
   * be able to put the server to work.
   */
  readonly locatePlayable: (video: PreprocessedVideo) => Promise<PreprocessedVideo | null>;
  readonly start: () => Promise<void>;
  readonly shutdown: () => Promise<void>;
}

/**
 * Where each part of the queue step sits on its 0..1 bar. Restoring is quick
 * and transcoding is not, so the transcodes get nearly all of it.
 */
const QUEUE_RESTORE_PROGRESS = 0.05;
const QUEUE_PREPROCESS_BASE = 0.1;
const QUEUE_PREPROCESS_SPAN = 0.9;

/**
 * Transcoded videos the queue step waits for before it calls itself done, and
 * the size of the fresh batch a settings change builds.
 *
 * This is the number the client used to wait for on its own before building a
 * playback queue: starting against a nearly empty server queue means the first
 * video plays and the second one is not there yet. The rest of
 * `preprocessedQueueSize` is filled in the background.
 */
const STARTUP_READY_VIDEOS = 3;

/** Below this the queue step has failed: there is nothing at all to play. */
const MINIMUM_STARTUP_VIDEOS = 1;

/**
 * How long after an index is loaded from the cache the library is checked for
 * new videos. Long enough for the first video to be on screen, so the scan's
 * disk reads do not compete with starting playback.
 */
const STARTUP_RESCAN_DELAY = 20000;

/** How soon a periodic check that found another step running tries again. */
const RESCAN_RETRY_DELAY = 30000;

/** The shortest gap between periodic checks, whatever the settings say. */
const MINIMUM_RESCAN_INTERVAL = 10000;

/** The longest delay a timer accepts; anything longer fires at once. */
const MAXIMUM_TIMER_DELAY = 2147483647;

/**
 * How long a leader's last publication is still believed.
 *
 * A leader reports once a second, so anything older than this means the screen
 * that was leading has gone: a closed tab, a TV switched off, a laptop asleep.
 * Nothing tells the server that happened - a follower polls the same value
 * regardless - so without a lifetime the state simply stands, and a follower
 * goes on extrapolating from it: `leaderPositionAt` adds the elapsed time to a
 * position recorded ten minutes ago, decides it is 600 seconds behind, and seeks
 * to the end of the video four times a second, indefinitely.
 *
 * Ten intervals, rather than two or three, because it is only reached when the
 * leader has genuinely stopped: a slow network costs a follower nothing here,
 * since the position is extrapolated between publications anyway.
 */
const LEADER_STATE_LIFETIME_MS = 10000;

/**
 * How many videos beyond its own queue a client can be holding: the one on
 * screen and the one it is about to fade into. Added to `playbackQueueSize` to
 * bound the set of handed-out videos the temp sweep must spare.
 */
const HANDED_OUT_MARGIN = 2;

/**
 * How often the queue step looks at whether the builder has got the selected
 * deck far enough to start on. The builder runs on its own and serves every
 * deck, so the step waits on what it produces rather than driving a fill itself.
 */
const STARTUP_POLL_INTERVAL = 250;

/** How often a waiting settings update checks whether the step ahead of it is done. */
const UPDATE_WAIT_INTERVAL = 1000;

type TimerHandle = ReturnType<typeof setInterval>;

/**
 * A failed attempt. `retryable` separates "try again in a moment" from a state
 * only the user can resolve, which is the distinction the legacy retry loop
 * lacked: it kept re-scanning an empty directory list three times over.
 */
interface PhaseFailure {
  readonly message: string;
  readonly retryable: boolean;
  readonly cause?: unknown;
}

/** What a settings change still has to do; a reindex always requeues as well. */
type UpdateNeed = 'requeue' | 'reindex';

const describeUpdate = (need: UpdateNeed): string =>
  need === 'reindex'
    ? 'Settings changed: re-indexing and rebuilding the queue in the background'
    : 'Settings changed: rebuilding the queue in the background';

/**
 * Everything that belongs to one deck: its index, its queue of transcodes, the
 * file that queue is saved in, and where its two steps stand.
 *
 * The index, the queue and the saved state are the same modules a single
 * library always used. Each is handed the settings as its deck sees them and
 * the paths of its deck's files, so none of them knows other decks exist.
 */
interface Deck {
  readonly id: string;
  readonly name: () => string;
  readonly videoIndex: VideoIndex;
  readonly queue: PreprocessedQueue;
  readonly persistence: QueuePersistence;
  /** Only the two phases are used; the auto flags live on the session. */
  readonly phases: PipelineTracker;
  /**
   * The client's own queue for this deck, mirrored here by `syncPlaybackQueue`.
   * Those videos are already spoken for, so they belong in the saved state and
   * must survive a temp sweep. The legacy Electron server obtained them by
   * evaluating a script inside the renderer, and the web server simply had no
   * way to.
   */
  readonly mirroredQueue: Store<readonly PreprocessedVideo[]>;
  /**
   * How many videos the last scan that read *everything* found.
   *
   * `videoIndex.count()` is not that number: a scan that could not read a
   * directory still replaces the in-memory index, because playing the videos we
   * did find beats playing none of them. Comparing the next scan against that
   * partial count is how a share that blinked for a single tick came back and
   * cleared the queue on the tick after - `rescanIndex` declines to act on the
   * incomplete scan itself and then acts on the rebound instead. Null until a
   * complete scan has happened, which is "no basis for comparison yet".
   */
  readonly lastCompleteIndexCount: Store<number | null>;
  /** Whether an index step has ever finished with videos in this process. */
  readonly indexed: Store<boolean>;
  /** Set when a settings change left this deck's queue made under old ones. */
  readonly requeueOwed: Store<boolean>;
  readonly dispose: () => void;
}

/** One piece of work for the queue builder: bring a deck's queue up to a size. */
interface BuildJob {
  readonly deck: Deck;
  readonly target: number;
  /** True while the deck is still on its way to its first few videos. */
  readonly startup: boolean;
}

/** The index run in progress: which deck it is on, and how far through. */
interface IndexRun {
  readonly deckId: string;
  readonly position: number;
  readonly total: number;
}

export const createSession = (deps: SessionDeps): Session => {
  const { fileSystem, media, paths, clock, logging, system, configService } = deps;
  const logger = logging.logger.child('session');
  const config = (): AppConfig => configService.current();

  const stats = createSessionStatsStore();
  /** The auto flags and the settings update; each deck tracks its own phases. */
  const shared = createPipelineTracker();
  const videoPaths = createVideoPathGuard({ tempDirectory: paths.tempDirectory, config });

  const preprocessor = createPreprocessor({
    fileSystem,
    media,
    paths,
    clock,
    logger: logging.logger.child('preprocessor'),
    newVideoId: system.newVideoId,
    delay: system.delay,
    config,
  });

  const history = createHistoryStore({
    fileSystem,
    paths,
    clock,
    logger: logging.logger.child('history'),
    config,
    videoPaths,
  });

  const archiveFlags = createArchiveFlagsStore({
    fileSystem,
    paths,
    clock,
    logger: logging.logger.child('archive'),
    videoPaths,
  });

  const favorites = createFavoritesStore({
    fileSystem,
    paths,
    clock,
    logger: logging.logger.child('favorites'),
    videoPaths,
  });

  /** Every deck, in the order the settings list them. Never empty once built. */
  const decks = createStore<readonly Deck[]>([]);
  /** The selected deck: the one videos are drawn from and built for first. */
  const activeDeckId = createStore<string>(MAIN_DECK_ID);
  const published = createStore<PipelineState>(INITIAL_PIPELINE_STATE);

  /**
   * Videos already handed to a client. `takeNext` removes one from the server
   * queue at once, the client's mirror only arrives on the next sync tick, and
   * history only hears about it when it ends, so for that whole window nothing
   * else names its transcode and the temp sweep would delete the file being
   * watched. Kept bounded, because a client that never mirrors must not turn
   * this into a set that grows for as long as the session runs.
   */
  const handedOut = createStore<readonly PreprocessedVideo[]>([]);
  /**
   * What the leading screen last reported, if there is one.
   *
   * Held here rather than per-connection because there is exactly one leader by
   * definition, and because the Electron host has no connections at all - it
   * forwards the same value over IPC.
   */
  const leaderState = createStore<LeaderState | null>(null);
  const timers = createStore<readonly TimerHandle[]>([]);
  /**
   * Whether anybody has asked for an index: the button, the saved index loaded
   * at launch, or the auto settings. Until then nothing is scanned, and a
   * settings change has nothing to bring up to date.
   */
  const indexRequested = createStore(false);
  /**
   * Whether anybody has asked for the queues. Once they have, every deck with
   * something indexed is kept filled, whichever one is selected.
   */
  const queueRequested = createStore(false);
  /** The index run in progress, so the index step reads as running throughout. */
  const indexRun = createStore<IndexRun | null>(null);
  /**
   * Whether the saved queues and history have been read back in.
   *
   * Until they have, the in-memory queues are empty only because nobody has
   * asked for them yet, and saving them would replace perfectly good saved
   * queues with nothing. It also guards the temp sweep: before the restore,
   * nothing names the transcodes those saved queues point at.
   */
  const queueRestored = createStore(false);
  const indexTimerStarted = createStore(false);
  /** The next periodic check of the library, rescheduled after each one. */
  const indexTimer = createStore<TimerHandle | null>(null);
  /**
   * Set when an index came from the cache rather than a scan, so files added
   * while VideoJuke was closed are still unknown. Answered by a check soon
   * after startup instead of a full interval later.
   */
  const startupRescanOwed = createStore(false);
  const queueTimersStarted = createStore(false);
  const recoveryScheduled = createStore(false);
  const unwatchConfig = createStore<(() => void) | null>(null);
  /** The configuration the next change is compared against. */
  const lastConfig = createStore<AppConfig>(config());
  /** The settings update still owed, coalesced so a burst of saves runs once. */
  const pendingUpdate = createStore<UpdateNeed | null>(null);
  const updating = createStore(false);
  /**
   * Bumped whenever the queues are thrown away. A fill that was running when
   * that happened reports into phases that have since been reset, and what it
   * says about them is no longer true.
   */
  const buildEpoch = createStore(0);

  /**
   * Serialises the index step, the queue step, the periodic re-scan and
   * settings updates. Each can be asked for from a button, a timer or a file
   * change, and two of them at once would fight over the same index and queue.
   */
  const busy = createExclusiveTask();
  /**
   * The one loop that fills queues, for every deck. One loop rather than a fill
   * per deck, because the order matters: the selected deck is always served
   * first, and the others only once it is full.
   */
  const builder = createExclusiveTask();
  /**
   * Serialises the state files. The periodic save and the shutdown save write
   * the same files, and an overlapping pair could leave a newer queue on disk
   * beside the older history.
   */
  const saving = createSerialTask();

  // --- Decks ----------------------------------------------------------------

  const activeDeck = (): Deck => {
    const all = decks.get();
    const wanted = activeDeckId.get();
    const found = all.find((deck) => deck.id === wanted) ?? all[0];
    // The settings always hold at least one deck, and the list is built from
    // them before anything can ask.
    if (found === undefined) throw new Error('no deck is configured');
    return found;
  };

  /** Every deck, the selected one first: the order anything is done in. */
  const activeFirst = (): readonly Deck[] => {
    const active = activeDeck();
    return [active, ...decks.get().filter((deck) => deck !== active)];
  };

  const isCurrent = (deck: Deck): boolean => decks.get().indexOf(deck) !== -1;

  const hasVideos = (deck: Deck): boolean => deck.videoIndex.count() > 0;

  /** "Music: " in front of a message once there is more than one deck to tell apart. */
  const deckPrefix = (deck: Deck): string => (decks.get().length > 1 ? `${deck.name()}: ` : '');

  const totalVideos = (): number =>
    decks.get().reduce((total, deck) => total + deck.videoIndex.count(), 0);

  /** Source paths better not picked right now, whichever deck is picking. */
  const avoidedPaths = (): ReadonlySet<string> => {
    const avoided = new Set<string>();
    for (const deck of decks.get()) {
      for (const video of deck.mirroredQueue.get()) avoided.add(video.originalPath);
    }
    for (const video of handedOut.get()) avoided.add(video.originalPath);
    for (const video of history.recent()) avoided.add(video.originalPath);
    return avoided;
  };

  /** The index step while a run is going through the decks, or null between runs. */
  const runningIndexPhase = (): PhaseState | null => {
    const run = indexRun.get();
    if (run === null) return null;
    const deck = decks.get().find((candidate) => candidate.id === run.deckId);
    const phase = deck === undefined ? null : deck.phases.get().index;
    const within = phase === null || phase.status === 'idle' ? 0 : phase.status === 'running' ? phase.progress : 1;
    const prefix = deck === undefined ? '' : deckPrefix(deck);
    return {
      status: 'running',
      progress: ratio(run.position + within, run.total),
      message: phase !== null && phase.status === 'running' ? `${prefix}${phase.message}` : `${prefix}Indexing`,
      error: null,
    };
  };

  const toDeckStatus = (deck: Deck): DeckStatus => {
    const phases = deck.phases.get();
    return {
      id: deck.id,
      name: deck.name(),
      index: phases.index,
      queue: phases.queue,
      totalVideos: deck.videoIndex.count(),
      preprocessedQueue: {
        current: deck.queue.size(),
        target: config().video.preprocessedQueueSize,
      },
      queueGeneration: deck.queue.batch(),
    };
  };

  /**
   * The decks Play is being held back for. Only when the settings ask for every
   * deck to be ready, and never a deck with no directories: there is nothing
   * it could ever have ready.
   */
  const decksStillPreparing = (): readonly string[] => {
    if (!config().startup.waitForAllDecks) return [];
    const active = activeDeck();
    return decks
      .get()
      .filter((deck) => deck !== active && deck.phases.get().queue.status !== 'done')
      .filter((deck) => (findDeck(config(), deck.id)?.directories.length ?? 0) > 0)
      .map((deck) => deck.name());
  };

  const compose = (): PipelineState => {
    const active = activeDeck();
    const own = active.phases.get();
    const flags = shared.get();
    const waitingFor = decksStillPreparing();
    return {
      index: runningIndexPhase() ?? own.index,
      queue: own.queue,
      autoQueue: flags.autoQueue,
      autoPlay: flags.autoPlay,
      update: flags.update,
      decks: decks.get().map(toDeckStatus),
      activeDeckId: active.id,
      readyToPlay: own.queue.status === 'done' && waitingFor.length === 0,
      waitingForDecks: waitingFor,
    };
  };

  /** Recomputes what clients see. Called by everything that can change it. */
  const publish = (): void => {
    if (decks.get().length === 0) return;
    published.set(compose());
  };

  const createDeck = (id: string): Deck => {
    // The last settings this deck was in, so a fill still running when the deck
    // is deleted goes on reading something sensible until it stops.
    let known: DeckConfig = findDeck(config(), id) ?? { id, name: id, directories: [] };
    const deckConfig = (): DeckConfig => {
      const current = findDeck(config(), id);
      if (current !== null) known = current;
      return known;
    };
    const library = (): LibraryConfig => toLibraryConfig(config(), deckConfig());
    const ownPaths = deckPaths(paths, id);
    const scope = (name: string): string => (id === MAIN_DECK_ID ? name : `${name}:${id}`);

    const videoIndex = createVideoIndex({
      fileSystem,
      measureDuration: (path) => media.measureDuration(path, config().timeouts.probeTimeout),
      paths: ownPaths,
      clock,
      logger: logging.logger.child(scope('videoIndex')),
      random: system.random,
      digest: system.digest,
      config: library,
      videoPaths,
      favorites: () => favorites.paths(),
    });

    const queue = createPreprocessedQueue({
      fileSystem,
      preprocessor,
      videoIndex,
      logger: logging.logger.child(scope('queue')),
      config,
      videoPaths,
      avoid: avoidedPaths,
      onStatsChange: (change) => {
        if (change.preprocessed !== undefined) {
          stats.increment('preprocessedVideos', change.preprocessed);
        }
        if (change.errors !== undefined) {
          stats.increment('preprocessingErrors', change.errors);
        }
      },
    });

    const persistence = createQueuePersistence({
      fileSystem,
      paths: ownPaths,
      clock,
      logger: logging.logger.child(scope('persistence')),
      config: library,
      digest: system.digest,
      videoPaths,
    });

    const phases = createPipelineTracker();
    const unsubscribe = phases.subscribe(publish);

    return {
      id,
      name: () => deckConfig().name,
      videoIndex,
      queue,
      persistence,
      phases,
      mirroredQueue: createStore<readonly PreprocessedVideo[]>([]),
      lastCompleteIndexCount: createStore<number | null>(null),
      indexed: createStore(false),
      requeueOwed: createStore(false),
      dispose: unsubscribe,
    };
  };

  decks.set(config().decks.map((deck) => createDeck(deck.id)));
  shared.subscribe(publish);
  indexRun.subscribe(publish);
  activeDeckId.subscribe(publish);
  publish();

  const addTimer = (handle: TimerHandle): void => {
    timers.update((previous) => [...previous, handle]);
  };

  const clearTimers = (): void => {
    for (const handle of timers.get()) {
      clearInterval(handle);
    }
    timers.set([]);
    indexTimerStarted.set(false);
    const pending = indexTimer.get();
    if (pending !== null) clearTimeout(pending);
    indexTimer.set(null);
  };

  /** The debug overlay's count and index age, across every deck. */
  const refreshIndexStats = (builtAt: Parameters<typeof stats.setIndexed>[1]): void => {
    stats.setIndexed(totalVideos(), builtAt);
  };

  /** Returns false when a directory could not be read, so the count is partial. */
  const rebuildIndex = async (
    deck: Deck,
    onProgress?: (progress: ScanProgress) => void,
  ): Promise<boolean> => {
    const outcome = await deck.videoIndex.rebuild(onProgress);
    refreshIndexStats(outcome.snapshot.builtAt);
    if (outcome.complete) deck.lastCompleteIndexCount.set(deck.videoIndex.count());
    return outcome.complete;
  };

  const reportIndexProgress =
    (deck: Deck) =>
    (progress: ScanProgress): void => {
      deck.phases.running('index', progress.progress, progress.message);
    };

  const rememberHandedOut = (video: PreprocessedVideo): void => {
    // The whole client queue plus what it can be showing: that is the most a
    // client can be holding that no mirror has reported yet.
    const limit = config().video.playbackQueueSize + HANDED_OUT_MARGIN;
    handedOut.update((previous) =>
      prependBounded(
        removeWhere(previous, (entry) => entry.processedPath === video.processedPath),
        video,
        limit,
      ),
    );
  };

  /** Every transcode a client or a queue still expects to be able to play. */
  const protectedPaths = (): ReadonlySet<string> => {
    const referenced = new Set<string>();
    for (const deck of decks.get()) {
      for (const video of deck.mirroredQueue.get()) referenced.add(video.processedPath);
      for (const video of deck.queue.snapshot()) referenced.add(video.processedPath);
    }
    for (const video of handedOut.get()) referenced.add(video.processedPath);
    for (const video of history.recent()) referenced.add(video.processedPath);
    return referenced;
  };

  const cleanupTempDirectory = async (): Promise<void> => {
    // Before the restore the protected set is missing the saved queues, and the
    // sweep would delete every transcode they are about to be restored with.
    if (!queueRestored.get()) return;
    // The sweep is the same whichever deck's store runs it: one temp directory
    // holds every deck's transcodes.
    await activeDeck().persistence.cleanupTempDirectory(protectedPaths());
  };

  const persistState = (): Promise<void> =>
    saving.run(async () => {
      // There is nothing worth writing until the saved state has been read back.
      // A quit - or a periodic tick - before anyone asked for the queue would
      // otherwise replace a perfectly good saved queue with the empty one this
      // process has not filled yet, and the next start would re-transcode a
      // library it had already prepared.
      if (!queueRestored.get()) {
        logger.debug('skipping the state save: the saved queue has not been restored');
        return;
      }

      for (const deck of decks.get()) {
        await deck.persistence.save({
          // The client's queue first: those videos are nearest to being played,
          // so a restart that can only restore part of the state restores that
          // part.
          queued: [...deck.mirroredQueue.get(), ...deck.queue.snapshot()],
          // What was watched is not any one deck's, so every file carries it and
          // a restart reads it from whichever it finds first.
          recentHistory: history.recent(),
        });
      }
      await history.save();
    });

  /** What a deck's queue step says once it is done, between background fills. */
  const readyMessage = (deck: Deck): string => `Ready with ${deck.queue.size()} videos prepared`;

  /** The failure for an index that holds nothing, which depends on why. */
  const emptyIndexFailure = (deck: Deck, scanComplete: boolean): PhaseFailure => {
    const where = decks.get().length > 1 ? ` in the deck ${deck.name()}` : '';
    // A scan that could not read a directory found nothing *yet*. That is the
    // machine starting before its network share has mounted, and it is exactly
    // what the retry loop is for - so it must not be reported as the terminal
    // "your configuration is wrong" failure.
    return scanComplete
      ? {
          // Retrying cannot conjure up videos: either the directories are wrong
          // or they are empty, and both are answered by changing the settings.
          message: `No videos found${where}. Check the directories listed in ${paths.configFile}`,
          retryable: false,
        }
      : {
          message:
            `No videos found${where} yet; some directories could not be read. Check that ` +
            `${paths.configFile} points at drives that are available.`,
          retryable: true,
        };
  };

  /** Converts an unexpected throw into the same failure value as a clean one. */
  const guarded = async (
    attempt: () => Promise<Result<void, PhaseFailure>>,
    what: string,
  ): Promise<Result<void, PhaseFailure>> => {
    const outcome = await attemptAsync(attempt);
    if (outcome.ok) return outcome.value;
    return err({ message: `${what} failed`, retryable: true, cause: outcome.error });
  };

  // --- The queue builder ----------------------------------------------------

  /** Transcodes a deck needs before its queue step calls itself done. */
  const startupTarget = (): number =>
    Math.min(STARTUP_READY_VIDEOS, config().video.preprocessedQueueSize);

  /**
   * What to fill next, or null when every queue is as full as it can be made.
   *
   * The selected deck comes first in everything: its first few videos, and then
   * the rest of its queue. Only once it is full do the other decks get a turn -
   * each one's first few videos before anyone's remainder, so that every deck
   * can be switched to as soon as possible. Background work is handed out a few
   * videos at a time, which is what lets the order be decided afresh between
   * them: a video taken from the selected deck, or a different deck selected,
   * is answered at the next step rather than after someone else's whole queue.
   */
  const nextBuildJob = (stalled: ReadonlySet<string>): BuildJob | null => {
    if (!queueRequested.get() || !queueRestored.get()) return null;

    const full = config().video.preprocessedQueueSize;
    const step = Math.max(1, config().performance.parallelTranscodes);
    const candidates = activeFirst().filter((deck) => !stalled.has(deck.id) && hasVideos(deck));

    const startupJob = (deck: Deck): BuildJob | null =>
      deck.phases.get().queue.status === 'done'
        ? null
        : { deck, target: startupTarget(), startup: true };
    const backgroundJob = (deck: Deck): BuildJob | null =>
      deck.phases.get().queue.status === 'done' && deck.queue.size() < full
        ? { deck, target: Math.min(full, deck.queue.size() + step), startup: false }
        : null;

    const active = activeDeck();
    if (candidates.indexOf(active) !== -1) {
      const own = startupJob(active) ?? backgroundJob(active);
      if (own !== null) return own;
    }
    const others = candidates.filter((deck) => deck !== active);
    for (const deck of others) {
      const job = startupJob(deck);
      if (job !== null) return job;
    }
    for (const deck of others) {
      const job = backgroundJob(deck);
      if (job !== null) return job;
    }
    return null;
  };

  const reportFill = (job: BuildJob, epoch: number, progress: FillProgress): void => {
    if (buildEpoch.get() !== epoch) return;
    const { deck } = job;
    if (job.startup) {
      deck.phases.running(
        'queue',
        scaleProgress(
          QUEUE_PREPROCESS_BASE,
          QUEUE_PREPROCESS_SPAN,
          ratio(progress.current, progress.target),
        ),
        describeFill('Preparing videos to start with', progress),
      );
      return;
    }
    // Once the step is done the rest of the queue is still built behind the
    // first videos; saying so beats a status that sits still. The count is out
    // of the whole queue, not the few videos this step of the work adds.
    if (deck.phases.get().queue.status !== 'done') return;
    deck.phases.done(
      'queue',
      progress.working.length === 0
        ? readyMessage(deck)
        : describeFill('Ready; preparing more in the background', {
            ...progress,
            target: config().video.preprocessedQueueSize,
          }),
    );
  };

  /** Records where a deck's queue step stands once a fill has returned. */
  const settleFill = (job: BuildJob): void => {
    const { deck } = job;
    if (job.startup) {
      if (deck.queue.size() >= MINIMUM_STARTUP_VIDEOS) {
        deck.phases.done('queue', readyMessage(deck));
      } else {
        // The builder comes back to it on every later run, and marks the step
        // done if it ever gets a video through.
        deck.phases.fail('queue', 'Could not preprocess any videos');
      }
      return;
    }
    if (deck.phases.get().queue.status === 'done') deck.phases.done('queue', readyMessage(deck));
  };

  const runBuilder = async (): Promise<void> => {
    // Decks this run could add nothing to: a library smaller than its queue, or
    // one whose every file fails. Left for the next run, so this one moves on
    // to the others instead of asking the same deck for ever.
    const stalled = new Set<string>();
    for (;;) {
      const job = nextBuildJob(stalled);
      if (job === null) return;

      const { deck } = job;
      const epoch = buildEpoch.get();
      const before = deck.queue.size();
      if (job.startup && before < job.target) {
        deck.phases.running('queue', QUEUE_PREPROCESS_BASE, 'Choosing videos to prepare');
      }
      await deck.queue.fill(job.target, (progress) => {
        reportFill(job, epoch, progress);
      });
      // The queues were thrown away while this ran; what it found says nothing
      // about the ones that replaced them.
      if (buildEpoch.get() !== epoch || !isCurrent(deck)) continue;

      settleFill(job);
      if (before < job.target && deck.queue.size() <= before) stalled.add(deck.id);
    }
  };

  /** Starts the builder unless it is already at work, which is the usual case. */
  const kickBuilder = (): void => {
    void builder.runExclusive(runBuilder).catch((thrown: unknown) => {
      logger.error('building the queues failed', thrown);
    });
  };

  /**
   * Puts a deck in line for the builder once the queues have been asked for:
   * its step reads as waiting rather than "not started", which it no longer is.
   */
  const enlist = (deck: Deck): void => {
    if (!queueRequested.get() || !hasVideos(deck)) return;
    if (deck.phases.get().queue.status === 'idle') {
      deck.phases.running('queue', 0, 'Waiting for its turn to be prepared');
    }
    kickBuilder();
  };

  const finishIndex = (deck: Deck, scanComplete: boolean): void => {
    deck.indexed.set(true);
    const count = deck.videoIndex.count();
    deck.phases.done(
      'index',
      scanComplete
        ? `Indexed ${count} videos`
        : `Indexed ${count} videos; some directories could not be read`,
    );
    // A deck indexed after the queues were asked for - a new one, or one whose
    // drive has only now appeared - has a queue to be built too.
    enlist(deck);
  };

  // --- Indexing -------------------------------------------------------------

  /**
   * A deck's first index in this process: the cache when it still describes the
   * configuration, a full scan when it does not.
   */
  const attemptFirstIndex = async (deck: Deck): Promise<Result<void, PhaseFailure>> => {
    deck.phases.running('index', 0, 'Loading the video index');
    const loaded = await deck.videoIndex.load();
    // True unless a scan ran and could not read everything it was asked to.
    let scanComplete = true;
    if (!loaded || deck.videoIndex.needsRebuild()) {
      scanComplete = await rebuildIndex(deck, reportIndexProgress(deck));
    } else {
      // The cache records when it was built, so the debug overlay reports the
      // real age of the index instead of the moment this process started. It is
      // only ever written by a complete scan, so it is a fair basis for the
      // comparison `rescanIndex` makes.
      refreshIndexStats(deck.videoIndex.snapshot().builtAt);
      deck.lastCompleteIndexCount.set(deck.videoIndex.count());
      startupRescanOwed.set(true);
      // Switching the length bias on does not change what a scan finds, so a
      // cache from before it was on is still good - it only lacks lengths.
      if (deck.videoIndex.needsMeasurement()) {
        await deck.videoIndex.measure(reportIndexProgress(deck));
      }
    }

    if (deck.videoIndex.count() === 0) return err(emptyIndexFailure(deck, scanComplete));
    return ok(undefined);
  };

  /**
   * A scan of an index that already exists, from the re-index button or the
   * periodic timer. Returns whether the scan was complete.
   */
  const rescanIndex = async (deck: Deck): Promise<boolean> => {
    const before = deck.lastCompleteIndexCount.get();
    const complete = await rebuildIndex(deck, reportIndexProgress(deck));
    const after = deck.videoIndex.count();

    // A drive that was briefly unavailable reads as "every video is gone", and
    // answering that by deleting the queue throws away hours of transcoding to
    // match a count that was never true.
    if (!complete) {
      logger.warn(`${deckPrefix(deck)}the scan was incomplete (${after} videos found); keeping the queue`);
      return false;
    }

    // The queue is left alone. This used to throw it away when the count moved
    // by more than a handful, which on a periodic check meant a new folder of
    // videos stopped playback dead while everything was transcoded again. New
    // videos are simply picked from now on; removed ones leave the queue
    // through `removeMissingFiles`.
    if (before !== null && after !== before) {
      logger.info(`${deckPrefix(deck)}indexed videos went from ${before} to ${after}`);
    }
    return true;
  };

  /**
   * Indexes one deck, with retries. Returns whether it ended with videos to
   * play.
   */
  const indexDeck = async (deck: Deck): Promise<boolean> => {
    // An index that has already succeeded is re-scanned rather than reloaded:
    // whoever asked for it again wants the library read afresh.
    if (deck.indexed.get()) {
      deck.phases.running('index', 0, 'Re-scanning the video directories');
      const rescanned = await attemptAsync(() => rescanIndex(deck));
      if (!rescanned.ok) {
        logger.error(`${deckPrefix(deck)}re-indexing failed`, rescanned.error);
        deck.phases.fail('index', 'Re-indexing failed', rescanned.error);
        return false;
      }
      if (deck.videoIndex.count() === 0) {
        deck.phases.fail('index', emptyIndexFailure(deck, rescanned.value).message);
        return false;
      }
      finishIndex(deck, rescanned.value);
      return true;
    }

    const maxAttempts = Math.max(1, config().retries.maxInitializationAttempts);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await guarded(() => attemptFirstIndex(deck), 'Indexing');
      if (outcome.ok) {
        logger.info(`${deckPrefix(deck)}indexed after ${attempt} attempt(s)`);
        finishIndex(deck, true);
        return true;
      }

      const failure = outcome.error;
      logger.error(
        `${deckPrefix(deck)}index attempt ${attempt} failed: ${failure.message}`,
        failure.cause,
      );
      if (!failure.retryable) {
        deck.phases.fail('index', failure.message, failure.cause);
        return false;
      }
      if (attempt < maxAttempts) {
        deck.phases.running('index', 0, `Retrying, attempt ${attempt + 1} of ${maxAttempts}`);
        await system.delay(config().timeouts.initializationRetryDelay);
        continue;
      }
      deck.phases.fail('index', failure.message, failure.cause);
      scheduleBackgroundRecovery();
    }
    return false;
  };

  /**
   * One run of the index step: every deck, the selected one first. Returns
   * whether any of them ended with videos to play, which is what the auto-queue
   * chains on.
   */
  const runIndexStep = async (): Promise<boolean> => {
    indexRequested.set(true);
    const order = activeFirst();
    let playable = false;
    try {
      for (let position = 0; position < order.length; position += 1) {
        const deck = order[position];
        // Deleted from the settings while an earlier deck was being scanned.
        if (deck === undefined || !isCurrent(deck)) continue;
        indexRun.set({ deckId: deck.id, position, total: order.length });
        if (await indexDeck(deck)) playable = true;
      }
    } finally {
      indexRun.set(null);
    }
    return playable;
  };

  // --- Queueing -------------------------------------------------------------

  /** Brings the saved queues and history back, once per process. */
  const restoreSavedQueue = async (): Promise<void> => {
    if (queueRestored.get()) return;
    await history.load();
    await archiveFlags.load();
    await favorites.load();
    let historyRestored = false;
    for (const deck of activeFirst()) {
      const saved = await deck.persistence.load();
      if (saved === null) continue;
      deck.queue.restore(saved.queued);
      if (!historyRestored && saved.recentHistory.length > 0) {
        history.restoreRecent(saved.recentHistory);
        historyRestored = true;
      }
    }
    queueRestored.set(true);
    // After the restore, not before it: the protected set is only meaningful
    // once the queues that reference those temp files are back.
    await cleanupTempDirectory();
    startQueueTimers();
  };

  /** Asks for every deck's queue, and gets the builder going on them. */
  const requestQueues = (): void => {
    queueRequested.set(true);
    for (const deck of decks.get()) enlist(deck);
    kickBuilder();
  };

  /**
   * Waits until the builder has settled a deck's first few videos, one way or
   * the other. Counted in polls rather than against a deadline so an injected
   * clock cannot leave the loop spinning; a transcode is bounded by its own
   * timeout, so the builder always comes back.
   */
  const waitForStartup = async (deck: Deck): Promise<void> => {
    for (;;) {
      const status = deck.phases.get().queue.status;
      if (status === 'done' || status === 'error') return;
      // Stopped without settling it: the queues were cleared, or the deck went.
      if (!builder.isRunning()) return;
      await system.delay(STARTUP_POLL_INTERVAL);
    }
  };

  /**
   * One run of the queue step: bring the saved state back once, then have the
   * builder transcode until the selected deck has enough to start on.
   * Everything past that - the rest of its queue, and every other deck's - is
   * built in the background.
   */
  const attemptQueue = async (): Promise<Result<void, PhaseFailure>> => {
    const selected = activeDeck();
    // ffmpeg writes straight into the temp directory, so it has to exist before
    // the first transcode rather than after the first failure.
    selected.phases.running('queue', 0, 'Preparing the temp directory');
    const temp = await fileSystem.ensureDirectory(paths.tempDirectory);
    if (!temp.ok) {
      return err({
        message: `Cannot create the temp directory ${paths.tempDirectory}`,
        retryable: true,
        cause: temp.error,
      });
    }

    if (!queueRestored.get()) {
      selected.phases.running('queue', QUEUE_RESTORE_PROGRESS, 'Restoring the saved queue');
      await restoreSavedQueue();
    }

    requestQueues();

    const active = activeDeck();
    if (!hasVideos(active)) {
      // The other decks are being prepared regardless; this one has nothing.
      return err({
        message:
          `${active.name()} has no videos to prepare. ` +
          'Check its directories, or select another deck',
        retryable: false,
      });
    }

    await waitForStartup(active);
    if (active.queue.size() < MINIMUM_STARTUP_VIDEOS) {
      return err({ message: 'Could not preprocess any videos', retryable: true });
    }
    if (active.phases.get().queue.status !== 'done') {
      active.phases.done('queue', readyMessage(active));
    }
    return ok(undefined);
  };

  const runQueueStep = async (): Promise<void> => {
    if (!decks.get().some(hasVideos)) {
      activeDeck().phases.fail('queue', 'Index the library before preparing the queue');
      return;
    }

    const maxAttempts = Math.max(1, config().retries.maxInitializationAttempts);
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const outcome = await guarded(attemptQueue, 'Preparing the queue');
      if (outcome.ok) return;

      const failure = outcome.error;
      logger.error(`queue attempt ${attempt} failed: ${failure.message}`, failure.cause);
      if (!failure.retryable || attempt === maxAttempts) {
        // The top-up timer keeps trying regardless, and marks the step done if
        // it ever gets a video through.
        activeDeck().phases.fail('queue', failure.message, failure.cause);
        return;
      }
      activeDeck().phases.running(
        'queue',
        0,
        `Retrying, attempt ${attempt + 1} of ${maxAttempts}`,
      );
      await system.delay(config().timeouts.initializationRetryDelay);
    }
  };

  const startQueue = (): void => {
    void busy
      .runExclusive(runQueueStep)
      .then((outcome) => {
        if (outcome === null) logger.info('queue request skipped: another step is running');
      })
      .catch((thrown: unknown) => {
        logger.error('the queue step failed', thrown);
      });
  };

  /** Chains the queue onto a finished index when this session asked for that. */
  const continueAfterIndex = (): void => {
    if (!shared.get().autoQueue) return;
    const status = activeDeck().phases.get().queue.status;
    if (status !== 'idle' && status !== 'error') return;
    logger.info('starting the queue automatically after indexing');
    startQueue();
  };

  /** The settings' gap between checks, read afresh so an edit applies at once. */
  const indexCheckInterval = (): number =>
    Math.min(MAXIMUM_TIMER_DELAY, Math.max(MINIMUM_RESCAN_INTERVAL, config().video.updateInterval));

  /**
   * Replaces the next periodic check with one `delayMs` from now. A chain of
   * timeouts rather than an interval, because an interval keeps the gap it was
   * created with and the settings can change it.
   */
  const scheduleIndexCheck = (delayMs: number): void => {
    if (!indexTimerStarted.get()) return;
    const pending = indexTimer.get();
    if (pending !== null) clearTimeout(pending);
    indexTimer.set(
      setTimeout(() => {
        indexTimer.set(null);
        void refreshIndex()
          .catch((thrown: unknown): boolean => {
            logger.error('the periodic re-index failed', thrown);
            return true;
          })
          .then((ran) => {
            // Something else may have scheduled one meanwhile.
            if (indexTimer.get() !== null) return;
            scheduleIndexCheck(ran ? indexCheckInterval() : RESCAN_RETRY_DELAY);
          });
      }, delayMs),
    );
  };

  /** Started once, after the first index request, whether or not it finds anything. */
  const startIndexTimer = (): void => {
    if (indexTimerStarted.get()) return;
    indexTimerStarted.set(true);
    scheduleIndexCheck(indexCheckInterval());
  };

  /** Brings the next check forward when an index came from the cache. */
  const checkSoonIfOwed = (): void => {
    if (!startupRescanOwed.get()) return;
    startupRescanOwed.set(false);
    logger.info('checking the video directories for changes since the index was saved');
    scheduleIndexCheck(STARTUP_RESCAN_DELAY);
  };

  const startIndex = (): void => {
    startIndexTimer();
    void busy
      .runExclusive(runIndexStep)
      .then((succeeded) => {
        if (succeeded === null) {
          logger.info('index request skipped: another step is running');
          return;
        }
        // After the lock is released, or the queue step would find it held.
        if (succeeded) {
          continueAfterIndex();
          checkSoonIfOwed();
        }
      })
      .catch((thrown: unknown) => {
        logger.error('the index step failed', thrown);
      });
  };

  /** Empties every queue in memory and on disk; the transcodes go with them. */
  const forgetQueue = async (): Promise<void> => {
    queueRequested.set(false);
    buildEpoch.update((previous) => previous + 1);
    for (const deck of decks.get()) {
      await deck.queue.clear();
      await deck.persistence.clear();
      deck.phases.reset('queue');
    }
  };

  const runClearIndex = async (): Promise<void> => {
    await forgetQueue();
    indexRequested.set(false);
    for (const deck of decks.get()) {
      await deck.videoIndex.clear();
      deck.indexed.set(false);
      deck.lastCompleteIndexCount.set(null);
      deck.phases.reset('index');
    }
    refreshIndexStats(clock.nowIso());
    logger.info('index and queue cleared');
  };

  const runClearQueue = async (): Promise<void> => {
    await forgetQueue();
    logger.info('queue cleared');
  };

  const runRequeue = async (): Promise<void> => {
    await forgetQueue();
    logger.info('queue cleared; preparing a fresh one');
    await runQueueStep();
  };

  const exclusively = (what: string, step: () => Promise<void>): void => {
    void busy
      .runExclusive(step)
      .then((outcome) => {
        if (outcome === null) logger.info(`${what} skipped: another step is running`);
      })
      .catch((thrown: unknown) => {
        logger.error(`${what} failed`, thrown);
      });
  };

  /**
   * Picks up where the last run left off: each deck's saved index, if it still
   * matches the settings, and then the saved queues. Nothing is scanned or
   * transcoded here; an index that no longer matches waits for Index as it
   * always has. Returns whether any index was loaded.
   */
  const restoreOnLaunch = async (): Promise<boolean> => {
    const loadedDecks: Deck[] = [];
    for (const deck of activeFirst()) {
      deck.phases.running('index', 0, 'Loading the saved index');
      const loaded = await deck.videoIndex.load();
      if (!loaded || deck.videoIndex.needsRebuild() || deck.videoIndex.count() === 0) {
        logger.info(`${deckPrefix(deck)}no saved index matches the settings; waiting for Index`);
        deck.phases.reset('index');
        continue;
      }
      refreshIndexStats(deck.videoIndex.snapshot().builtAt);
      deck.lastCompleteIndexCount.set(deck.videoIndex.count());
      startupRescanOwed.set(true);
      finishIndex(deck, true);
      loadedDecks.push(deck);
    }
    if (loadedDecks.length === 0) return false;

    // The saved indexes stand in for pressing Index, so the periodic check runs
    // from here on - and picks up any deck whose own index was not there.
    indexRequested.set(true);
    startIndexTimer();

    const selected = activeDeck();
    if (hasVideos(selected)) {
      selected.phases.running('queue', QUEUE_RESTORE_PROGRESS, 'Restoring the saved queue');
    }
    const temp = await fileSystem.ensureDirectory(paths.tempDirectory);
    if (temp.ok) await restoreSavedQueue();

    let restoredAny = false;
    for (const deck of decks.get()) {
      if (hasVideos(deck) && deck.queue.size() >= MINIMUM_STARTUP_VIDEOS) {
        deck.phases.done('queue', `Restored ${deck.queue.size()} prepared videos`);
        restoredAny = true;
      } else {
        deck.phases.reset('queue');
      }
    }
    // A saved queue means the queues were asked for last time, so every deck's
    // is carried on with; none at all waits for Queue as it always has.
    if (restoredAny && queueRestored.get()) requestQueues();

    // Lengths still missing are measured last, and where it can be seen. A deck
    // added with the length bias on is measured for as long as its library is
    // big, and its index is saved part-way; a restart in the middle used to
    // finish the job here, before the saved queues were read back and under
    // the selected deck's name - so the start screen showed an index that was
    // done, a queue that was empty, and buttons that did nothing for hours.
    const unmeasured = loadedDecks.filter(
      (deck) => isCurrent(deck) && deck.videoIndex.needsMeasurement(),
    );
    try {
      for (let position = 0; position < unmeasured.length; position += 1) {
        const deck = unmeasured[position];
        if (deck === undefined || !isCurrent(deck)) continue;
        indexRun.set({ deckId: deck.id, position, total: unmeasured.length });
        const measured = await attemptAsync(() =>
          deck.videoIndex.measure(reportIndexProgress(deck)),
        );
        if (!measured.ok) {
          logger.error(`${deckPrefix(deck)}measuring video lengths failed`, measured.error);
        }
        // Done either way: the index is whole, and a video with no length
        // counts as an average one.
        finishIndex(deck, true);
      }
    } finally {
      indexRun.set(null);
    }
    return true;
  };

  /**
   * The periodic re-scan. It also notices a share that has finally mounted:
   * a first index that failed for want of videos is retried by nothing else.
   *
   * Playback carries on throughout: the new index replaces the old one only
   * once the scan is finished, only new files are measured, and the queue and
   * the transcodes already made are kept. Returns false when another step held
   * the lock, so the check is tried again soon rather than a full interval on.
   */
  const refreshIndex = async (): Promise<boolean> => {
    // Cleared on purpose, or never asked for: the timer must not quietly build
    // it again.
    if (!indexRequested.get()) return true;
    const outcome = await busy.runExclusive(runIndexStep);
    if (outcome === null) {
      logger.debug('periodic re-index skipped: another step is running');
      return false;
    }
    if (outcome) continueAfterIndex();
    return true;
  };

  const topUpQueue = async (): Promise<void> => {
    for (const deck of decks.get()) {
      await deck.queue.removeMissingFiles();
    }
    // Cleared on purpose, or never asked for: nothing to top up. Otherwise the
    // builder brings every deck back up, and has another go at any whose step
    // gave up.
    if (!queueRequested.get()) return;
    kickBuilder();
  };

  /**
   * One timer per background job, and one job per timer. The legacy queue ran
   * two overlapping refill intervals, a 30 second one and a 5 second one, which
   * meant the "critical" timer could start a fill the slower one was already
   * running. Started once the saved queue is back, because the sweep and the
   * save both need it to be.
   */
  const startQueueTimers = (): void => {
    if (queueTimersStarted.get()) return;
    queueTimersStarted.set(true);
    const { timeouts } = config();

    addTimer(
      setInterval(() => {
        void cleanupTempDirectory();
      }, timeouts.periodicCleanupInterval),
    );
    addTimer(
      setInterval(() => {
        void persistState();
      }, timeouts.periodicSaveInterval),
    );
    addTimer(
      setInterval(() => {
        void topUpQueue();
      }, timeouts.queueMonitorInterval),
    );

    logger.info('background queue timers started');
  };

  /**
   * A single late attempt, for the case where a network share was merely not
   * mounted yet. The legacy Electron server re-entered its whole retry loop
   * here, so a genuinely broken configuration retried forever, and each pass
   * installed another full set of background intervals.
   */
  function scheduleBackgroundRecovery(): void {
    if (recoveryScheduled.get()) return;
    recoveryScheduled.set(true);

    const delay = config().timeouts.backgroundRecoveryDelay;
    logger.info(`scheduling one background index attempt in ${delay}ms`);
    addTimer(
      setTimeout(() => {
        if (decks.get().some((deck) => deck.phases.get().index.status === 'error')) startIndex();
      }, delay),
    );
  }

  // --- Settings changes -----------------------------------------------------

  /**
   * Works one settings change into a running library, without stopping it.
   *
   * Playback carries on throughout: nothing here clears a queue. A deck is
   * re-scanned first when the change altered what it contains, and then a fresh
   * batch is transcoded under the new settings and swapped in for its queue.
   * Clients see the deck's batch number move and keep only their next two
   * videos, so the new settings arrive two or three videos later - or a few
   * more when the re-scan had to come first. Decks the change did not touch are
   * left exactly as they were.
   */
  const applyUpdate = async (need: UpdateNeed): Promise<void> => {
    if (need === 'reindex') {
      const owed = activeFirst().filter(
        (deck) => deck.videoIndex.needsRebuild() || deck.videoIndex.needsMeasurement(),
      );
      try {
        for (let position = 0; position < owed.length; position += 1) {
          const deck = owed[position];
          if (deck === undefined || !isCurrent(deck)) continue;
          // Shown on the index step whichever deck is selected: scanning a new
          // deck holds the other steps back, and that has to be visible.
          indexRun.set({ deckId: deck.id, position, total: owed.length });
          shared.setUpdate({ reindex: true, stage: 'reindexing', message: describeUpdate(need) });
          const complete = deck.videoIndex.needsRebuild()
            ? await rebuildIndex(deck, reportIndexProgress(deck))
            : (await deck.videoIndex.measure(reportIndexProgress(deck)), true);

          // A fresh install ships no directories, so its first index ends in the
          // terminal error state. Pointing the settings at real videos is the fix
          // for exactly that, and it must not also require a restart.
          if (deck.videoIndex.count() === 0) {
            deck.phases.fail('index', emptyIndexFailure(deck, complete).message);
            deck.requeueOwed.set(false);
            continue;
          }
          finishIndex(deck, complete);
        }
      } finally {
        indexRun.set(null);
      }
    }

    for (const deck of activeFirst()) {
      if (!isCurrent(deck) || !deck.requeueOwed.get()) continue;
      deck.requeueOwed.set(false);
      // Nothing is queued yet, so the builder will simply use the new settings.
      if (deck.phases.get().queue.status !== 'done') continue;

      shared.setUpdate({
        reindex: need === 'reindex',
        stage: 'requeueing',
        message: describeUpdate(need),
      });
      const swapped = await deck.queue.replaceWithFresh(startupTarget(), (progress) => {
        shared.setUpdate({
          reindex: need === 'reindex',
          stage: 'requeueing',
          message: `${describeUpdate(need)} (${progress.current}/${progress.target} ready)`,
        });
      });
      if (swapped) {
        logger.info(`${deckPrefix(deck)}the new settings are queued behind the next two videos`);
      }
    }
    // Each batch was only big enough to start on; the rest refills as usual.
    kickBuilder();
  };

  /** Runs owed updates one after another until none is left. */
  const runUpdates = async (): Promise<void> => {
    for (;;) {
      const need = pendingUpdate.get();
      if (need === null) break;

      const outcome = await busy.runExclusive(async (): Promise<true> => {
        pendingUpdate.set(null);
        await applyUpdate(need);
        return true;
      });
      // Another step holds the lock - a scan, the queue step. The update waits
      // for it rather than being dropped, since nothing else would apply it.
      if (outcome === null) await system.delay(UPDATE_WAIT_INTERVAL);
    }
    shared.setUpdate(null);
    // An index the update brought back from an error may have a queue to start.
    continueAfterIndex();
  };

  const requestUpdate = (need: UpdateNeed): void => {
    pendingUpdate.update((previous) => (previous === 'reindex' ? 'reindex' : need));
    const owed = pendingUpdate.get() ?? need;
    const current = shared.get().update;
    shared.setUpdate({
      reindex: owed === 'reindex' || (current !== null && current.reindex),
      stage: current === null ? 'waiting' : current.stage,
      message: describeUpdate(owed),
    });
    if (updating.get()) return;

    updating.set(true);
    void runUpdates()
      .catch((thrown: unknown) => {
        logger.error('applying the settings change failed', thrown);
        pendingUpdate.set(null);
        shared.setUpdate(null);
      })
      .then(() => {
        updating.set(false);
      });
  };

  /** Remembers which deck is selected, so a restart comes back to it. */
  const saveActiveDeck = async (): Promise<void> => {
    const directory = await fileSystem.ensureDirectory(paths.cacheDirectory);
    if (!directory.ok) return;
    const written = await fileSystem.writeJsonAtomically(paths.activeDeckFile, {
      deckId: activeDeckId.get(),
    });
    if (!written.ok) {
      logger.debug(`could not save the selected deck: ${written.error.message}`);
    }
  };

  const selectDeck = (deck: Deck): void => {
    if (activeDeckId.get() === deck.id) return;
    activeDeckId.set(deck.id);
    logger.info(`selected the deck ${deck.name()}`);
    void saveActiveDeck();
    // The builder decides its order afresh at its next step; this only makes
    // sure it is running, and that the deck's step no longer reads "not started".
    enlist(deck);
    if (queueRequested.get()) kickBuilder();
  };

  /** Throws away what a deleted deck had prepared, in memory and on disk. */
  const discardDeck = async (deck: Deck): Promise<void> => {
    deck.dispose();
    await deck.queue.clear();
    await deck.persistence.clear();
    await deck.videoIndex.clear();
    logger.info(`removed the deck ${deck.name()} and what was prepared for it`);
  };

  /** Brings the list of decks in line with the settings: new ones in, deleted ones out. */
  const reconcileDecks = (next: AppConfig): void => {
    const existing = decks.get();
    const kept = next.decks.map(
      (entry) => existing.find((deck) => deck.id === entry.id) ?? createDeck(entry.id),
    );
    const removed = existing.filter((deck) => kept.indexOf(deck) === -1);
    decks.set(kept);

    for (const deck of removed) {
      void discardDeck(deck).catch((thrown: unknown) => {
        logger.error(`could not clean up after the deck ${deck.id}`, thrown);
      });
    }

    // The selected deck was deleted: the first one takes over.
    if (findDeck(next, activeDeckId.get()) === null) {
      const first = kept[0];
      if (first !== undefined) selectDeck(first);
    }
    // A rename changes nothing the stores would notice.
    publish();
  };

  const handleConfigChange = (next: AppConfig): void => {
    const previous = lastConfig.get();
    lastConfig.set(next);
    // Deliberately not touching the session's auto-queue and auto-play: those
    // are this session's own choices, made on the start screen, and the
    // `startup` settings are only the defaults a new session begins with.

    reconcileDecks(next);

    // Nobody has asked for an index yet. Whenever they do, it reads the
    // configuration as it is then, so there is nothing to bring up to date.
    if (!indexRequested.get()) {
      logger.debug('configuration changed before the first index');
      return;
    }

    // Each deck is asked on its own, against the settings as it sees them, so
    // a directory added to one deck costs the others nothing. `needsRebuild`
    // compares an index against exactly the settings that decide what it
    // contains, so editing a timeout or a colour does not cost the user a full
    // re-scan; switching the length bias on costs a measurement only if lengths
    // are missing.
    let need: UpdateNeed | null = null;
    for (const deck of decks.get()) {
      const before = findDeck(previous, deck.id);
      const after = findDeck(next, deck.id);
      if (after === null) continue;
      const impact =
        before === null
          ? 'reindex'
          : classifyLibraryChange(toLibraryConfig(previous, before), toLibraryConfig(next, after));
      const reindex =
        impact === 'reindex' ||
        deck.videoIndex.needsRebuild() ||
        deck.videoIndex.needsMeasurement();
      if (reindex) {
        deck.requeueOwed.set(true);
        need = 'reindex';
      } else if (impact === 'requeue' && deck.phases.get().queue.status === 'done') {
        deck.requeueOwed.set(true);
        if (need === null) need = 'requeue';
      }
    }

    if (need === null) {
      logger.debug('configuration changed; nothing already prepared is affected');
      return;
    }
    logger.info(
      need === 'reindex'
        ? 'the settings change needs a re-index and a fresh queue'
        : 'the settings change needs a fresh queue',
    );
    requestUpdate(need);
  };

  /** The deck selected when the last run ended, if it still exists. */
  const restoreActiveDeck = async (): Promise<void> => {
    if (!(await fileSystem.exists(paths.activeDeckFile))) return;
    const read = await fileSystem.readJson(paths.activeDeckFile);
    if (!read.ok) return;
    const saved = readProperty(read.value, 'deckId');
    if (typeof saved !== 'string') return;
    if (decks.get().some((deck) => deck.id === saved)) activeDeckId.set(saved);
  };

  const start = async (): Promise<void> => {
    const current = config();
    lastConfig.set(current);
    shared.setAutoQueue(current.startup.autoQueueAfterIndex);
    shared.setAutoPlay(current.startup.autoPlayAfterQueue);

    const first = decks.get()[0];
    if (first !== undefined) activeDeckId.set(first.id);
    await restoreActiveDeck();

    unwatchConfig.set(
      configService.watch((next) => {
        handleConfigChange(next);
      }),
    );

    // Nothing is scanned or transcoded here. Indexing a large library and
    // transcoding the first videos takes minutes and a lot of CPU, so it waits
    // to be asked for; what the last run already did is only loaded back.
    if (!current.startup.restoreOnLaunch) {
      logger.info('session started; waiting for the index to be requested');
      return;
    }
    void busy
      .runExclusive(restoreOnLaunch)
      .then((restored) => {
        // After the lock is released, or the queue step would find it held.
        if (restored === true) {
          continueAfterIndex();
          checkSoonIfOwed();
        }
      })
      .catch((thrown: unknown) => {
        logger.error('restoring the saved index and queue failed', thrown);
        for (const deck of decks.get()) {
          deck.phases.reset('index');
          deck.phases.reset('queue');
        }
      });
  };

  const shutdown = async (): Promise<void> => {
    logger.info('shutting down session');

    // Timers first, so nothing writes the state files behind the final save.
    clearTimers();
    unwatchConfig.get()?.();
    unwatchConfig.set(null);

    // Then the children. Both hosts end in an immediate `exit`, which does not
    // reap a running ffmpeg, so a quit during a fill used to leave one behind
    // burning CPU on a transcode nothing would ever collect.
    media.shutdown();

    // Deliberately no queue.clear(): the state just saved points at those temp
    // files, and the legacy Electron path deleted them on quit and so threw
    // away every transcode it had just promised to restore.
    await persistState();
    logger.info('session state saved');
  };

  const timeUntilNextIndexUpdate = (): number | null => {
    const lastUpdate = stats.get().lastIndexUpdate;
    if (lastUpdate === null) return null;

    const dueAt = new Date(lastUpdate).getTime() + config().video.updateInterval;
    if (!isFiniteNumber(dueAt)) return null;
    return Math.max(0, dueAt - clock.now());
  };

  /** The last publication, or null once it has aged past its lifetime. */
  const currentLeaderState = (): LeaderState | null => {
    const state = leaderState.get();
    if (state === null) return null;
    return clock.now() - state.anchorMs > LEADER_STATE_LIFETIME_MS ? null : state;
  };

  /** The deck a client named, or the selected one when it named none we have. */
  const deckFor = (deckId: string | undefined): Deck =>
    (deckId === undefined ? undefined : decks.get().find((deck) => deck.id === deckId)) ??
    activeDeck();

  const takeNextVideo = (deckId?: string): PreprocessedVideo | null => {
    const video = deckFor(deckId).queue.takeNext();
    if (video === null) return null;

    rememberHandedOut(video);
    stats.increment('videosPlayed');
    // The queue has a gap now; the builder fills it, selected deck first.
    if (queueRequested.get()) kickBuilder();
    return video;
  };

  /** Stepping back also removes the video from history, so it needs the same cover. */
  const takePreviousVideo = (): PreprocessedVideo | null => {
    const video = history.takePrevious();
    if (video === null) return null;

    rememberHandedOut(video);
    return video;
  };

  const isPreprocessing = (): boolean => decks.get().some((deck) => deck.queue.isFilling());

  const activeGauge = (): { readonly current: number; readonly target: number } => ({
    current: activeDeck().queue.size(),
    target: config().video.preprocessedQueueSize,
  });

  return {
    config,
    videoPaths,

    status: () => ({
      pipeline: compose(),
      preprocessedQueue: activeGauge(),
      isPreprocessing: isPreprocessing(),
      totalVideos: activeDeck().videoIndex.count(),
      queueGeneration: activeDeck().queue.batch(),
      configRevision: configService.revision(),
    }),

    detailedStats: () => {
      const video = config().video;
      return {
        preprocessedQueue: activeGauge(),
        playbackQueueTarget: video.playbackQueueSize,
        playbackQueueInitializationThreshold: video.playbackQueueInitializationThreshold,
        history: history.gauges(),
        indexUpdateInterval: video.updateInterval,
        lastIndexUpdate: stats.get().lastIndexUpdate,
        timeUntilNextUpdate: timeUntilNextIndexUpdate(),
        isPreprocessing: isPreprocessing(),
        session: stats.get(),
      };
    },

    pipeline: compose,
    onPipelineChange: (listener) => published.subscribe((state) => listener(state)),

    startIndex,
    startQueue,
    clearIndex: () => exclusively('clearing the index', runClearIndex),
    clearQueue: () => exclusively('clearing the queue', runClearQueue),
    requeue: () => exclusively('requeueing', runRequeue),
    setAutoQueue: (enabled) => {
      shared.setAutoQueue(enabled);
      // Switched on after the index had already finished: there is nothing
      // left for it to wait for.
      if (enabled && activeDeck().phases.get().index.status === 'done') continueAfterIndex();
    },
    setAutoPlay: (enabled) => {
      shared.setAutoPlay(enabled);
    },
    setActiveDeck: (deckId) => {
      const deck = decks.get().find((candidate) => candidate.id === deckId);
      if (deck === undefined) {
        logger.warn(`ignoring a request to select the deck ${deckId}: there is none by that id`);
        return;
      }
      selectDeck(deck);
    },

    takeNextVideo,
    takePreviousVideo,
    ensurePlayable: (video) => activeDeck().queue.ensurePlayable(video),

    recordVideoEnded: (video) => {
      history.recordPlayed(video);
    },

    recordVideoError: (message) => {
      // A failed video is skipped, not fatal, so this is a warning however
      // loudly the client shouted about it.
      logger.warn(`client reported a playback error: ${message}`);
      stats.increment('videosSkippedByError');
    },

    /**
     * The outgoing video is recorded here rather than by a separate call from
     * the client, which is what the legacy `addToHistory` request was for: two
     * round trips that had to arrive in order to leave history consistent.
     */
    recordManualSkip: (video) => {
      if (video !== null) history.recordPlayed(video);
      stats.increment('videosSkippedManually');
    },

    recordReturnToPrevious: (video) => {
      if (video !== null) history.recordPlayed(video);
      stats.increment('videosReturnedToPrevious');
    },

    syncPlaybackQueue: (videos, deckId) => {
      const deck = deckFor(deckId);
      deck.mirroredQueue.set([...videos]);
      logger.debug(`client mirrored ${videos.length} queued videos for ${deck.name()}`);
    },

    toggleArchiveFlag: (video) => archiveFlags.toggle(video),
    toggleFavorite: (video) => favorites.toggle(video),

    publishLeaderState: (published) => {
      // Stamped with the server's clock, never the leader's. That single
      // rewrite is what lets a follower whose own clock is hours out still
      // converge: every screen measures against the one clock they share.
      leaderState.set({
        ...published,
        sequence: (leaderState.get()?.sequence ?? 0) + 1,
        anchorMs: clock.now(),
      });
    },

    leaderState: () => currentLeaderState(),
    onLeaderStateChange: (listener) =>
      leaderState.subscribe((state) => {
        if (state !== null) listener(state);
      }),

    locatePlayable: async (video) =>
      (await fileSystem.exists(video.processedPath)) ? video : null,

    start,
    shutdown,
  };
};
