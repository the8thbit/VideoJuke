import { isAbsolute, join, resolve } from 'path';

import { MAIN_DECK_ID, type SystemConfig } from '../../shared/types/config';

/** Every filesystem location the application reads or writes. */
export interface AppPaths {
  /** Where user data lives: the config file, the cache and the temp directory. */
  readonly workingDirectory: string;
  /** Where the application itself is installed, holding the shipped defaults. */
  readonly installDirectory: string;
  readonly configFile: string;
  readonly defaultConfigFile: string;
  readonly cacheDirectory: string;
  readonly tempDirectory: string;
  /** Where archived videos are moved to; never scanned. */
  readonly archiveDirectory: string;
  /** The main deck's index and saved queue; see {@link deckPaths} for the others. */
  readonly videoIndexFile: string;
  readonly queueStateFile: string;
  readonly historyFile: string;
  /** Which deck was selected, so a restart comes back to it. */
  readonly activeDeckFile: string;
  /**
   * The archive list, beside config.json rather than in the cache.
   *
   * It records what the viewer asked for, not something this application can
   * recompute, so it must outlive a cache that is safe to delete - and it is
   * meant to be read, and edited, before `npm run archive` acts on it.
   */
  readonly archiveFlagsFile: string;
  /** The viewer's favorites, beside the archive list for the same reasons. */
  readonly favoritesFile: string;
}

export type DirectoryOverrides = Pick<
  SystemConfig,
  'cacheDirectory' | 'tempDirectory' | 'archiveDirectory'
>;

export interface AppPathsOptions {
  /** Normally process.cwd(), so a user can keep several libraries side by side. */
  readonly workingDirectory: string;
  /** Derived from the compiled bundle's location; read-only once packaged. */
  readonly installDirectory: string;
  readonly directories?: DirectoryOverrides;
}

const DEFAULT_OVERRIDES: DirectoryOverrides = {
  cacheDirectory: './cache',
  tempDirectory: './temp',
  archiveDirectory: './archive',
};

const resolveAgainst = (root: string, path: string): string =>
  isAbsolute(path) ? path : resolve(root, path);

/**
 * Resolves the layout in one place so no module has to guess where the cache
 * lives.
 *
 * User data is anchored to the working directory, which is what lets the same
 * installation serve different video libraries from different directories, and
 * is where the original code put it. The shipped `config.default.json` is
 * anchored to the install directory instead, because once the app is packaged
 * that tree is read-only and may be nowhere near the working directory.
 */
export const resolveAppPaths = ({
  workingDirectory,
  installDirectory,
  directories = DEFAULT_OVERRIDES,
}: AppPathsOptions): AppPaths => {
  const cacheDirectory = resolveAgainst(workingDirectory, directories.cacheDirectory);
  const tempDirectory = resolveAgainst(workingDirectory, directories.tempDirectory);
  const archiveDirectory = resolveAgainst(workingDirectory, directories.archiveDirectory);

  return {
    workingDirectory,
    installDirectory,
    configFile: join(workingDirectory, 'config.json'),
    defaultConfigFile: join(installDirectory, 'config.default.json'),
    cacheDirectory,
    tempDirectory,
    archiveDirectory,
    videoIndexFile: join(cacheDirectory, 'video-index.json'),
    queueStateFile: join(cacheDirectory, 'queue-state.json'),
    historyFile: join(cacheDirectory, 'persisted-history.json'),
    activeDeckFile: join(cacheDirectory, 'active-deck.json'),
    archiveFlagsFile: join(workingDirectory, 'flagged_for_archive.json'),
    favoritesFile: join(workingDirectory, 'favorites.json'),
  };
};

/**
 * The same layout with the two files that belong to one deck: its index and its
 * saved queue. Every deck-scoped store is handed this rather than taught about
 * decks, so each reads and writes "the" index file and finds its own.
 *
 * The main deck keeps the unadorned names, which are the ones every version
 * before decks wrote, so an upgrade finds its index and its queue where it left
 * them. Deck ids are restricted to letters, digits, `-` and `_` when the
 * settings are read, which is what makes them safe to put in a file name.
 */
export const deckPaths = (paths: AppPaths, deckId: string): AppPaths =>
  deckId === MAIN_DECK_ID
    ? paths
    : {
        ...paths,
        videoIndexFile: join(paths.cacheDirectory, `video-index.${deckId}.json`),
        queueStateFile: join(paths.cacheDirectory, `queue-state.${deckId}.json`),
      };
