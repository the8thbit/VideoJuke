import { findDeck, toLibraryConfig, type AppConfig, type LibraryConfig } from '../types/config';
import { stableStringify } from '../util/objects';
import { indexRelevantConfigFingerprint } from './hash';

/**
 * What a settings change costs a library that is already playing.
 *
 * - `none`: nothing already prepared is affected.
 * - `requeue`: the videos already transcoded were chosen or encoded under the
 *   old settings, so a fresh batch is needed.
 * - `reindex`: the change alters what the library contains, so it is re-scanned
 *   first and then requeued.
 */
export type ConfigChangeImpact = 'none' | 'requeue' | 'reindex';

/**
 * The settings baked into a queued video: which one was picked (the directory
 * biases, whether they scale with directory size, and the length bias) and how
 * it was encoded (the audio chain, and how long an image is held on screen).
 *
 * Crossfade timing is deliberately not here, although it is computed during
 * transcoding: the player derives it again from the video's length and the
 * settings in force, so a new fade length applies to the very next video.
 * Performance settings change how fast a transcode runs, not what it produces.
 */
const queueRelevantFingerprint = (config: LibraryConfig): string =>
  stableStringify({
    directories: config.directories,
    selection: config.selection,
    audio: config.audio,
    imageDisplayDuration: config.images.displayDuration,
  });

/** What a change costs one deck, given the settings as that deck sees them. */
export const classifyLibraryChange = (
  previous: LibraryConfig,
  next: LibraryConfig,
): ConfigChangeImpact => {
  if (indexRelevantConfigFingerprint(previous) !== indexRelevantConfigFingerprint(next)) {
    return 'reindex';
  }
  if (queueRelevantFingerprint(previous) !== queueRelevantFingerprint(next)) return 'requeue';
  return 'none';
};

/**
 * What a change costs the library as a whole: the most any one deck has to do.
 * A deck that is new has never been scanned, so it counts as a re-index; one
 * that was removed or only renamed costs the decks that remain nothing.
 */
export const classifyConfigChange = (previous: AppConfig, next: AppConfig): ConfigChangeImpact => {
  let strongest: ConfigChangeImpact = 'none';
  for (let index = 0; index < next.decks.length; index += 1) {
    const deck = next.decks[index];
    if (deck === undefined) continue;
    const before = findDeck(previous, deck.id);
    if (before === null) return 'reindex';
    const impact = classifyLibraryChange(
      toLibraryConfig(previous, before),
      toLibraryConfig(next, deck),
    );
    if (impact === 'reindex') return 'reindex';
    if (impact === 'requeue') strongest = 'requeue';
  }
  return strongest;
};
