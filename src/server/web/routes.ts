import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';

import { toIsoTimestamp } from '../../shared/time/clock';
import type { Logger } from '../../shared/types/logging';
import { DECK_PARAM, HTTP_ROUTES } from '../../shared/types/protocol';
import { toError } from '../../shared/types/result';
import type { PlayableVideo, PreprocessedVideo } from '../../shared/types/video';
import { readField } from '../../shared/util/decode';
import { isPlainObject } from '../../shared/util/objects';
import type { PlayerService } from '../api/playerService';
import { decodeLeaderPublication } from '../domain/leaderPublication';
import type { VideoPathGuard } from '../domain/videoPaths';
import { decodePreprocessedVideo, decodePreprocessedVideoList } from '../domain/videoRecords';

export interface PlayerRouterOptions {
  readonly service: PlayerService;
  readonly logger: Logger;
  /**
   * Applied to every video record in a request body. A body is the least
   * trusted input this process has: `cors()` makes these routes reachable from
   * any page the user happens to have open.
   */
  readonly videoPaths: VideoPathGuard;
}

/** Every command route answers with this, so a client can ignore the body. */
const ACKNOWLEDGED = { ok: true } as const;

type AsyncRequestHandler = (request: Request, response: Response) => Promise<void>;

/**
 * Accepts either the video itself as the body or a `{ video }` wrapper.
 *
 * `express.json` runs in strict mode, so a bare `null` body is rejected before
 * a handler ever sees it; the wrapper is therefore the only way for a client to
 * say "no video" on the routes where that is a legal argument.
 */
const readVideo = (body: unknown, guard: VideoPathGuard): PreprocessedVideo | null => {
  const wrapped = readField(body, 'video');
  return decodePreprocessedVideo(wrapped === undefined ? body : wrapped, guard);
};

const readVideoList = (body: unknown, guard: VideoPathGuard): readonly PreprocessedVideo[] => {
  const wrapped = readField(body, 'videos');
  return decodePreprocessedVideoList(wrapped === undefined ? body : wrapped, guard);
};

/** The `enabled` flag of the auto-queue and auto-play routes, or null if absent. */
const readEnabled = (body: unknown): boolean | null => {
  const enabled = readField(body, 'enabled');
  return typeof enabled === 'boolean' ? enabled : null;
};

/** A deck id from a body field or a query parameter, or undefined for "the selected one". */
const readDeckId = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const readMessage = (body: unknown): string | null => {
  const message = readField(body, 'message');
  return typeof message === 'string' && message.trim() !== '' ? message : null;
};

/**
 * A 204 is this transport's spelling of `null`. The legacy route sent the JSON
 * literal `null` with a 200, which meant every client had to parse a body
 * before it could tell "here is a video" from "there is nothing to play".
 */
const sendVideo = (response: Response, video: PlayableVideo | null): void => {
  if (video === null) {
    response.status(204).end();
    return;
  }
  response.json(video);
};

const sendBadRequest = (response: Response, reason: string): void => {
  response.status(400).json({ error: reason });
};

/**
 * Maps HTTP onto {@link PlayerService}. Nothing here decides anything: the
 * session owns queue validation, which is why the legacy "retry up to five
 * times when the processed file is missing" block has no counterpart. That
 * block also assigned to a `const`-declared binding, so the one path meant to
 * recover from a missing file threw a TypeError instead.
 */
export const createPlayerRouter = ({
  service,
  logger,
  videoPaths,
}: PlayerRouterOptions): Router => {
  const router = Router();

  /**
   * Express 4 does not await handlers, so a rejected promise would escape as an
   * unhandled rejection and the client would wait for a response that never
   * comes. Every failure becomes a 500 with a JSON body instead.
   */
  const asyncHandler =
    (handle: AsyncRequestHandler): RequestHandler =>
    (request, response) => {
      handle(request, response).catch((thrown: unknown) => {
        const error = toError(thrown);
        logger.error(`${request.method} ${request.path} failed`, error);
        if (response.headersSent) {
          // The status line is already on the wire; cutting the connection is
          // the only way left to tell the client the body is incomplete.
          response.destroy();
          return;
        }
        response.status(500).json({ error: error.message });
      });
    };

  router.get(
    HTTP_ROUTES.config,
    asyncHandler(async (_request, response) => {
      response.json(await service.getConfig());
    }),
  );

  router.get(
    HTTP_ROUTES.status,
    asyncHandler(async (_request, response) => {
      response.json(await service.getStatus());
    }),
  );

  router.get(
    HTTP_ROUTES.detailedStats,
    asyncHandler(async (_request, response) => {
      response.json(await service.getDetailedStats());
    }),
  );

  router.post(
    HTTP_ROUTES.startIndex,
    asyncHandler(async (_request, response) => {
      await service.startIndex();
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.startQueue,
    asyncHandler(async (_request, response) => {
      await service.startQueue();
      response.json(ACKNOWLEDGED);
    }),
  );

  // Same shape as the two above: each answers at once and runs in the background.
  const pipelineCommands: readonly (readonly [string, () => Promise<void>])[] = [
    [HTTP_ROUTES.clearIndex, () => service.clearIndex()],
    [HTTP_ROUTES.clearQueue, () => service.clearQueue()],
    [HTTP_ROUTES.requeue, () => service.requeue()],
  ];
  for (const [route, run] of pipelineCommands) {
    router.post(
      route,
      asyncHandler(async (_request, response) => {
        await run();
        response.json(ACKNOWLEDGED);
      }),
    );
  }

  router.post(
    HTTP_ROUTES.autoQueue,
    asyncHandler(async (request, response) => {
      const enabled = readEnabled(request.body);
      if (enabled === null) {
        sendBadRequest(response, 'expected { enabled: boolean }');
        return;
      }
      await service.setAutoQueue(enabled);
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.autoPlay,
    asyncHandler(async (request, response) => {
      const enabled = readEnabled(request.body);
      if (enabled === null) {
        sendBadRequest(response, 'expected { enabled: boolean }');
        return;
      }
      await service.setAutoPlay(enabled);
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.activeDeck,
    asyncHandler(async (request, response) => {
      const deckId = readDeckId(readField(request.body, 'deckId'));
      if (deckId === undefined) {
        sendBadRequest(response, 'expected { deckId: string }');
        return;
      }
      await service.setActiveDeck(deckId);
      response.json(ACKNOWLEDGED);
    }),
  );

  router.get(
    HTTP_ROUTES.settings,
    asyncHandler(async (_request, response) => {
      response.json(await service.getEditableConfig());
    }),
  );

  // Anyone holding the access token can already drive the player; this also
  // lets them change what it plays from, which is the point of the panel.
  // The token itself is the one field a save cannot touch.
  router.post(
    HTTP_ROUTES.settings,
    asyncHandler(async (request, response) => {
      const patch: unknown = request.body;
      if (!isPlainObject(patch)) {
        sendBadRequest(response, 'expected an object of changed settings');
        return;
      }
      response.json(await service.saveConfig(patch));
    }),
  );

  router.get(
    HTTP_ROUTES.recentLog,
    asyncHandler(async (_request, response) => {
      response.json(await service.getRecentLog());
    }),
  );

  router.get(
    HTTP_ROUTES.nextVideo,
    asyncHandler(async (request, response) => {
      sendVideo(response, await service.takeNextVideo(readDeckId(request.query[DECK_PARAM])));
    }),
  );

  router.get(
    HTTP_ROUTES.previousVideo,
    asyncHandler(async (_request, response) => {
      sendVideo(response, await service.takePreviousVideo());
    }),
  );

  router.post(
    HTTP_ROUTES.ensurePlayable,
    asyncHandler(async (request, response) => {
      const video = readVideo(request.body, videoPaths);
      if (video === null) {
        sendBadRequest(response, 'expected a preprocessed video');
        return;
      }
      sendVideo(response, await service.ensurePlayable(video));
    }),
  );

  router.post(
    HTTP_ROUTES.videoEnded,
    asyncHandler(async (request, response) => {
      const video = readVideo(request.body, videoPaths);
      if (video === null) {
        sendBadRequest(response, 'expected a preprocessed video');
        return;
      }
      await service.recordVideoEnded(video);
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.videoError,
    asyncHandler(async (request, response) => {
      const message = readMessage(request.body);
      if (message === null) {
        sendBadRequest(response, 'expected a non-empty message');
        return;
      }
      await service.recordVideoError(message);
      response.json(ACKNOWLEDGED);
    }),
  );

  // The video is optional on both of these: the client may skip before it has
  // anything loaded, so an undecodable body means "no video", not a bad request.
  router.post(
    HTTP_ROUTES.manualSkip,
    asyncHandler(async (request, response) => {
      await service.recordManualSkip(readVideo(request.body, videoPaths));
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.returnToPrevious,
    asyncHandler(async (request, response) => {
      await service.recordReturnToPrevious(readVideo(request.body, videoPaths));
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.syncPlaybackQueue,
    asyncHandler(async (request, response) => {
      await service.syncPlaybackQueue(
        readVideoList(request.body, videoPaths),
        readDeckId(readField(request.body, 'deckId')),
      );
      response.json(ACKNOWLEDGED);
    }),
  );

  router.get(
    HTTP_ROUTES.getLeaderState,
    asyncHandler(async (_request, response) => {
      response.json(await service.getLeaderState());
    }),
  );

  router.post(
    HTTP_ROUTES.publishLeaderState,
    asyncHandler(async (request, response) => {
      // Shared with the IPC handler, so the two transports cannot decode the
      // same protocol message differently. They once did, and the Electron copy
      // was the one that was wrong.
      const published = decodeLeaderPublication(request.body, videoPaths);
      if (published === null) {
        sendBadRequest(response, 'expected a preprocessed video');
        return;
      }
      await service.publishLeaderState(published);
      response.json(ACKNOWLEDGED);
    }),
  );

  router.post(
    HTTP_ROUTES.locatePlayable,
    asyncHandler(async (request, response) => {
      const video = readVideo(request.body, videoPaths);
      if (video === null) {
        sendBadRequest(response, 'expected a preprocessed video');
        return;
      }
      sendVideo(response, await service.locatePlayable(video));
    }),
  );

  router.post(
    HTTP_ROUTES.toggleArchiveFlag,
    asyncHandler(async (request, response) => {
      const video = readVideo(request.body, videoPaths);
      if (video === null) {
        sendBadRequest(response, 'expected a preprocessed video');
        return;
      }
      response.json({ flagged: await service.toggleArchiveFlag(video) });
    }),
  );

  router.post(
    HTTP_ROUTES.toggleFavorite,
    asyncHandler(async (request, response) => {
      const video = readVideo(request.body, videoPaths);
      if (video === null) {
        sendBadRequest(response, 'expected a preprocessed video');
        return;
      }
      response.json({ favorite: await service.toggleFavorite(video) });
    }),
  );

  router.get(HTTP_ROUTES.health, (_request, response) => {
    response.json({ status: 'ok', timestamp: toIsoTimestamp(Date.now()) });
  });

  return router;
};
