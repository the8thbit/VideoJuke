import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { classifyConfigChange } from '../src/shared/config/changeImpact';
import { DEFAULT_CONFIG } from '../src/shared/config/defaults';
import { computeConfigHash } from '../src/shared/config/hash';
import { normalizeConfig } from '../src/shared/config/normalize';
import { applyConfigPatch } from '../src/shared/config/patch';
import { asIsoTimestamp, asProcessedVideoPath, asSourceVideoPath } from '../src/shared/types/brand';
import {
  allDirectoryPaths,
  findDeck,
  mainLibrary,
  toClientConfig,
  toLibraryConfig,
  type AppConfig,
} from '../src/shared/types/config';
import type { PlayableVideo } from '../src/shared/types/video';
import type { PlayerCommand } from '../src/client/core/input/commands';
import { attachKeyboardControls } from '../src/client/core/input/keyboard';
import { createPlaybackQueue } from '../src/client/core/queue/playbackQueue';
import { createVideoPathGuard } from '../src/server/domain/videoPaths';
import { deckPaths, resolveAppPaths } from '../src/server/infra/paths';
import { fakeDocument, settle } from './support/fakeMedia';

const silentLogger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => silentLogger,
};

const configOf = (raw: unknown): AppConfig => normalizeConfig(raw).config;

const TWO_DECKS = {
  decks: [
    { id: 'films', name: 'Films', directories: ['/films'] },
    { id: 'music', name: 'Music videos', directories: ['/music', { directory: '/live', bias: 2 }] },
  ],
};

describe('decks in the settings', () => {
  it('reads a file from before decks as one deck called Main', () => {
    const { config, issues } = normalizeConfig({ directories: ['/videos'] });
    assert.deepEqual(config.decks, [
      { id: 'main', name: 'Main', directories: [{ directory: '/videos', bias: 1 }] },
    ]);
    assert.deepEqual(issues, []);
  });

  it('keeps the index of a one-deck library valid across the upgrade', () => {
    // The fingerprint is what a saved index and a saved queue are checked
    // against. It has to come out the same for the old spelling and the new
    // one, or upgrading would re-scan and re-transcode everything.
    const digest = (input: string): string => input;
    const before = configOf({ directories: ['/videos'] });
    const after = configOf({
      decks: [{ id: 'main', name: 'Renamed', directories: ['/videos'] }],
    });
    assert.equal(
      computeConfigHash(mainLibrary(before), digest),
      computeConfigHash(mainLibrary(after), digest),
    );
  });

  it('reads each deck with its own directories and biases', () => {
    const { config, issues } = normalizeConfig(TWO_DECKS);
    assert.deepEqual(issues, []);
    assert.deepEqual(
      config.decks.map((deck) => [deck.id, deck.name, deck.directories.length]),
      [
        ['films', 'Films', 1],
        ['music', 'Music videos', 2],
      ],
    );
    assert.equal(findDeck(config, 'music')?.directories[1]?.bias, 2);
    assert.equal(findDeck(config, 'nothing'), null);
  });

  it('names and numbers a deck written without a name or an id', () => {
    const { config, issues } = normalizeConfig({
      decks: [{ directories: ['/a'] }, { name: 'Late Night!', directories: ['/b'] }],
    });
    assert.deepEqual(issues, []);
    assert.deepEqual(
      config.decks.map((deck) => [deck.id, deck.name]),
      [
        ['deck-1', 'Deck 1'],
        ['late-night', 'Late Night!'],
      ],
    );
  });

  it('will not let two decks share an id, or an id leave the cache directory', () => {
    const { config, issues } = normalizeConfig({
      decks: [
        { id: 'films', name: 'One', directories: ['/a'] },
        { id: 'films', name: 'Two', directories: ['/b'] },
        { id: '../../etc', name: 'Three', directories: ['/c'] },
      ],
    });
    assert.deepEqual(
      config.decks.map((deck) => deck.id),
      ['films', 'films-2', 'three'],
    );
    assert.deepEqual(
      issues.map((issue) => issue.path),
      ['decks[1].id', 'decks[2].id'],
    );
  });

  it('prefers decks to an old top-level list, and says so', () => {
    const { config, issues } = normalizeConfig({ ...TWO_DECKS, directories: ['/old'] });
    assert.equal(config.decks.length, 2);
    assert.deepEqual(
      issues.map((issue) => `${issue.severity} ${issue.path}`),
      ['warning directories'],
    );
  });

  it('reports decks that hold no directories at all', () => {
    const { issues } = normalizeConfig({ decks: [{ id: 'a', name: 'A', directories: [] }] });
    assert.deepEqual(
      issues.map((issue) => `${issue.severity} ${issue.path}`),
      ['error decks'],
    );
  });

  it('ships Play waiting only for the selected deck', () => {
    assert.equal(DEFAULT_CONFIG.startup.waitForAllDecks, false);
  });

  it('gives each deck its own view of the settings', () => {
    const config = configOf(TWO_DECKS);
    const music = findDeck(config, 'music');
    assert.ok(music !== null);
    const view = toLibraryConfig(config, music);
    assert.deepEqual(
      view.directories.map((entry) => entry.directory),
      ['/music', '/live'],
    );
    assert.equal(view.video, config.video);
    assert.deepEqual(allDirectoryPaths(config), ['/films', '/music', '/live']);
  });
});

describe('what a change to the decks costs', () => {
  const base = configOf(TWO_DECKS);

  it('costs nothing to rename a deck, or to delete one', () => {
    const renamed = configOf({
      decks: [{ ...TWO_DECKS.decks[0], name: 'Cinema' }, TWO_DECKS.decks[1]],
    });
    assert.equal(classifyConfigChange(base, renamed), 'none');
    assert.equal(classifyConfigChange(base, configOf({ decks: [TWO_DECKS.decks[0]] })), 'none');
  });

  it('asks for a fresh queue when a bias changes in any deck', () => {
    const next = configOf({
      decks: [
        TWO_DECKS.decks[0],
        { ...TWO_DECKS.decks[1], directories: ['/music', { directory: '/live', bias: 5 }] },
      ],
    });
    assert.equal(classifyConfigChange(base, next), 'requeue');
  });

  it('asks for an index when a deck is new, or its directories change', () => {
    const added = configOf({
      decks: [...TWO_DECKS.decks, { id: 'new', name: 'New', directories: ['/new'] }],
    });
    assert.equal(classifyConfigChange(base, added), 'reindex');
    const moved = configOf({
      decks: [{ ...TWO_DECKS.decks[0], directories: ['/elsewhere'] }, TWO_DECKS.decks[1]],
    });
    assert.equal(classifyConfigChange(base, moved), 'reindex');
  });
});

describe('saving decks', () => {
  it('writes neutral biases as bare paths and drops the old top-level list', () => {
    const { value, touched } = applyConfigPatch(
      { directories: ['/old'], video: { playbackQueueSize: 5 } },
      {
        decks: [
          {
            id: 'films',
            name: 'Films',
            directories: [
              { directory: '/plain', bias: 1 },
              { directory: '/biased', bias: 2 },
            ],
          },
        ],
      },
    );
    assert.deepEqual(value, {
      video: { playbackQueueSize: 5 },
      decks: [
        { id: 'films', name: 'Films', directories: ['/plain', { directory: '/biased', bias: 2 }] },
      ],
    });
    assert.deepEqual(touched, ['decks']);
  });
});

describe('where a deck keeps its files', () => {
  const paths = resolveAppPaths({ workingDirectory: '/vj', installDirectory: '/app' });

  it('leaves the main deck on the names every earlier version wrote', () => {
    assert.equal(deckPaths(paths, 'main'), paths);
  });

  it('files every other deck under its own id, and nothing else moves', () => {
    const own = deckPaths(paths, 'music');
    assert.match(own.videoIndexFile, /video-index\.music\.json$/);
    assert.match(own.queueStateFile, /queue-state\.music\.json$/);
    assert.notEqual(own.videoIndexFile, paths.videoIndexFile);
    assert.equal(own.historyFile, paths.historyFile);
    assert.equal(own.tempDirectory, paths.tempDirectory);
  });
});

describe('paths across decks', () => {
  it('accepts a source inside any deck, selected or not', () => {
    const config = configOf(TWO_DECKS);
    const guard = createVideoPathGuard({ tempDirectory: '/temp', config: () => config });
    assert.equal(guard.acceptsSource('/films/a.mp4'), true);
    assert.equal(guard.acceptsSource('/live/b.mp4'), true);
    assert.equal(guard.acceptsSource('/elsewhere/c.mp4'), false);
  });
});

describe('the deck key', () => {
  const press = (shiftKey: boolean): PlayerCommand[] => {
    const listeners: ((event: unknown) => void)[] = [];
    const target = {
      addEventListener: (type: string, listener: (event: unknown) => void) => {
        if (type === 'keydown') listeners.push(listener);
      },
      removeEventListener: () => undefined,
    } as unknown as Document;
    const sent: PlayerCommand[] = [];
    attachKeyboardControls({
      target,
      dispatch: (command) => sent.push(command),
      logger: silentLogger,
      bindings: () => DEFAULT_CONFIG.controls.keyboard,
    });
    for (const listener of listeners) {
      listener({
        // What a browser reports for the D key, with and without Shift.
        key: shiftKey ? 'D' : 'd',
        shiftKey,
        target: null,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
        defaultPrevented: false,
        preventDefault: () => undefined,
      });
    }
    return sent;
  };

  it('steps forward through the decks, and back with Shift held', () => {
    assert.deepEqual(press(false), ['next-deck']);
    assert.deepEqual(press(true), ['previous-deck']);
  });

  it('binds stopping back to the menu', () => {
    assert.deepEqual(DEFAULT_CONFIG.controls.keyboard.returnToMenu, ['Backspace']);
  });
});

describe("a deck's playback queue", () => {
  const playable = (name: string): PlayableVideo => ({
    originalPath: asSourceVideoPath(`/music/${name}.mp4`),
    filename: `${name}.mp4`,
    directory: '/music',
    addedAt: asIsoTimestamp('2026-01-01T00:00:00.000Z'),
    seasonalDirectory: null,
    processedPath: asProcessedVideoPath(`/temp/processed_${name}.mp4`),
    processedAt: asIsoTimestamp('2026-01-01T00:00:00.000Z'),
    metadata: {
      duration: 60,
      video: { width: 1920, height: 1080, framesPerSecond: 30, codec: 'h264' },
      audio: null,
      container: { fileSize: null, bitrate: null, formatName: null },
    },
    crossfadeTiming: { duration: 0.5, startTime: 59 },
    location: { kind: 'file', path: asProcessedVideoPath(`/temp/processed_${name}.mp4`) },
  });

  const makeQueue = (deckId: string | undefined, available: number) => {
    const asked: (string | undefined)[] = [];
    let served = 0;
    const { document } = fakeDocument();
    const queue = createPlaybackQueue({
      api: {
        takeNextVideo: async (requested) => {
          asked.push(requested);
          if (served >= available) return null;
          served += 1;
          return playable(`v${served}`);
        },
        recordVideoError: async () => undefined,
      },
      config: toClientConfig(
        configOf({
          directories: ['/music'],
          video: { playbackQueueSize: 3, playbackQueueInitializationThreshold: 2 },
          timeouts: { errorRecoveryDelay: 0 },
        }),
      ),
      logger: silentLogger,
      origin: null,
      document: document as unknown as Document,
      ...(deckId === undefined ? {} : { deckId }),
    });
    return { queue, asked };
  };

  it('draws from its own deck and marks what it queues with it', async () => {
    const { queue, asked } = makeQueue('music', 5);
    await queue.fill(2);
    assert.deepEqual(asked, ['music', 'music']);
    assert.equal(queue.takeNext()?.deckId, 'music');
    queue.cleanup();
  });

  it('names no deck when it was given none', async () => {
    const { queue, asked } = makeQueue(undefined, 5);
    await queue.fill(1);
    assert.deepEqual(asked, [undefined]);
    assert.equal(queue.takeNext()?.deckId, undefined);
    queue.cleanup();
  });

  it('answers as soon as one video is there, not once the queue is full', async () => {
    const { queue } = makeQueue('music', 5);
    assert.equal(await queue.waitForVideo(), true);
    assert.ok(queue.size() >= 1);
    await settle();
    queue.cleanup();
  });

  it('says so when the deck has nothing to give', async () => {
    const { queue } = makeQueue('music', 0);
    assert.equal(await queue.waitForVideo(), false);
    queue.cleanup();
  });
});
