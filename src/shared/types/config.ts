import type { DecodeIssue } from '../util/decode';
import type { NormalizedTimeCondition } from './time';

export type PerformanceMode = 'quiet' | 'balanced' | 'performance';
export type ProcessPriority = 'low' | 'normal' | 'high';
export type NormalizationPresetName = 'light' | 'medium' | 'strong' | 'broadcast';
export type AudioCodecName = 'aac' | 'ac3' | 'eac3';
export type LogLevelName = 'debug' | 'info' | 'warn' | 'error';

export const PERFORMANCE_MODES: readonly PerformanceMode[] = ['quiet', 'balanced', 'performance'];
export const PROCESS_PRIORITIES: readonly ProcessPriority[] = ['low', 'normal', 'high'];
export const NORMALIZATION_PRESET_NAMES: readonly NormalizationPresetName[] = [
  'light',
  'medium',
  'strong',
  'broadcast',
];
export const AUDIO_CODEC_NAMES: readonly AudioCodecName[] = ['aac', 'ac3', 'eac3'];
export const LOG_LEVEL_NAMES: readonly LogLevelName[] = ['debug', 'info', 'warn', 'error'];

/** Which end of the length range the length bias favours. */
export type LengthBiasDirection = 'shorter' | 'longer';
export const LENGTH_BIAS_DIRECTIONS: readonly LengthBiasDirection[] = ['shorter', 'longer'];

/**
 * One regular source directory.
 *
 * In config.json an entry may be a bare path, which is a directory with the
 * neutral bias of 1, or an object naming the bias explicitly.
 */
export interface DirectoryConfig {
  readonly directory: string;
  /**
   * Relative weight when choosing which directory the next video comes from:
   * a bias of 2 is twice the weight of a bias of 1. By default the weight is
   * also scaled by how many videos the directory holds, so equal biases leave
   * every video equally likely; with `selection.scaleBiasByDirectorySize` off,
   * equal biases make every directory equally likely instead. Zero means the
   * directory is only drawn from once every other one has nothing left.
   */
  readonly bias: number;
}

/**
 * A named library: its own directories and their biases, and with them its own
 * index and its own queues. One deck is selected at a time and is the one videos
 * are drawn from; the others are kept indexed and queued so switching is quick.
 */
export interface DeckConfig {
  /**
   * What the deck's cache files and the protocol call it. Letters, digits, `-`
   * and `_` only, and never changed by renaming the deck, so a rename keeps the
   * index and the queue already built.
   */
  readonly id: string;
  readonly name: string;
  readonly directories: readonly DirectoryConfig[];
}

/** The id and name of the deck a config file without `decks` is read as. */
export const MAIN_DECK_ID = 'main';
export const MAIN_DECK_NAME = 'Main';

export interface SeasonalDirectoryConfig {
  /** Absolute or project-relative directory scanned only while conditions hold. */
  readonly directory: string;
  /** Probability in the range 0..1 that this directory wins once it is active. */
  readonly likelihood: number;
  readonly conditions: NormalizedTimeCondition;
  /** Free-form note carried through from the config file, purely documentary. */
  readonly comment: string | null;
}

export interface ServerNetworkConfig {
  readonly enabled: boolean;
  readonly port: number;
  readonly host: string;
  readonly autoOpenBrowser: boolean;
  /**
   * Cross-origin pages allowed to call the API, as full origins.
   *
   * The browser client is served by this server, so its requests are
   * same-origin and never consult this list at all. The webOS app is the one
   * real cross-origin client: it runs from `file://`, which sends the literal
   * origin `null`, and that is why `null` is the default entry.
   *
   * The list used to be `*`. Since there is no authentication, that meant any
   * page the user happened to have open could drive their player, read the
   * paths of every video in their library, and - before the paths were
   * validated - have files deleted off their disk.
   */
  readonly allowedOrigins: readonly string[];
  /**
   * The shared secret every client must present.
   *
   * Empty means "not chosen yet": the web server generates one on first run and
   * writes it back into config.json rather than serving an unprotected library
   * to whatever else is on the network. Only the web server uses it - the
   * Electron host talks to its own process over IPC and has nothing to
   * authenticate.
   */
  readonly authToken: string;
}

export interface NetworkConfig {
  readonly server: ServerNetworkConfig;
}

export interface VideoConfig {
  /** How often the source directories are re-scanned, in milliseconds. */
  readonly updateInterval: number;
  /** How many transcoded videos the server keeps ready. */
  readonly preprocessedQueueSize: number;
  /** How many videos the client keeps queued for playback. */
  readonly playbackQueueSize: number;
  /** How many videos the client requires before it starts playing. */
  readonly playbackQueueInitializationThreshold: number;
  /** Recent videos reachable with the "previous" command. */
  readonly playbackHistorySize: number;
  /** Long-term history retained on disk. */
  readonly persistedHistorySize: number;
}

export interface CpuLimitingConfig {
  readonly enabled: boolean;
  readonly maxThreads: number;
  /** Pause inserted before each transcode, in milliseconds. */
  readonly processingDelay: number;
  readonly threadQueueSize: number;
  readonly priority: ProcessPriority;
}

export interface PerformancePreset {
  readonly maxThreads: number;
  readonly processingDelay: number;
  readonly threadQueueSize: number;
  readonly priority: ProcessPriority;
}

export interface PerformanceConfig {
  readonly mode: PerformanceMode;
  /**
   * How many videos are prepared at once. The audio filters mostly keep one
   * core busy each, so two files side by side finish far sooner than one
   * file given twice the threads.
   */
  readonly parallelTranscodes: number;
  readonly cpuLimiting: CpuLimitingConfig;
  readonly presets: Readonly<Record<PerformanceMode, PerformancePreset>>;
}

export interface StereoUpmixingConfig {
  readonly enabled: boolean;
  readonly rearChannelLevel: number;
  readonly centerChannelLevel: number;
  readonly lfeChannelLevel: number;
}

/** EBU R128 loudness parameters handed to the ffmpeg loudnorm filter. */
export interface LoudnessTarget {
  readonly targetLufs: number;
  readonly truePeak: number;
  readonly loudnessRange: number;
}

export interface NormalizationConfig extends LoudnessTarget {
  readonly enabled: boolean;
  readonly strength: NormalizationPresetName;
  readonly dualMono: boolean;
  readonly presets: Readonly<Record<NormalizationPresetName, LoudnessTarget>>;
}

export interface CodecPreferencesConfig {
  readonly multichannel: AudioCodecName;
  readonly stereo: AudioCodecName;
  readonly multichannelBitrate: number;
  readonly stereoBitrate: number;
}

export interface AudioCompatibilityConfig {
  readonly preserveOriginalIfMultichannel: boolean;
  readonly forceAac: boolean;
}

export interface AudioConfig {
  readonly surroundProcessingEnabled: boolean;
  readonly outputChannels: number;
  readonly stereoUpmixing: StereoUpmixingConfig;
  readonly normalization: NormalizationConfig;
  readonly codecPreferences: CodecPreferencesConfig;
  readonly compatibility: AudioCompatibilityConfig;
}

/** Every duration is in milliseconds. */
export interface TimeoutsConfig {
  readonly videoLoadTimeout: number;
  readonly videoTestTimeout: number;
  readonly initializationRetryDelay: number;
  readonly backgroundRecoveryDelay: number;
  readonly queueMonitorInterval: number;
  readonly periodicCleanupInterval: number;
  readonly periodicSaveInterval: number;
  readonly commandCooldown: number;
  readonly crossfadeBufferTime: number;
  readonly crossfadeMinDuration: number;
  readonly queueRefillDelay: number;
  readonly backgroundFillDelay: number;
  readonly backgroundFillRetryDelay: number;
  readonly errorRecoveryDelay: number;
  readonly debugUpdateInterval: number;
  readonly statusDisplayDuration: number;
  readonly connectionTimeout: number;
  readonly browserOpenDelay: number;
  /** How often the client mirrors its playback queue to the server. */
  readonly queueSyncInterval: number;
  /**
   * How long one ffmpeg run may take before it is killed. A transcode has no
   * deadline of its own, and the queue fill is exclusive, so a single child that
   * stops making progress - a broken file, a network source that stalls - would
   * otherwise hold the fill lock for the life of the process and the queue would
   * never be topped up again.
   */
  readonly transcodeTimeout: number;
  /** How long `ffprobe` may take. It reads headers, so it is far quicker. */
  readonly probeTimeout: number;
  /**
   * How long a signed stream URL stays usable.
   *
   * Generously long on purpose. The URL is signed when the video is handed to a
   * client, not when it is played, and a client holds a queue of them - with a
   * 50-deep queue and a viewer who pauses overnight, the last one in the queue
   * may not be played for many hours. Shortening this does not buy much on a
   * LAN: anyone who can read the URL can already reach the server.
   */
  readonly streamUrlLifetime: number;
}

export interface RetriesConfig {
  readonly maxInitializationAttempts: number;
  readonly maxQueueBuildAttempts: number;
}

export interface SystemConfig {
  readonly tempDirectory: string;
  readonly cacheDirectory: string;
  /**
   * Where `npm run archive` moves the videos flagged from the player.
   *
   * Kept out of the scan even when it sits inside a source directory, since the
   * point of archiving a video is that it stops coming round again.
   */
  readonly archiveDirectory: string;
  readonly logLevel: LogLevelName;
  /** Whether config.json is watched for changes while the app runs. */
  readonly enableFileWatcher: boolean;
}

export interface FilesConfig {
  /** Lower-case extensions including the leading dot. */
  readonly supportedVideoExtensions: readonly string[];
  /**
   * Whether indexing descends into the subfolders of each configured
   * directory. Off by default: only the files directly inside it are indexed,
   * and a subfolder is added as a directory of its own when it should play.
   */
  readonly recursive: boolean;
}

/**
 * Still images, played as clips of a fixed length.
 *
 * An image is rendered into a short silent video when it is preprocessed, so
 * everything downstream - the queue, crossfades, streaming, multi-screen sync -
 * handles it exactly as it handles a video.
 */
export interface ImagesConfig {
  /** Whether images are indexed at all. */
  readonly enabled: boolean;
  /** How long an image stays on screen, in milliseconds. */
  readonly displayDuration: number;
  /** Lower-case extensions including the leading dot. */
  readonly extensions: readonly string[];
}

export interface CrossfadeConfig {
  readonly enabled: boolean;
  /** Nominal crossfade length in milliseconds. */
  readonly duration: number;
}

export interface BlurConfig {
  readonly enabled: boolean;
  /** Peak blur radius in CSS pixels. */
  readonly maxAmount: number;
}

export interface UiConfig {
  readonly infoDuration: number;
  readonly errorDuration: number;
  readonly tempInfoDuration: number;
  readonly startFullscreen: boolean;
  readonly showErrorToast: boolean;
}

export interface PlaybackConfig {
  readonly skipSeconds: number;
  readonly speedIncrement: number;
  readonly minSpeed: number;
  readonly maxSpeed: number;
}

/**
 * Tilts selection towards shorter or longer videos.
 *
 * The weight is a power of the length, with the exponent chosen so that the
 * most favoured video in the library is exactly `maxRatio` times as likely as
 * the least favoured one. A power rather than a straight line because lengths
 * compare by ratio: one three-hour film would otherwise flatten every
 * difference between a three-minute and a thirty-minute video.
 */
export interface LengthBiasConfig {
  readonly enabled: boolean;
  readonly favor: LengthBiasDirection;
  /** How many times likelier the most favoured length is than the least. */
  readonly maxRatio: number;
}

export interface SelectionConfig {
  /**
   * Whether a directory's chances grow with the number of videos it holds.
   *
   * On (the default), each video weighs its directory's bias, so with equal
   * biases every video is equally likely and a directory of a thousand comes
   * round a hundred times as often as a directory of ten - how the player
   * behaved before biases existed. Off, each directory weighs its bias alone,
   * so with equal biases a directory of ten comes round as often as one of a
   * thousand.
   */
  readonly scaleBiasByDirectorySize: boolean;
  /**
   * The bias of the favorites, which take part in selection as one more
   * directory on top of their own: with the default of 3 and size scaling on,
   * a favorite comes round four times as often as it otherwise would. Zero
   * gives them no extra share.
   */
  readonly favoritesBias: number;
  readonly lengthBias: LengthBiasConfig;
}

/**
 * What the start screen does on its own.
 *
 * Nothing is indexed until somebody asks; these two only chain the later steps
 * onto the earlier ones once they have been asked for.
 */
export interface StartupConfig {
  /** Start preparing the queue as soon as indexing completes. */
  readonly autoQueueAfterIndex: boolean;
  /** Start playing as soon as the queue is ready. */
  readonly autoPlayAfterQueue: boolean;
  /**
   * Load the saved index and queue as soon as the app starts, so a restart
   * carries on where it left off without pressing Index and Queue again. Only
   * an index that still matches the settings is loaded; one that does not
   * waits to be re-indexed as before.
   */
  readonly restoreOnLaunch: boolean;
  /**
   * Hold Play back until every deck has enough prepared to start on, rather
   * than only the selected one. Off by default: the selected deck is prepared
   * first, and the others catch up behind the video that is playing.
   */
  readonly waitForAllDecks: boolean;
}

/**
 * Everything a key or a controller button can be bound to, named as it appears
 * under `controls.keyboard` and `controls.gamepad` in config.json.
 */
export type ControlAction =
  | 'playPause'
  | 'next'
  | 'previous'
  | 'restart'
  | 'toggleLoop'
  | 'toggleMute'
  | 'toggleCrossfade'
  | 'toggleBlur'
  | 'speedUp'
  | 'speedDown'
  | 'resetSpeed'
  | 'skipForward'
  | 'skipBackward'
  | 'showInfo'
  | 'showTitle'
  | 'toggleArchive'
  | 'toggleFavorite'
  | 'toggleDebug'
  | 'toggleControls'
  | 'toggleOptions'
  | 'nextDeck'
  | 'previousDeck'
  | 'returnToMenu'
  | 'exit';

export const CONTROL_ACTIONS: readonly ControlAction[] = [
  'playPause',
  'next',
  'previous',
  'restart',
  'toggleLoop',
  'toggleMute',
  'toggleCrossfade',
  'toggleBlur',
  'speedUp',
  'speedDown',
  'resetSpeed',
  'skipForward',
  'skipBackward',
  'showInfo',
  'showTitle',
  'toggleArchive',
  'toggleFavorite',
  'toggleDebug',
  'toggleControls',
  'toggleOptions',
  'nextDeck',
  'previousDeck',
  'returnToMenu',
  'exit',
];

/**
 * The buttons of a controller in the browser's standard layout, named as on an
 * Xbox controller, then the two sticks pushed in each direction.
 */
export const GAMEPAD_BUTTONS: readonly string[] = [
  'A',
  'B',
  'X',
  'Y',
  'LB',
  'RB',
  'LT',
  'RT',
  'View',
  'Menu',
  'LS',
  'RS',
  'DpadUp',
  'DpadDown',
  'DpadLeft',
  'DpadRight',
  'Guide',
  'LeftStickUp',
  'LeftStickDown',
  'LeftStickLeft',
  'LeftStickRight',
  'RightStickUp',
  'RightStickDown',
  'RightStickLeft',
  'RightStickRight',
];

/** The keys or buttons bound to each action. An empty list leaves it unbound. */
export type ControlBindings = Readonly<Record<ControlAction, readonly string[]>>;

export interface ControlsConfig {
  /** Key names: a character such as `N` or `?`, or a name such as `Space` or `ArrowUp`. */
  readonly keyboard: ControlBindings;
  /** Names from `GAMEPAD_BUTTONS`. */
  readonly gamepad: ControlBindings;
}

/**
 * The fully resolved configuration. Every field is present and validated, so
 * consumers never need fallbacks: parsing happens exactly once, at the edge.
 */
export interface AppConfig {
  /** Never empty: a file that names no deck is read as one deck called Main. */
  readonly decks: readonly DeckConfig[];
  readonly seasonalDirectories: readonly SeasonalDirectoryConfig[];
  readonly selection: SelectionConfig;
  readonly startup: StartupConfig;
  readonly network: NetworkConfig;
  readonly video: VideoConfig;
  readonly performance: PerformanceConfig;
  readonly audio: AudioConfig;
  readonly timeouts: TimeoutsConfig;
  readonly retries: RetriesConfig;
  readonly system: SystemConfig;
  readonly files: FilesConfig;
  readonly images: ImagesConfig;
  readonly crossfade: CrossfadeConfig;
  readonly blur: BlurConfig;
  readonly ui: UiConfig;
  readonly playback: PlaybackConfig;
  readonly controls: ControlsConfig;
}

/**
 * The subset of the configuration a browser client needs. Source directories,
 * ffmpeg tuning and filesystem paths never leave the server.
 */
export type ClientConfig = Pick<
  AppConfig,
  'video' | 'timeouts' | 'retries' | 'crossfade' | 'blur' | 'ui' | 'playback' | 'controls'
>;

export const toClientConfig = (config: AppConfig): ClientConfig => ({
  video: config.video,
  timeouts: config.timeouts,
  retries: config.retries,
  crossfade: config.crossfade,
  blur: config.blur,
  ui: config.ui,
  playback: config.playback,
  controls: config.controls,
});

/** A single problem found while normalising a user config file. */
export type ConfigIssue = DecodeIssue;

/**
 * The settings as one deck sees them: everything shared, plus that deck's own
 * directories. An index and a queue belong to one deck, so this is what they
 * are handed, and neither needs to know that other decks exist.
 */
export type LibraryConfig = AppConfig & { readonly directories: readonly DirectoryConfig[] };

export const toLibraryConfig = (config: AppConfig, deck: DeckConfig): LibraryConfig => ({
  ...config,
  directories: deck.directories,
});

/** The settings as the first deck sees them, which is the whole of a one-deck library. */
export const mainLibrary = (config: AppConfig): LibraryConfig =>
  toLibraryConfig(
    config,
    config.decks[0] ?? { id: MAIN_DECK_ID, name: MAIN_DECK_NAME, directories: [] },
  );

/** The deck with this id, or null when the settings have none. */
export const findDeck = (config: Pick<AppConfig, 'decks'>, id: string): DeckConfig | null => {
  for (let index = 0; index < config.decks.length; index += 1) {
    const deck = config.decks[index];
    if (deck !== undefined && deck.id === id) return deck;
  }
  return null;
};

/** The paths of one deck's source directories, without their biases. */
export const directoryPaths = (config: Pick<LibraryConfig, 'directories'>): readonly string[] =>
  config.directories.map((entry) => entry.directory);

/** The source directories of every deck, which is what a path may be inside. */
export const allDirectoryPaths = (config: Pick<AppConfig, 'decks'>): readonly string[] => {
  const paths: string[] = [];
  for (let index = 0; index < config.decks.length; index += 1) {
    const deck = config.decks[index];
    if (deck === undefined) continue;
    for (let at = 0; at < deck.directories.length; at += 1) {
      const entry = deck.directories[at];
      if (entry !== undefined) paths.push(entry.directory);
    }
  }
  return paths;
};
