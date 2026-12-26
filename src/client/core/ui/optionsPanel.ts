import { DEFAULT_CONFIG } from '../../../shared/config/defaults';
import { requiresRestart } from '../../../shared/config/patch';
import {
  AUDIO_CODEC_NAMES,
  LENGTH_BIAS_DIRECTIONS,
  LOG_LEVEL_NAMES,
  NORMALIZATION_PRESET_NAMES,
  PERFORMANCE_MODES,
  PROCESS_PRIORITIES,
  type ConfigIssue,
  type DeckConfig,
  type DirectoryConfig,
} from '../../../shared/types/config';
import type { Logger } from '../../../shared/types/logging';
import type { PlayerApi } from '../../../shared/types/protocol';
import { attemptAsync } from '../../../shared/types/result';
import type { ConfigPatch, EditableConfig, LogRecord } from '../../../shared/types/settings';
import {
  INITIAL_PIPELINE_STATE,
  type DeckStatus,
  type PhaseState,
  type PipelineState,
  type ServiceStatus,
} from '../../../shared/types/status';
import { canonicalGamepadButton, canonicalKeyName } from '../../../shared/input/bindings';
import { formatPercent } from '../../../shared/util/format';
import { isPlainObject, readPath } from '../../../shared/util/objects';
import { setClass } from '../dom/elements';
import { isEditableTarget } from '../input/keyboard';

/**
 * `start` is the screen the app boots into: nothing is playing, and Play is
 * what leaves it. `playback` is the same panel opened over a video with the
 * options key, where Play becomes the way back to the video.
 */
export type PanelMode = 'start' | 'playback';

/**
 * What a controller asks of the panel. The arrows move between controls (left
 * and right instead change a drop-down), `activate` presses or toggles the
 * focused one, and the section moves jump between section headings.
 */
export type PanelInput =
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'activate'
  | 'next-section'
  | 'previous-section';

export interface OptionsPanelDeps {
  readonly root: Document;
  readonly container: HTMLElement;
  /** Shown over everything while a settings change is being worked in. */
  readonly banner: HTMLElement;
  readonly api: Pick<
    PlayerApi,
    | 'startIndex'
    | 'startQueue'
    | 'clearIndex'
    | 'clearQueue'
    | 'requeue'
    | 'setAutoQueue'
    | 'setAutoPlay'
    | 'getEditableConfig'
    | 'saveConfig'
    | 'getRecentLog'
  >;
  readonly logger: Logger;
  /** Play was pressed with a queue ready to play from. */
  readonly onPlay: () => void;
  /** The way back to the video, in playback mode. */
  readonly onClose: () => void;
  /** Stop playing and go back to the start screen, in playback mode. */
  readonly onStop: () => void;
  /** A deck was picked from the list; the app tells the server. */
  readonly onSelectDeck: (deckId: string) => void;
  /** A save went through; the app re-reads the settings it plays with. */
  readonly onSaved: () => void;
  /** Only where there is a server to change, i.e. the TV. */
  readonly onChangeServer?: () => void;
  /**
   * Whether the arrow keys move between controls. The TV has a direction pad
   * and nothing else, while a keyboard has Tab and needs its arrows for text.
   */
  readonly arrowNavigation: boolean;
  /**
   * A follower plays whatever the leading screen plays, so it can start the
   * moment it is asked: there is no queue of its own to wait for.
   */
  readonly playAlwaysReady: boolean;
}

export interface OptionsPanel {
  readonly show: () => void;
  readonly hide: () => void;
  readonly isVisible: () => boolean;
  readonly setMode: (mode: PanelMode) => void;
  readonly applyPipeline: (state: PipelineState) => void;
  readonly applyStatus: (status: ServiceStatus) => void;
  /** The settings changed somewhere else; re-read them unless mid-edit. */
  readonly notifyRevision: (revision: number) => void;
  /** A line under the steps, for what the app itself has to say. */
  readonly showMessage: (message: string, isError: boolean) => void;
  /** A controller's input while the panel is open. */
  readonly navigate: (input: PanelInput) => void;
  readonly cleanup: () => void;
}

const HIDDEN_CLASS = 'hidden';
/** Where this screen remembers whether the steps clear or redo once done. */
const REDO_PREFERENCE_KEY = 'videojuke.stepButtonsRedo';
/** How long a Clear button waits for the second press that confirms it. */
const CONFIRM_WINDOW_MS = 4000;
/**
 * How long a deck picked here is shown as selected whatever the server says: a
 * status already on its way when it was picked still names the old one.
 */
const DECK_CHOICE_GRACE_MS = 5000;

/** How long the notice of a settings change being applied stays up. */
const UPDATE_BANNER_MS = 6000;
/** How often the log is re-read while the panel is open. */
const LOG_POLL_INTERVAL_MS = 2000;
/** Rows kept in the log; the server keeps the same number. */
const LOG_ROW_LIMIT = 200;

const KEY_UP = 38;
const KEY_DOWN = 40;
const KEY_LEFT = 37;
const KEY_RIGHT = 39;
const KEY_ENTER = 13;
const KEY_ESCAPE = 27;

/** The top-level sections, most-used first; anything new is appended. */
const SECTION_ORDER: readonly (readonly [string, string])[] = [
  ['decks', 'Decks and their directories'],
  ['selection', 'Selection'],
  ['images', 'Images'],
  ['files', 'Files and scanning'],
  ['startup', 'Startup'],
  ['video', 'Queue and history'],
  ['crossfade', 'Crossfade'],
  ['blur', 'Blur'],
  ['playback', 'Playback controls'],
  ['controls', 'Keyboard and controller'],
  ['ui', 'On-screen messages'],
  ['audio', 'Audio'],
  ['performance', 'Transcoding performance'],
  ['seasonalDirectories', 'Seasonal directories'],
  ['timeouts', 'Timeouts (milliseconds)'],
  ['retries', 'Retries'],
  ['system', 'System'],
  ['network', 'Network'],
];

/** Sections open when the panel is first drawn. */
const OPEN_SECTIONS: readonly string[] = ['decks', 'selection', 'images', 'files', 'startup'];

/** Fields the panel never shows. The token is the key to the API itself. */
const HIDDEN_PATHS: readonly string[] = ['network.server.authToken'];

/** Text-valued settings that only take one of a few values. */
const choicesFor = (path: string): readonly string[] | null => {
  if (path === 'selection.lengthBias.favor') return LENGTH_BIAS_DIRECTIONS;
  if (path === 'performance.mode') return PERFORMANCE_MODES;
  if (path === 'audio.normalization.strength') return NORMALIZATION_PRESET_NAMES;
  if (path === 'system.logLevel') return LOG_LEVEL_NAMES;
  if (path === 'audio.codecPreferences.multichannel') return AUDIO_CODEC_NAMES;
  if (path === 'audio.codecPreferences.stereo') return AUDIO_CODEC_NAMES;
  if (/(^|\.)priority$/.test(path)) return PROCESS_PRIORITIES;
  return null;
};

const HINTS: Readonly<Record<string, string>> = {
  decks:
    'A deck is a library of its own: its directories, its index and its queues. Every deck is ' +
    'kept indexed and queued, and the one selected at the top of this panel is the one videos ' +
    'are drawn from. The bias sets how often a directory is chosen against the others: 2 counts twice as ' +
    'much as 1, and 0 means only once the others have nothing left. Whether a bigger ' +
    'directory also comes round more often is set under Selection.',
  'selection.scaleBiasByDirectorySize':
    'On: a directory is chosen in proportion to its bias times the videos it holds, so with ' +
    'equal biases every video is equally likely. Off: with equal biases every directory is ' +
    'equally likely, however many videos it holds.',
  'selection.favoritesBias':
    'Favorites (S, or B on a controller, adds or removes the video on screen) are drawn as one ' +
    'more directory with this bias, on top of their own. With 15 and the setting above on, a ' +
    'favorite comes round 16 times as often as before; 0 gives them nothing extra.',
  'selection.lengthBias.enabled':
    'Make videos more or less likely to be picked by their length. Lengths are measured ' +
    'while indexing, so switching this on the first time re-indexes the library.',
  'selection.lengthBias.favor': 'Which end of the length range is favoured.',
  'selection.lengthBias.maxRatio':
    'How many times likelier the most favoured length is than the least favoured one.',
  'images.enabled':
    'Index pictures as well as videos. Each one is shown for the display duration and ' +
    'then playback moves on.',
  'images.displayDuration': 'How long each picture stays on screen, in milliseconds.',
  'images.extensions':
    'An animated GIF plays through once instead of for the display duration; an animated ' +
    'WebP is shown as its first frame. Changing this list re-indexes the library.',
  'files.recursive':
    'Also index everything in the subfolders of each directory. Off, only the files ' +
    'directly inside it are indexed; add a subfolder as a directory of its own to play it.',
  'files.supportedVideoExtensions': 'Changing this list re-indexes the library.',
  'startup.autoQueueAfterIndex':
    'The default for each new session. The toggle on the Queue button changes only this one.',
  'startup.autoPlayAfterQueue':
    'The default for each new session. The toggle on the Play button changes only this one.',
  'startup.waitForAllDecks':
    'Off: Play is ready as soon as the selected deck has videos prepared, and the other decks ' +
    'are prepared behind it. On: Play waits until every deck has videos prepared.',
  'startup.restoreOnLaunch':
    'Load the saved index and queue when VideoJuke starts, so it carries on where it left ' +
    'off. An index that no longer matches the settings still waits for Index.',
  'video.preprocessedQueueSize': 'Transcoded videos the server keeps ready.',
  'video.playbackQueueSize': 'Videos each screen keeps queued ahead of the one playing.',
  'performance.parallelTranscodes':
    'How many videos are prepared at once, 1 to 4. Two side by side finish far sooner ' +
    'than one; use 1 to keep the machine quiet.',
  'video.updateInterval':
    'How often, in milliseconds, the video directories are checked for new and removed ' +
    'videos (300000 is five minutes). The check runs alongside playback, and an index ' +
    'loaded from the cache is also checked shortly after startup.',
  'controls.keyboard':
    'Keys for each action, separated by commas: a letter or digit, a character such as ?, or ' +
    'a name such as Space, Comma, Enter, Escape, ArrowUp, PageDown or F5. Leave an action ' +
    'empty to unbind it.',
  'controls.gamepad':
    'Buttons for each action, separated by commas, named as on an Xbox controller: A, B, X, ' +
    'Y, LB, RB, LT, RT, View, Menu, LS, RS (the sticks pressed in), DpadUp, DpadDown, ' +
    'DpadLeft, DpadRight, and LeftStickUp, RightStickLeft and so on for the sticks. In this ' +
    'panel the D-pad and left stick move, A presses, B goes back, and LB and RB jump ' +
    'between sections, whatever is bound here.',
  seasonalDirectories:
    'Edited as JSON: a list of { "directory", "likelihood", "conditions" } entries.',
};

/** `preprocessedQueueSize` becomes "Preprocessed queue size". */
const humanize = (key: string): string => {
  const spaced = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ');
  const lower = spaced.toLowerCase();
  return lower.charAt(0).toUpperCase() + lower.slice(1);
};

const joinPath = (parent: string, key: string): string =>
  parent === '' ? key : `${parent}.${key}`;

const sameValue = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

/** Nests `{ "a.b": 1 }` into `{ a: { b: 1 } }`, which is what a save takes. */
const toPatch = (changes: Readonly<Record<string, unknown>>): ConfigPatch => {
  const patch: Record<string, unknown> = {};
  const paths = Object.keys(changes);
  for (let index = 0; index < paths.length; index += 1) {
    const path = paths[index] as string;
    const segments = path.split('.');
    let cursor = patch;
    for (let depth = 0; depth < segments.length - 1; depth += 1) {
      const segment = segments[depth] as string;
      const existing = cursor[segment];
      const next: Record<string, unknown> = isPlainObject(existing)
        ? (existing as Record<string, unknown>)
        : {};
      cursor[segment] = next;
      cursor = next;
    }
    cursor[segments[segments.length - 1] as string] = changes[path];
  }
  return patch;
};

/** `12:34:56` out of an ISO timestamp, which is all a scrolling log needs. */
const clockTime = (timestamp: string): string =>
  timestamp.length >= 19 ? timestamp.slice(11, 19) : timestamp;

interface StepView {
  readonly button: HTMLButtonElement;
  readonly status: HTMLElement;
  readonly fill: HTMLElement;
}

/** What a step button does right now, and what it says. */
interface StepAction {
  readonly label: string;
  readonly enabled: boolean;
  /** True when the button is standing in as an auto toggle. */
  readonly toggle: boolean;
  /** True when pressing it throws work away, so it is drawn as a warning. */
  readonly destructive?: boolean;
  readonly pressed: boolean;
  readonly run: (() => void) | null;
}

/**
 * The start screen and the options panel, which are the same thing.
 *
 * Three steps across the top - index, queue, play - then every setting, then the
 * server's recent warnings and errors. A step that is not ready yet turns its
 * button into an auto toggle for the session ("queue as soon as the index is
 * done"), which is separate from the `startup` settings below it: those are only
 * where each new session begins.
 *
 * The form is drawn from the shape of `DEFAULT_CONFIG` rather than written out
 * field by field, so a setting added to the configuration appears here without
 * anyone remembering to add it. Only the few fields that need more than an input
 * - the directory list, the seasonal JSON, the choices - are special-cased.
 */
export const createOptionsPanel = (deps: OptionsPanelDeps): OptionsPanel => {
  const { root, container, banner, api, logger } = deps;

  let visible = false;
  let mode: PanelMode = 'start';
  let pipeline: PipelineState = INITIAL_PIPELINE_STATE;
  let status: ServiceStatus | null = null;
  let loaded: EditableConfig | null = null;
  let loading = false;
  let saving = false;
  /** Changed fields by dotted path, holding the value to save. */
  let changes: Record<string, unknown> = {};
  /** Fields whose input cannot be read as a value, by dotted path. */
  let invalid: Record<string, string> = {};
  /** Each field's row, so issues from a refused save can be shown beside it. */
  let rows: Record<string, HTMLElement> = {};
  /** Each settings section, so one can be opened from elsewhere in the panel. */
  let sections: Record<string, HTMLDetailsElement> = {};
  /** Set when New deck was pressed before the settings had been read. */
  let newDeckWanted = false;
  let lastLogSequence = 0;
  let logTimer: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  const create = <K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] => {
    const element = root.createElement(tag);
    if (className !== undefined) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };

  // --- Skeleton -------------------------------------------------------------

  container.innerHTML = '';
  const content = create('div', 'options-content');
  container.appendChild(content);

  const header = create('div', 'options-header');
  const title = create('h2', 'options-title', 'VideoJuke');
  header.appendChild(title);
  content.appendChild(header);

  const deckBar = create('div', 'options-deckbar');
  const deckLabel = create('label', 'options-deckbar-label', 'Deck');
  const deckSelect = create('select', 'options-input options-deck-select');
  deckSelect.title = 'The deck videos are drawn from';
  const newDeckButton = create('button', 'options-button', 'New deck');
  newDeckButton.type = 'button';
  const stopButton = create('button', 'options-button options-stop hidden', 'Stop and return to menu');
  stopButton.type = 'button';
  deckBar.appendChild(deckLabel);
  deckBar.appendChild(deckSelect);
  deckBar.appendChild(newDeckButton);
  deckBar.appendChild(stopButton);
  content.appendChild(deckBar);

  const steps = create('div', 'options-steps');
  content.appendChild(steps);

  const makeStep = (name: string): StepView => {
    const card = create('div', 'options-step');
    const button = create('button', 'options-step-button', name);
    button.type = 'button';
    const bar = create('div', 'options-step-bar');
    const fill = create('div', 'options-step-fill');
    bar.appendChild(fill);
    const stepStatus = create('div', 'options-step-status');
    card.appendChild(button);
    card.appendChild(bar);
    card.appendChild(stepStatus);
    steps.appendChild(card);
    return { button, status: stepStatus, fill };
  };

  const indexStep = makeStep('Index');
  const queueStep = makeStep('Queue');
  const playStep = makeStep('Play');

  const message = create('div', 'options-message hidden');
  content.appendChild(message);

  const extraActions = create('div', 'options-extra');
  content.appendChild(extraActions);
  if (deps.onChangeServer !== undefined) {
    const changeServer = create('button', 'options-button', 'Change server');
    changeServer.type = 'button';
    const onChangeServer = deps.onChangeServer;
    changeServer.addEventListener('click', () => onChangeServer());
    extraActions.appendChild(changeServer);
  }

  /**
   * Whether a finished step offers to do itself again rather than to clear.
   * Per screen, like the auto toggles, so it lives in this browser's storage
   * rather than in config.json.
   */
  const storage = ((): Storage | null => {
    try {
      return root.defaultView === null ? null : root.defaultView.localStorage;
    } catch {
      return null;
    }
  })();
  let redoMode = storage !== null && storage.getItem(REDO_PREFERENCE_KEY) === 'true';
  /** The step whose Clear was pressed once and awaits the confirming press. */
  let armed: 'index' | 'queue' | null = null;
  let armedTimer: ReturnType<typeof setTimeout> | null = null;

  const disarm = (): void => {
    armed = null;
    if (armedTimer !== null) {
      clearTimeout(armedTimer);
      armedTimer = null;
    }
  };

  const redoLabel = create('label', 'options-redo');
  const redoToggle = create('input', 'options-checkbox');
  redoToggle.type = 'checkbox';
  redoToggle.checked = redoMode;
  redoLabel.appendChild(redoToggle);
  redoLabel.appendChild(
    root.createTextNode(' Finished steps re-index and requeue instead of clearing'),
  );
  redoToggle.addEventListener('change', () => {
    redoMode = redoToggle.checked;
    if (storage !== null) {
      try {
        storage.setItem(REDO_PREFERENCE_KEY, String(redoMode));
      } catch {
        // A full or forbidden store only costs remembering the choice.
      }
    }
    disarm();
    renderSteps();
  });
  extraActions.appendChild(redoLabel);

  const settingsHeading = create('h3', 'options-heading', 'Settings');
  content.appendChild(settingsHeading);
  const settingsNote = create('div', 'options-note');
  content.appendChild(settingsNote);
  const issuesBox = create('div', 'options-issues hidden');
  content.appendChild(issuesBox);
  const form = create('div', 'options-form');
  content.appendChild(form);

  const saveBar = create('div', 'options-savebar');
  const saveButton = create('button', 'options-button options-primary', 'Save settings');
  saveButton.type = 'button';
  const revertButton = create('button', 'options-button', 'Discard changes');
  revertButton.type = 'button';
  const saveStatus = create('span', 'options-save-status');
  saveBar.appendChild(saveButton);
  saveBar.appendChild(revertButton);
  saveBar.appendChild(saveStatus);
  content.appendChild(saveBar);

  const logHeading = create('h3', 'options-heading', 'Recent warnings and errors');
  content.appendChild(logHeading);
  const logBox = create('div', 'options-log');
  const logEmpty = create('div', 'options-log-empty', 'Nothing has gone wrong yet.');
  logBox.appendChild(logEmpty);
  content.appendChild(logBox);

  // --- Steps ----------------------------------------------------------------

  const runAction = (action: () => Promise<void>, what: string): void => {
    void attemptAsync(action).then((outcome) => {
      if (outcome.ok) return;
      logger.error(`could not ${what}`, outcome.error);
      showMessage(`Could not ${what}: ${outcome.error.message}`, true);
    });
  };

  /** Applied at once rather than waiting a poll, so the toggle answers the press. */
  const setAuto = (which: 'autoQueue' | 'autoPlay', enabled: boolean): void => {
    pipeline =
      which === 'autoQueue' ? { ...pipeline, autoQueue: enabled } : { ...pipeline, autoPlay: enabled };
    renderSteps();
    runAction(
      () => (which === 'autoQueue' ? api.setAutoQueue(enabled) : api.setAutoPlay(enabled)),
      `turn ${which === 'autoQueue' ? 'auto queue' : 'auto play'} ${enabled ? 'on' : 'off'}`,
    );
  };

  /**
   * A Clear button: the first press arms it and asks for a second, which is
   * what a controller or a remote can give where a confirmation dialog would
   * be awkward. Left alone it quietly goes back to Clear.
   */
  const clearAction = (step: 'index' | 'queue', label: string, run: () => void): StepAction => {
    if (armed === step) {
      return {
        label: 'Press again to clear',
        enabled: true,
        toggle: false,
        pressed: false,
        destructive: true,
        run: () => {
          disarm();
          run();
        },
      };
    }
    return {
      label,
      enabled: true,
      toggle: false,
      pressed: false,
      destructive: true,
      run: () => {
        disarm();
        armed = step;
        armedTimer = setTimeout(() => {
          armedTimer = null;
          armed = null;
          renderSteps();
        }, CONFIRM_WINDOW_MS);
        renderSteps();
      },
    };
  };

  const indexAction = (): StepAction => {
    const phase = pipeline.index;
    if (phase.status === 'running') {
      return { label: 'Indexing...', enabled: false, toggle: false, pressed: false, run: null };
    }
    if (phase.status === 'done' && !redoMode) {
      return clearAction('index', 'Clear index', () => {
        runAction(() => api.clearIndex(), 'clear the index');
      });
    }
    const label = phase.status === 'done' ? 'Re-index' : 'Index';
    return {
      label,
      enabled: true,
      toggle: false,
      pressed: false,
      run: () => {
        pipeline = { ...pipeline, index: { ...pipeline.index, status: 'running', progress: 0 } };
        renderSteps();
        runAction(() => api.startIndex(), 'start indexing');
      },
    };
  };

  const queueAction = (): StepAction => {
    const phase = pipeline.queue;
    if (pipeline.index.status !== 'done') {
      return {
        label: pipeline.autoQueue ? 'Auto queue: on' : 'Auto queue: off',
        enabled: true,
        toggle: true,
        pressed: pipeline.autoQueue,
        run: () => setAuto('autoQueue', !pipeline.autoQueue),
      };
    }
    if (phase.status === 'running') {
      return { label: 'Preparing...', enabled: false, toggle: false, pressed: false, run: null };
    }
    if (phase.status === 'done' && redoMode) {
      return {
        label: 'Requeue',
        enabled: true,
        toggle: false,
        pressed: false,
        run: () => {
          pipeline = { ...pipeline, queue: { ...pipeline.queue, status: 'running', progress: 0 } };
          renderSteps();
          runAction(() => api.requeue(), 'requeue');
        },
      };
    }
    if (phase.status === 'done') {
      return clearAction('queue', 'Clear queue', () => {
        runAction(() => api.clearQueue(), 'clear the queue');
      });
    }
    return {
      label: 'Queue',
      enabled: true,
      toggle: false,
      pressed: false,
      run: () => {
        pipeline = { ...pipeline, queue: { ...pipeline.queue, status: 'running', progress: 0 } };
        renderSteps();
        runAction(() => api.startQueue(), 'start the queue');
      },
    };
  };

  const playAction = (): StepAction => {
    if (mode === 'playback') {
      return {
        label: 'Back to video',
        enabled: true,
        toggle: false,
        pressed: false,
        run: () => deps.onClose(),
      };
    }
    if (playReady()) {
      return { label: 'Play', enabled: true, toggle: false, pressed: false, run: () => deps.onPlay() };
    }
    return {
      label: pipeline.autoPlay ? 'Auto play: on' : 'Auto play: off',
      enabled: true,
      toggle: true,
      pressed: pipeline.autoPlay,
      run: () => setAuto('autoPlay', !pipeline.autoPlay),
    };
  };

  /** The decks as the server lists them; a server from before decks lists none. */
  const deckStatuses = (): readonly DeckStatus[] => pipeline.decks ?? [];

  /** Whether Play has something to play: the server's word for it. */
  const playReady = (): boolean =>
    deps.playAlwaysReady ||
    (pipeline.readyToPlay === undefined ? pipeline.queue.status === 'done' : pipeline.readyToPlay);

  /** A deck as its line in the list reads: its name, and how far along it is. */
  const describeDeck = (deck: DeckStatus): string => {
    const count = `${deck.totalVideos} video${deck.totalVideos === 1 ? '' : 's'}`;
    if (deck.index.status === 'running') return `${deck.name} - indexing`;
    if (deck.index.status === 'idle') return `${deck.name} - not indexed`;
    if (deck.index.status === 'error') return `${deck.name} - no videos found`;
    if (deck.queue.status === 'done') return `${deck.name} - ${count}, ready`;
    if (deck.queue.status === 'running') return `${deck.name} - ${count}, preparing`;
    if (deck.queue.status === 'error') return `${deck.name} - ${count}, could not prepare`;
    return `${deck.name} - ${count}`;
  };

  /** What the list was last drawn from, so it is only redrawn when that changes. */
  let deckListSignature = '';

  const renderDecks = (): void => {
    const list = deckStatuses();
    setClass(deckBar, HIDDEN_CLASS, list.length === 0);
    setClass(stopButton, HIDDEN_CLASS, mode !== 'playback');
    const lines = list.map(describeDeck);
    const signature = JSON.stringify([list.map((deck) => deck.id), lines]);
    // Redrawing closes a list the viewer has open, so only when it differs.
    if (signature !== deckListSignature) {
      deckListSignature = signature;
      deckSelect.innerHTML = '';
      for (let index = 0; index < list.length; index += 1) {
        const deck = list[index] as DeckStatus;
        const option = create('option', undefined, lines[index]);
        option.value = deck.id;
        deckSelect.appendChild(option);
      }
    }
    if (deckSelect.value !== pipeline.activeDeckId) deckSelect.value = pipeline.activeDeckId;
  };

  /** The deck picked here, until the server's status agrees or the grace runs out. */
  let chosenDeck: { readonly id: string; readonly until: number } | null = null;

  /** The pipeline as it reads with one deck selected: that deck's own steps. */
  const selecting = (state: PipelineState, deckId: string): PipelineState => {
    const list = state.decks ?? [];
    for (let index = 0; index < list.length; index += 1) {
      const deck = list[index] as DeckStatus;
      if (deck.id !== deckId) continue;
      return {
        ...state,
        activeDeckId: deckId,
        // An index run through the decks goes on being shown as it was.
        index: state.index.status === 'running' ? state.index : deck.index,
        queue: deck.queue,
        readyToPlay: deck.queue.status === 'done' && (state.waitingForDecks ?? []).length === 0,
      };
    }
    return state;
  };

  /** What the server said, with the deck picked here still showing as selected. */
  const withChoice = (state: PipelineState): PipelineState => {
    if (chosenDeck === null) return state;
    if (state.activeDeckId === chosenDeck.id || Date.now() >= chosenDeck.until) {
      chosenDeck = null;
      return state;
    }
    return selecting(state, chosenDeck.id);
  };

  deckSelect.addEventListener('change', () => {
    const deckId = deckSelect.value;
    if (deckId === '' || deckId === pipeline.activeDeckId) return;
    chosenDeck = { id: deckId, until: Date.now() + DECK_CHOICE_GRACE_MS };
    pipeline = selecting(pipeline, deckId);
    disarm();
    renderSteps();
    deps.onSelectDeck(deckId);
  });
  stopButton.addEventListener('click', () => deps.onStop());

  const describePhase = (phase: PhaseState, idle: string): string => {
    if (phase.status === 'idle') return idle;
    if (phase.status === 'error' && phase.error !== null && phase.error !== phase.message) {
      return `${phase.message} (${phase.error})`;
    }
    return phase.message;
  };

  const actions: { index: StepAction; queue: StepAction; play: StepAction } = {
    index: indexAction(),
    queue: queueAction(),
    play: playAction(),
  };

  const renderStep = (view: StepView, action: StepAction, phase: PhaseState | null, text: string): void => {
    view.button.textContent = action.label;
    view.button.disabled = !action.enabled;
    setClass(view.button, 'toggle', action.toggle);
    setClass(view.button, 'destructive', action.destructive === true);
    setClass(view.button, 'pressed', action.pressed);
    view.button.setAttribute('aria-pressed', action.toggle ? String(action.pressed) : 'false');
    view.status.textContent = text;
    setClass(view.status, 'error', phase !== null && phase.status === 'error');
    const progress = phase === null ? 0 : phase.status === 'done' ? 1 : phase.progress;
    view.fill.style.width = formatPercent(progress);
  };

  const renderSteps = (): void => {
    renderDecks();
    actions.index = indexAction();
    actions.queue = queueAction();
    actions.play = playAction();

    renderStep(
      indexStep,
      actions.index,
      pipeline.index,
      describePhase(
        pipeline.index,
        deckStatuses().length > 1
          ? "Find the videos in every deck's directories."
          : 'Find the videos in the configured directories.',
      ),
    );

    // The other decks are prepared behind the selected one; one line says how
    // far that has got, since their own steps are not on screen.
    const others = deckStatuses().filter((deck) => deck.id !== pipeline.activeDeckId);
    const othersReady = others.filter((deck) => deck.queue.status === 'done').length;
    const otherDecksLine =
      others.length > 0 && pipeline.queue.status !== 'idle'
        ? [`Other decks ready: ${othersReady} of ${others.length}`]
        : [];

    // Once the step is done the rest of the queue is still built in the
    // background; the server's message then lists those videos below its first
    // line, and they go under the live count.
    const backgroundLines =
      pipeline.queue.status === 'done' ? pipeline.queue.message.split('\n').slice(1) : [];
    const queued =
      status !== null && pipeline.queue.status === 'done'
        ? [
            `${status.preprocessedQueue.current} of ${status.preprocessedQueue.target} videos prepared`,
            ...backgroundLines,
            ...otherDecksLine,
          ].join('\n')
        : null;
    renderStep(
      queueStep,
      actions.queue,
      pipeline.queue,
      queued ??
        [
          describePhase(
            pipeline.queue,
            pipeline.index.status === 'done'
              ? 'Transcode the first videos.'
              : 'Runs once the index is done, or straight after it when auto queue is on.',
          ),
          ...otherDecksLine,
        ].join('\n'),
    );

    const waitingFor = pipeline.waitingForDecks ?? [];

    renderStep(
      playStep,
      actions.play,
      null,
      mode === 'playback'
        ? 'Close this panel and carry on watching.'
        : playReady()
          ? 'Start watching.'
          : pipeline.queue.status === 'done' && waitingFor.length > 0
            ? `Waiting for every deck to be ready: ${waitingFor.join(', ')}.`
            : 'Starts once the queue is ready, or straight after it when auto play is on.',
    );
    renderBanner();
  };

  indexStep.button.addEventListener('click', () => {
    const run = actions.index.run;
    if (run !== null) run();
  });
  queueStep.button.addEventListener('click', () => {
    const run = actions.queue.run;
    if (run !== null) run();
  });
  playStep.button.addEventListener('click', () => {
    const run = actions.play.run;
    if (run !== null) run();
  });

  /**
   * When the notice for the update now running goes away, or null between
   * updates. It announces a settings change rather than tracking it: a re-index
   * can run for hours, and the notice sat over the picture for all of them.
   */
  let bannerUntil: number | null = null;
  let bannerTimer: ReturnType<typeof setTimeout> | null = null;

  const stopBannerTimer = (): void => {
    if (bannerTimer !== null) clearTimeout(bannerTimer);
    bannerTimer = null;
  };

  const renderBanner = (): void => {
    const update = pipeline.update;
    if (update === null) {
      bannerUntil = null;
      stopBannerTimer();
      setClass(banner, HIDDEN_CLASS, true);
      return;
    }
    if (bannerUntil === null) {
      bannerUntil = Date.now() + UPDATE_BANNER_MS;
      stopBannerTimer();
      bannerTimer = setTimeout(() => {
        bannerTimer = null;
        if (!disposed) renderBanner();
      }, UPDATE_BANNER_MS + 50);
    }
    if (Date.now() >= bannerUntil) {
      setClass(banner, HIDDEN_CLASS, true);
      return;
    }
    // The video count only means something once there is a queue to change.
    const delay =
      pipeline.queue.status === 'done'
        ? update.reindex
          ? " You won't see a difference for 3 to 10 videos."
          : " You won't see a difference for 2 to 3 videos."
        : '';
    banner.textContent = `${update.message}.${delay}`;
    setClass(banner, HIDDEN_CLASS, false);
  };

  const showMessage = (text: string, isError: boolean): void => {
    message.textContent = text;
    setClass(message, 'error', isError);
    setClass(message, HIDDEN_CLASS, text === '');
  };

  // --- Settings form --------------------------------------------------------

  const isDirty = (): boolean => Object.keys(changes).length > 0;
  const hasInvalid = (): boolean => Object.keys(invalid).length > 0;

  const renderSaveBar = (): void => {
    const count = Object.keys(changes).length;
    saveButton.disabled = saving || count === 0 || hasInvalid();
    revertButton.disabled = saving || (count === 0 && !hasInvalid());
    if (saving) saveStatus.textContent = 'Saving...';
    else if (hasInvalid()) saveStatus.textContent = 'Fix the highlighted values to save.';
    else if (count > 0) saveStatus.textContent = `${count} unsaved change${count === 1 ? '' : 's'}`;
  };

  /** Records a field's new value, or forgets the change when it is back to the original. */
  const record = (path: string, value: unknown, original: unknown): void => {
    delete invalid[path];
    if (sameValue(value, original)) delete changes[path];
    else changes[path] = value;
    const row = rows[path];
    if (row !== undefined) {
      setClass(row, 'invalid', false);
      setClass(row, 'changed', path in changes);
    }
    renderSaveBar();
  };

  const markInvalid = (path: string, reason: string): void => {
    invalid[path] = reason;
    delete changes[path];
    const row = rows[path];
    if (row !== undefined) {
      setClass(row, 'invalid', true);
      const note = row.querySelector('.options-field-error');
      if (note !== null) note.textContent = reason;
    }
    renderSaveBar();
  };

  const makeRow = (path: string, label: string, parent: HTMLElement): HTMLElement => {
    const row = create('div', 'options-field');
    const labelElement = create('label', 'options-label', label);
    row.appendChild(labelElement);
    if (requiresRestart(path)) {
      labelElement.appendChild(create('span', 'options-restart', 'restart'));
    }
    parent.appendChild(row);
    rows[path] = row;
    return row;
  };

  const appendHint = (row: HTMLElement, path: string): void => {
    const hint = HINTS[path];
    if (hint !== undefined) row.appendChild(create('div', 'options-hint', hint));
    row.appendChild(create('div', 'options-field-error'));
  };

  const renderBoolean = (path: string, label: string, value: boolean, parent: HTMLElement): void => {
    const row = makeRow(path, label, parent);
    const input = create('input', 'options-checkbox');
    input.type = 'checkbox';
    input.checked = value;
    input.addEventListener('change', () => record(path, input.checked, value));
    row.insertBefore(input, row.firstChild);
    setClass(row, 'boolean', true);
    appendHint(row, path);
  };

  const renderNumber = (path: string, label: string, value: number, parent: HTMLElement): void => {
    const row = makeRow(path, label, parent);
    const input = create('input', 'options-input');
    input.type = 'number';
    input.step = 'any';
    input.value = String(value);
    input.addEventListener('input', () => {
      const text = input.value.trim();
      const parsed = Number(text);
      if (text === '' || !isFinite(parsed)) {
        markInvalid(path, 'Enter a number');
        return;
      }
      record(path, parsed, value);
    });
    row.appendChild(input);
    appendHint(row, path);
  };

  const renderChoice = (
    path: string,
    label: string,
    value: string,
    choices: readonly string[],
    parent: HTMLElement,
  ): void => {
    const row = makeRow(path, label, parent);
    const select = create('select', 'options-input');
    for (let index = 0; index < choices.length; index += 1) {
      const choice = choices[index] as string;
      const option = create('option', undefined, choice);
      option.value = choice;
      if (choice === value) option.selected = true;
      select.appendChild(option);
    }
    select.addEventListener('change', () => record(path, select.value, value));
    row.appendChild(select);
    appendHint(row, path);
  };

  const renderText = (path: string, label: string, value: string, parent: HTMLElement): void => {
    const row = makeRow(path, label, parent);
    const input = create('input', 'options-input');
    input.type = 'text';
    input.value = value;
    input.addEventListener('input', () => record(path, input.value, value));
    row.appendChild(input);
    appendHint(row, path);
  };

  const renderList = (path: string, label: string, value: readonly string[], parent: HTMLElement): void => {
    const row = makeRow(path, label, parent);
    const area = create('textarea', 'options-textarea');
    area.rows = Math.max(2, Math.min(8, value.length + 1));
    area.value = value.join('\n');
    area.addEventListener('input', () => {
      const lines = area.value
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
      record(path, lines, value);
    });
    row.appendChild(area);
    row.appendChild(create('div', 'options-hint', 'One per line.'));
    appendHint(row, path);
  };

  /**
   * One action's keys or buttons as a comma-separated line, which is far easier
   * to scan down than twenty little textareas. Names are checked as they are
   * typed, so a button the controller does not have is caught before saving.
   */
  const renderBindings = (
    path: string,
    label: string,
    value: readonly string[],
    device: 'keyboard' | 'gamepad',
    parent: HTMLElement,
  ): void => {
    const row = makeRow(path, label, parent);
    const input = create('input', 'options-input options-binding');
    input.type = 'text';
    input.value = value.join(', ');
    input.placeholder = 'not bound';
    input.addEventListener('input', () => {
      const parts = input.value.split(',');
      const names: string[] = [];
      for (let index = 0; index < parts.length; index += 1) {
        const part = parts[index] as string;
        if (part.replace(/\s+/g, '') === '') continue;
        const name = device === 'keyboard' ? canonicalKeyName(part) : canonicalGamepadButton(part);
        if (name === null) {
          markInvalid(path, `${part.trim()} is not a controller button`);
          return;
        }
        names.push(name);
      }
      record(path, names, value);
    });
    row.appendChild(input);
    row.appendChild(create('div', 'options-field-error'));
  };

  /** One deck's directory lines: what was typed, or why it cannot be read. */
  type DirectoryRead =
    | { readonly ok: true; readonly directories: DirectoryConfig[] }
    | { readonly ok: false; readonly reason: string };

  /**
   * The editable list of one deck's directories and their biases. `onChange`
   * fires for every edit; `read` is what the list holds at that moment.
   */
  const buildDirectoryList = (
    initial: readonly DirectoryConfig[],
    onChange: () => void,
  ): { readonly element: HTMLElement; readonly read: () => DirectoryRead; readonly focus: () => void } => {
    const element = create('div', 'options-directories');
    const list = create('div');
    element.appendChild(list);
    const entries: { path: HTMLInputElement; bias: HTMLInputElement; line: HTMLElement }[] = [];

    const addLine = (entry: DirectoryConfig | null): void => {
      const line = create('div', 'options-directory');
      const pathInput = create('input', 'options-input options-directory-path');
      pathInput.type = 'text';
      pathInput.placeholder = 'C:\\Videos or /mnt/videos';
      pathInput.value = entry === null ? '' : entry.directory;
      const biasInput = create('input', 'options-input options-directory-bias');
      biasInput.type = 'number';
      biasInput.step = 'any';
      biasInput.min = '0';
      biasInput.value = entry === null ? '1' : String(entry.bias);
      biasInput.title = 'Bias';
      const remove = create('button', 'options-button options-small', 'Remove');
      remove.type = 'button';
      const view = { path: pathInput, bias: biasInput, line };
      remove.addEventListener('click', () => {
        const at = entries.indexOf(view);
        if (at !== -1) entries.splice(at, 1);
        if (line.parentNode !== null) line.parentNode.removeChild(line);
        onChange();
      });
      pathInput.addEventListener('input', onChange);
      biasInput.addEventListener('input', onChange);
      line.appendChild(pathInput);
      line.appendChild(create('span', 'options-directory-label', 'bias'));
      line.appendChild(biasInput);
      line.appendChild(remove);
      list.appendChild(line);
      entries.push(view);
    };

    for (let index = 0; index < initial.length; index += 1) {
      addLine(initial[index] ?? null);
    }
    const focusLast = (): void => {
      const last = entries[entries.length - 1];
      if (last !== undefined) last.path.focus();
    };
    const add = create('button', 'options-button options-small', 'Add directory');
    add.type = 'button';
    add.addEventListener('click', () => {
      addLine(null);
      focusLast();
    });
    element.appendChild(add);

    const read = (): DirectoryRead => {
      const directories: DirectoryConfig[] = [];
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index];
        if (entry === undefined) continue;
        const directory = entry.path.value.trim();
        if (directory === '') continue;
        const text = entry.bias.value.trim();
        const bias = text === '' ? 1 : Number(text);
        if (!isFinite(bias) || bias < 0) {
          return { ok: false, reason: `The bias for ${directory} must be a number of 0 or more` };
        }
        directories.push({ directory, bias });
      }
      return { ok: true, directories };
    };

    return { element, read, focus: focusLast };
  };

  /** Adds a deck to the editor and puts the cursor in its name; set by `renderDeckEditor`. */
  let addDeckToEditor: (() => void) | null = null;

  /**
   * The decks: each with a name and its own directories. A deck keeps the id it
   * was made with through any renaming, since that id is what its index and its
   * queue are filed under.
   */
  const renderDeckEditor = (value: readonly DeckConfig[], parent: HTMLElement): void => {
    const path = 'decks';
    const row = makeRow(path, 'Decks', parent);
    setClass(row, 'wide', true);
    const list = create('div', 'options-deck-list');
    row.appendChild(list);

    interface DeckCard {
      readonly id: string;
      readonly name: HTMLInputElement;
      readonly directories: ReturnType<typeof buildDirectoryList>;
      readonly card: HTMLElement;
      readonly remove: HTMLButtonElement;
    }
    const cards: DeckCard[] = [];

    const collect = (): void => {
      // The last deck cannot be deleted: there is always one to play from.
      for (let index = 0; index < cards.length; index += 1) {
        (cards[index] as DeckCard).remove.disabled = cards.length < 2;
      }
      const result: DeckConfig[] = [];
      for (let index = 0; index < cards.length; index += 1) {
        const card = cards[index] as DeckCard;
        const name = card.name.value.trim();
        if (name === '') {
          markInvalid(path, 'Every deck needs a name');
          return;
        }
        const read = card.directories.read();
        if (!read.ok) {
          markInvalid(path, `${name}: ${read.reason}`);
          return;
        }
        result.push({ id: card.id, name, directories: read.directories });
      }
      record(path, result, value);
    };

    const newDeckId = (): string => {
      for (let attempt = 0; ; attempt += 1) {
        const id = `deck-${(Date.now() + attempt).toString(36)}`;
        let taken = false;
        for (let index = 0; index < cards.length; index += 1) {
          if ((cards[index] as DeckCard).id === id) taken = true;
        }
        for (let index = 0; index < value.length; index += 1) {
          if ((value[index] as DeckConfig).id === id) taken = true;
        }
        if (!taken) return id;
      }
    };

    const addCard = (deck: DeckConfig): DeckCard => {
      const card = create('div', 'options-deck');
      const head = create('div', 'options-deck-head');
      const name = create('input', 'options-input options-deck-name');
      name.type = 'text';
      name.placeholder = 'Deck name';
      name.value = deck.name;
      const remove = create('button', 'options-button options-small', 'Delete deck');
      remove.type = 'button';
      head.appendChild(create('span', 'options-directory-label', 'name'));
      head.appendChild(name);
      head.appendChild(remove);
      card.appendChild(head);
      const directories = buildDirectoryList(deck.directories, collect);
      card.appendChild(directories.element);
      list.appendChild(card);

      const view: DeckCard = { id: deck.id, name, directories, card, remove };
      name.addEventListener('input', collect);
      remove.addEventListener('click', () => {
        const at = cards.indexOf(view);
        if (at !== -1) cards.splice(at, 1);
        if (card.parentNode !== null) card.parentNode.removeChild(card);
        collect();
      });
      cards.push(view);
      return view;
    };

    for (let index = 0; index < value.length; index += 1) {
      const deck = value[index];
      if (deck !== undefined) addCard(deck);
    }
    for (let index = 0; index < cards.length; index += 1) {
      (cards[index] as DeckCard).remove.disabled = cards.length < 2;
    }

    const addDeck = (): void => {
      const view = addCard({ id: newDeckId(), name: `Deck ${cards.length + 1}`, directories: [] });
      collect();
      view.name.focus();
      view.name.select();
      // Centred, so the save bar along the bottom does not sit over it.
      if (typeof view.card.scrollIntoView === 'function') {
        view.card.scrollIntoView({ block: 'center' });
      }
    };
    addDeckToEditor = addDeck;

    const add = create('button', 'options-button options-small', 'Add deck');
    add.type = 'button';
    add.addEventListener('click', addDeck);
    row.appendChild(add);
    row.appendChild(
      create(
        'div',
        'options-hint',
        'Deleting a deck also deletes the index and the videos prepared for it. The files in ' +
          'its directories are not touched.',
      ),
    );
    appendHint(row, path);
  };

  const renderSeasonal = (value: unknown, parent: HTMLElement): void => {
    const path = 'seasonalDirectories';
    const row = makeRow(path, 'Seasonal entries (JSON)', parent);
    setClass(row, 'wide', true);
    const area = create('textarea', 'options-textarea options-code');
    const text = JSON.stringify(value === undefined ? [] : value, null, 2);
    area.value = text;
    area.rows = Math.max(4, Math.min(20, text.split('\n').length + 1));
    area.addEventListener('input', () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(area.value) as unknown;
      } catch (thrown) {
        markInvalid(path, `Not valid JSON: ${(thrown as Error).message}`);
        return;
      }
      if (!Array.isArray(parsed)) {
        markInvalid(path, 'Must be a JSON list: [ ... ]');
        return;
      }
      record(path, parsed, value);
    });
    row.appendChild(area);
    appendHint(row, path);
  };

  /** Draws every leaf under `shape`, recursing into nested sections. */
  const renderFields = (
    shape: Readonly<Record<string, unknown>>,
    values: unknown,
    prefix: string,
    parent: HTMLElement,
  ): void => {
    const keys = Object.keys(shape);
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys[index] as string;
      const path = joinPath(prefix, key);
      if (HIDDEN_PATHS.indexOf(path) !== -1) continue;
      const fieldShape = shape[key];
      const value = readPath(values, [key]);

      if (isPlainObject(fieldShape)) {
        const group = create('div', 'options-group');
        group.appendChild(create('div', 'options-group-title', humanize(key)));
        parent.appendChild(group);
        const groupHint = HINTS[path];
        if (groupHint !== undefined) group.appendChild(create('div', 'options-hint', groupHint));
        renderFields(fieldShape, value, path, group);
        continue;
      }

      const label = humanize(key);
      const choices = choicesFor(path);
      if (typeof fieldShape === 'boolean') {
        renderBoolean(path, label, value === true, parent);
      } else if (typeof fieldShape === 'number') {
        renderNumber(path, label, typeof value === 'number' ? value : fieldShape, parent);
      } else if (typeof fieldShape === 'string' && choices !== null) {
        renderChoice(path, label, typeof value === 'string' ? value : fieldShape, choices, parent);
      } else if (typeof fieldShape === 'string') {
        renderText(path, label, typeof value === 'string' ? value : fieldShape, parent);
      } else if (Array.isArray(fieldShape) && /^controls\.(keyboard|gamepad)\./.test(path)) {
        const list = Array.isArray(value)
          ? value.filter((item): item is string => typeof item === 'string')
          : [];
        const device = path.indexOf('controls.keyboard.') === 0 ? 'keyboard' : 'gamepad';
        renderBindings(path, label, list, device, parent);
      } else if (Array.isArray(fieldShape)) {
        const list = Array.isArray(value)
          ? value.filter((item): item is string => typeof item === 'string')
          : [];
        renderList(path, label, list, parent);
      }
    }
  };

  const renderSection = (key: string, heading: string, editable: EditableConfig): void => {
    const section = create('details', 'options-section');
    sections[key] = section;
    if (OPEN_SECTIONS.indexOf(key) !== -1) section.open = true;
    const summary = create('summary', 'options-section-title', heading);
    section.appendChild(summary);
    const body = create('div', 'options-section-body');
    section.appendChild(body);
    form.appendChild(section);

    if (key === 'decks') {
      renderDeckEditor(editable.config.decks, body);
      return;
    }
    if (key === 'seasonalDirectories') {
      renderSeasonal(editable.seasonalDirectories, body);
      return;
    }
    const shape = (DEFAULT_CONFIG as unknown as Readonly<Record<string, unknown>>)[key];
    const values = (editable.config as unknown as Readonly<Record<string, unknown>>)[key];
    if (isPlainObject(shape)) {
      renderFields(shape, values, key, body);
      if (HINTS[key] !== undefined) body.appendChild(create('div', 'options-hint', HINTS[key]));
    }
  };

  const renderIssues = (issues: readonly ConfigIssue[], heading: string): void => {
    issuesBox.innerHTML = '';
    if (issues.length === 0) {
      setClass(issuesBox, HIDDEN_CLASS, true);
      return;
    }
    issuesBox.appendChild(create('div', 'options-issues-title', heading));
    for (let index = 0; index < issues.length; index += 1) {
      const issue = issues[index];
      if (issue === undefined) continue;
      issuesBox.appendChild(create('div', `options-issue ${issue.severity}`, `${issue.path}: ${issue.message}`));
    }
    setClass(issuesBox, HIDDEN_CLASS, false);
  };

  const renderForm = (editable: EditableConfig): void => {
    form.innerHTML = '';
    changes = {};
    invalid = {};
    rows = {};
    sections = {};
    addDeckToEditor = null;
    settingsNote.textContent =
      `Saved to ${editable.configFile}. Fields marked "restart" take effect the next time ` +
      'VideoJuke starts; everything else applies straight away.';

    const drawn: string[] = [];
    for (let index = 0; index < SECTION_ORDER.length; index += 1) {
      const entry = SECTION_ORDER[index];
      if (entry === undefined) continue;
      renderSection(entry[0], entry[1], editable);
      drawn.push(entry[0]);
    }
    const remaining = Object.keys(DEFAULT_CONFIG).filter((key) => drawn.indexOf(key) === -1);
    for (let index = 0; index < remaining.length; index += 1) {
      const key = remaining[index] as string;
      renderSection(key, humanize(key), editable);
    }

    renderIssues(editable.issues, `Problems in ${editable.configFile}`);
    saveStatus.textContent = '';
    renderSaveBar();
  };

  const reload = async (): Promise<void> => {
    if (loading) return;
    loading = true;
    const fetched = await attemptAsync(() => api.getEditableConfig());
    loading = false;
    if (disposed) return;
    if (!fetched.ok) {
      logger.error('could not read the settings', fetched.error);
      settingsNote.textContent = `Could not read the settings: ${fetched.error.message}`;
      return;
    }
    loaded = fetched.value;
    renderForm(fetched.value);
    if (newDeckWanted) startNewDeck();
  };

  /**
   * New deck, from the top of the panel: opens the decks in the settings below
   * with a new one added, ready to be named and given its directories. It
   * exists once the settings are saved, like any other change made there.
   */
  const startNewDeck = (): void => {
    const addDeck = addDeckToEditor;
    if (addDeck === null) {
      // The settings are still being read; do it as soon as they are drawn.
      newDeckWanted = true;
      if (!loading) void reload();
      return;
    }
    newDeckWanted = false;
    const section = sections['decks'];
    if (section !== undefined) section.open = true;
    addDeck();
  };

  newDeckButton.addEventListener('click', startNewDeck);

  /** A refused save names the fields; each one is marked where it is drawn. */
  const markRejected = (issues: readonly ConfigIssue[]): void => {
    const paths = Object.keys(rows);
    for (let index = 0; index < issues.length; index += 1) {
      const issue = issues[index];
      if (issue === undefined) continue;
      // The longest field path the issue sits under: `directories[2]` belongs
      // to `directories`, `audio.normalization.targetLufs` to itself.
      let best: string | null = null;
      for (let at = 0; at < paths.length; at += 1) {
        const candidate = paths[at] as string;
        const within =
          issue.path === candidate ||
          issue.path.indexOf(`${candidate}.`) === 0 ||
          issue.path.indexOf(`${candidate}[`) === 0;
        if (within && (best === null || candidate.length > best.length)) best = candidate;
      }
      if (best === null) continue;
      const row = rows[best];
      if (row === undefined) continue;
      setClass(row, 'invalid', true);
      const note = row.querySelector('.options-field-error');
      if (note !== null) note.textContent = issue.message;
    }
  };

  const save = async (): Promise<void> => {
    if (saving || !isDirty() || hasInvalid()) return;
    saving = true;
    renderSaveBar();
    const patch = toPatch(changes);
    const result = await attemptAsync(() => api.saveConfig(patch));
    saving = false;
    if (disposed) return;

    if (!result.ok) {
      logger.error('could not save the settings', result.error);
      renderSaveBar();
      saveStatus.textContent = `Could not save: ${result.error.message}`;
      return;
    }
    const outcome = result.value;
    if (!outcome.ok) {
      renderSaveBar();
      saveStatus.textContent = outcome.message;
      markRejected(outcome.issues);
      renderIssues(outcome.issues, 'Not saved:');
      return;
    }

    logger.info(`settings saved (${outcome.impact})`);
    deps.onSaved();
    await reload();
    saveStatus.textContent =
      outcome.restartRequired.length > 0
        ? `Saved. Restart VideoJuke for ${outcome.restartRequired.join(', ')} to take effect.`
        : 'Saved.';
  };

  saveButton.addEventListener('click', () => {
    void save();
  });
  revertButton.addEventListener('click', () => {
    if (loaded !== null) renderForm(loaded);
  });

  // --- Log ------------------------------------------------------------------

  const renderLog = (records: readonly LogRecord[]): void => {
    const newest = records.length === 0 ? 0 : (records[records.length - 1] as LogRecord).sequence;
    // Numbered from one again: the server restarted, so start the list afresh.
    if (newest < lastLogSequence) {
      logBox.innerHTML = '';
      lastLogSequence = 0;
    }
    const nearBottom = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 40;
    let added = 0;
    for (let index = 0; index < records.length; index += 1) {
      const entry = records[index];
      if (entry === undefined || entry.sequence <= lastLogSequence) continue;
      const line = create('div', `options-log-line ${entry.level}`);
      line.textContent = `${clockTime(entry.timestamp)}  ${entry.level.toUpperCase()}  ${entry.scope}: ${entry.message}`;
      logBox.appendChild(line);
      lastLogSequence = entry.sequence;
      added += 1;
    }
    if (added === 0) return;
    if (logEmpty.parentNode !== null) logEmpty.parentNode.removeChild(logEmpty);
    while (logBox.childNodes.length > LOG_ROW_LIMIT && logBox.firstChild !== null) {
      logBox.removeChild(logBox.firstChild);
    }
    if (nearBottom) logBox.scrollTop = logBox.scrollHeight;
  };

  const pollLog = async (): Promise<void> => {
    const fetched = await attemptAsync(() => api.getRecentLog());
    if (disposed || !fetched.ok) return;
    renderLog(fetched.value);
  };

  const startLogPolling = (): void => {
    if (logTimer !== null) return;
    void pollLog();
    logTimer = setInterval(() => {
      void pollLog();
    }, LOG_POLL_INTERVAL_MS);
  };

  const stopLogPolling = (): void => {
    if (logTimer === null) return;
    clearInterval(logTimer);
    logTimer = null;
  };

  // --- Focus ----------------------------------------------------------------

  /** Every control a viewer can currently reach, in reading order. */
  const focusables = (): HTMLElement[] => {
    const found = container.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, summary',
    );
    const result: HTMLElement[] = [];
    for (let index = 0; index < found.length; index += 1) {
      const element = found[index];
      if (element === undefined) continue;
      if ((element as HTMLButtonElement).disabled === true) continue;
      // Not drawn: inside a closed section, or hidden.
      if (element.offsetParent === null) continue;
      result.push(element);
    }
    return result;
  };

  const moveFocus = (step: number): void => {
    const list = focusables();
    if (list.length === 0) return;
    const active = root.activeElement as HTMLElement | null;
    const at = active === null ? -1 : list.indexOf(active);
    const next = at === -1 ? (step > 0 ? 0 : list.length - 1) : at + step;
    const target = list[Math.max(0, Math.min(list.length - 1, next))];
    if (target === undefined) return;
    target.focus();
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView(false);
  };

  /**
   * The steps are at the top, where `show` leaves the panel, so there is
   * nothing to scroll to - and a page that is laid out before it has a size
   * (a background tab) scrolled half the form past the steps to "reveal" one.
   * An engine too old for the option ignores it, which costs nothing here.
   */
  const focusWithoutScrolling = (element: HTMLElement): void => {
    element.focus({ preventScroll: true });
  };

  /**
   * The step a viewer most likely wants next, so OK on a remote does it: the
   * furthest one along that is ready to run. An auto toggle is never the
   * likely choice, so Play only wins once there is something to play.
   */
  const focusLikelyStep = (): void => {
    const ordered = [playStep.button, queueStep.button, indexStep.button];
    for (let index = 0; index < ordered.length; index += 1) {
      const button = ordered[index] as HTMLButtonElement;
      if (!button.disabled && !button.classList.contains('toggle')) {
        focusWithoutScrolling(button);
        return;
      }
    }
    focusWithoutScrolling(playStep.button);
  };

  const isTextEntry = isEditableTarget;

  /**
   * Captured, so it runs before the player's own key handling: the direction
   * pad that skips videos is also the only way to move between fields on a TV.
   * Whatever this answers is marked with `preventDefault`, which the keyboard
   * and remote handlers both honour.
   */
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!visible) return;
    const code = event.keyCode;
    const target = event.target;

    if (code === KEY_ESCAPE && isTextEntry(target)) {
      // Leaving the field, not the panel: Escape inside a field used to mean
      // "close the window" one keystroke away from losing an edit.
      (target as HTMLElement).blur();
      event.preventDefault();
      return;
    }

    if (code === KEY_ENTER && target !== null && (target as HTMLInputElement).type === 'checkbox') {
      (target as HTMLInputElement).click();
      event.preventDefault();
      return;
    }

    const vertical = code === KEY_UP || code === KEY_DOWN;
    const horizontal = code === KEY_LEFT || code === KEY_RIGHT;
    if (!vertical && !horizontal) return;

    if (deps.arrowNavigation) {
      // Left and right stay with a text field, which needs them for its cursor.
      if (horizontal && isTextEntry(target)) return;
      moveFocus(code === KEY_DOWN || code === KEY_RIGHT ? 1 : -1);
      event.preventDefault();
      return;
    }

    // With a keyboard, arrows step between buttons and checkboxes only; in a
    // field they belong to the field, and with nothing focused they scroll.
    if (!vertical || isTextEntry(target)) return;
    if (target === null || !container.contains(target as Node) || target === container) return;
    moveFocus(code === KEY_DOWN ? 1 : -1);
    event.preventDefault();
  };

  root.addEventListener('keydown', onKeyDown, true);

  /** Steps a drop-down to its next or previous choice, as a viewer would. */
  const stepSelect = (select: HTMLSelectElement, step: number): void => {
    const count = select.options.length;
    if (count === 0) return;
    select.selectedIndex = (select.selectedIndex + step + count) % count;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };

  /** Moves to the next or previous section heading, opening nothing. */
  const jumpSection = (step: number): void => {
    const list = focusables();
    const headings = list.filter((element) => element.tagName.toLowerCase() === 'summary');
    if (headings.length === 0) return;
    const active = root.activeElement as HTMLElement | null;
    const at = active === null ? -1 : list.indexOf(active);
    let target: HTMLElement | undefined;
    if (step > 0) target = headings.filter((heading) => list.indexOf(heading) > at)[0];
    else {
      const before = headings.filter((heading) => list.indexOf(heading) < at);
      target = before[before.length - 1];
    }
    if (target === undefined) return;
    target.focus();
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView(true);
  };

  const navigate = (input: PanelInput): void => {
    if (!visible) return;
    const active = root.activeElement as HTMLElement | null;
    const focused = active !== null && container.contains(active) && active !== container ? active : null;
    if (focused === null && input !== 'next-section' && input !== 'previous-section') {
      // Nothing to act on yet: the first press only lands somewhere sensible.
      focusLikelyStep();
      return;
    }
    const tag = focused === null ? '' : focused.tagName.toLowerCase();

    switch (input) {
      case 'up':
        moveFocus(-1);
        return;
      case 'down':
        moveFocus(1);
        return;
      case 'left':
      case 'right':
        if (tag === 'select') stepSelect(focused as HTMLSelectElement, input === 'right' ? 1 : -1);
        else moveFocus(input === 'right' ? 1 : -1);
        return;
      case 'activate':
        if (tag === 'select') stepSelect(focused as HTMLSelectElement, 1);
        else if (tag === 'button' || tag === 'summary') (focused as HTMLElement).click();
        else if (tag === 'input' && (focused as HTMLInputElement).type === 'checkbox') {
          (focused as HTMLInputElement).click();
        }
        // A text field has nothing to press: it is already focused for typing.
        return;
      case 'next-section':
        jumpSection(1);
        return;
      case 'previous-section':
        jumpSection(-1);
        return;
    }
  };

  // --- Public ---------------------------------------------------------------

  const show = (): void => {
    if (visible) return;
    visible = true;
    setClass(container, HIDDEN_CLASS, false);
    container.scrollTop = 0;
    renderSteps();
    startLogPolling();
    // Every time it opens, unless the viewer is mid-edit: the settings may have
    // been changed by hand or from another screen since they were drawn.
    if (!isDirty() && !hasInvalid()) void reload();
    focusLikelyStep();
  };

  const hide = (): void => {
    if (!visible) return;
    visible = false;
    setClass(container, HIDDEN_CLASS, true);
    stopLogPolling();
    const active = root.activeElement as HTMLElement | null;
    if (active !== null && container.contains(active)) active.blur();
  };

  renderSteps();

  return {
    show,
    hide,
    isVisible: () => visible,

    setMode: (next) => {
      mode = next;
      title.textContent = next === 'playback' ? 'Options' : 'VideoJuke';
      renderSteps();
    },

    applyPipeline: (state) => {
      pipeline = withChoice(state);
      renderSteps();
    },

    applyStatus: (next) => {
      pipeline = withChoice(next.pipeline);
      // The gauge is the selected deck's, so it follows a deck picked here too.
      const selected = deckStatuses().filter((deck) => deck.id === pipeline.activeDeckId)[0];
      status =
        selected === undefined ? next : { ...next, preprocessedQueue: selected.preprocessedQueue };
      renderSteps();
    },

    notifyRevision: (revision) => {
      if (!visible || loaded === null || loaded.revision === revision) return;
      if (isDirty() || hasInvalid() || saving) return;
      void reload();
    },

    showMessage,
    navigate,

    cleanup: () => {
      if (disposed) return;
      disposed = true;
      disarm();
      stopLogPolling();
      root.removeEventListener('keydown', onKeyDown, true);
      container.innerHTML = '';
      stopBannerTimer();
      setClass(banner, HIDDEN_CLASS, true);
    },
  };
};
