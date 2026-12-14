import PlexTvAPI from '@server/api/plextv';
import { MediaType } from '@server/constants/media';
import { getRepository } from '@server/datasource';
import { User } from '@server/entity/User';
import logger from '@server/logger';
import { Router } from 'express';
import { z } from 'zod';

const plexWatchlistRoutes = Router();

/**
 * Plex pages the watchlist with X-Plex-Container-Size but stops returning
 * items somewhere past 200, and paging is not safe here: getWatchlist replays
 * its cached ETag response and ignores the requested offset, so a second page
 * would return the first one again.
 */
const WATCHLIST_SIZE = 200;

const plexWatchlistCreate = z.object({
  tmdbId: z.coerce.number().int().positive(),
  mediaType: z.nativeEnum(MediaType),
  // Plex cannot be queried by TMDB id, so the title is what it searches on.
  title: z.string().min(1),
});

interface PlexWatchlistMutationResponse {
  tmdbId: number;
  mediaType: MediaType;
  ratingKey: string;
  changed: boolean;
  onWatchlist: boolean;
}

/**
 * Seerr can read the Plex watchlist but, until now, could not write to it.
 * These routes close that gap so the star button on a title card can drive the
 * Plex watchlist directly.
 *
 * Plex keys the watchlist by ratingKey while Seerr only knows TMDB ids, so
 * every mutation resolves the id first.
 */
async function getUserPlexToken(userId: number): Promise<string | null> {
  const user = await getRepository(User).findOne({
    where: { id: userId },
    select: ['id', 'plexToken'],
  });

  return user?.plexToken ?? null;
}

function plexTypeFor(mediaType: MediaType): 'movie' | 'show' {
  return mediaType === MediaType.MOVIE ? 'movie' : 'show';
}

plexWatchlistRoutes.get('/', async (req, res, next) => {
  if (!req.user) {
    return next({ status: 401, message: 'You must be logged in.' });
  }

  const plexToken = await getUserPlexToken(req.user.id);

  if (!plexToken) {
    return res.status(400).json({
      message:
        'No Plex account is linked to this user, so there is no Plex watchlist.',
    });
  }

  try {
    const watchlist = await new PlexTvAPI(plexToken).getWatchlist({
      offset: 0,
      size: WATCHLIST_SIZE,
      throwOnError: true,
    });

    const results = watchlist.items.map((item) => ({
      ratingKey: item.ratingKey,
      tmdbId: item.tmdbId,
      mediaType: item.type === 'show' ? MediaType.TV : MediaType.MOVIE,
      title: item.title,
    }));

    // Without this a client that never calls the endpoint is indistinguishable
    // from one whose calls all fail, since neither produces a log line.
    logger.info('Read Plex watchlist', {
      label: 'Plex Watchlist',
      userId: req.user.id,
      totalSize: watchlist.totalSize,
      returned: results.length,
    });

    return res.json({
      totalSize: watchlist.totalSize,
      results,
    });
  } catch (error) {
    logger.error('Failed to read Plex watchlist', {
      label: 'Plex Watchlist',
      errorMessage: error.message,
    });

    return next({
      status: 502,
      message: 'Unable to reach the Plex watchlist.',
    });
  }
});

plexWatchlistRoutes.post('/', async (req, res, next) => {
  if (!req.user) {
    return next({ status: 401, message: 'You must be logged in.' });
  }

  const values = plexWatchlistCreate.safeParse(req.body);

  if (!values.success) {
    return next({ status: 400, message: 'Invalid request body.' });
  }

  const { tmdbId, mediaType, title } = values.data;
  const plexToken = await getUserPlexToken(req.user.id);

  if (!plexToken) {
    return next({
      status: 400,
      message: 'No Plex account is linked to this user.',
    });
  }

  try {
    const plex = new PlexTvAPI(plexToken);
    const plexType = plexTypeFor(mediaType);

    // Plex rejects adding something that is already on the list, and the
    // button can be showing a stale state, so check before writing.
    const watchlist = await plex.getWatchlist({
      offset: 0,
      size: WATCHLIST_SIZE,
      throwOnError: true,
    });
    const existing = watchlist.items.find(
      (item) => item.tmdbId === tmdbId && item.type === plexType
    );

    const ratingKey =
      existing?.ratingKey ??
      (await plex.resolveRatingKey(tmdbId, plexType, title));

    if (!existing) {
      await plex.addToWatchlist(ratingKey);
    }

    logger.info('Added item to Plex watchlist', {
      label: 'Plex Watchlist',
      tmdbId,
      mediaType,
      title,
      ratingKey,
      alreadyPresent: !!existing,
    });

    const response: PlexWatchlistMutationResponse = {
      tmdbId,
      mediaType,
      ratingKey,
      changed: !existing,
      onWatchlist: true,
    };

    return res.status(existing ? 200 : 201).json(response);
  } catch (error) {
    logger.error('Failed to add to Plex watchlist', {
      label: 'Plex Watchlist',
      tmdbId,
      mediaType,
      errorMessage: error.message,
    });

    return next({
      status: 502,
      message: 'Unable to add this item to your Plex watchlist.',
    });
  }
});

plexWatchlistRoutes.delete('/:tmdbId', async (req, res, next) => {
  if (!req.user) {
    return next({ status: 401, message: 'You must be logged in.' });
  }

  const tmdbId = Number(req.params.tmdbId);
  const mediaType = req.query.mediaType as MediaType;

  if (!Number.isInteger(tmdbId) || tmdbId <= 0) {
    return next({ status: 400, message: 'Invalid TMDB id.' });
  }

  if (mediaType !== MediaType.MOVIE && mediaType !== MediaType.TV) {
    return next({ status: 400, message: 'Invalid mediaType.' });
  }

  const plexToken = await getUserPlexToken(req.user.id);

  if (!plexToken) {
    return next({
      status: 400,
      message: 'No Plex account is linked to this user.',
    });
  }

  try {
    const plex = new PlexTvAPI(plexToken);

    // The watchlist is small enough to page through, and it is the only
    // reliable way to get from a TMDB id back to the ratingKey that is
    // currently on the list.
    const watchlist = await plex.getWatchlist({
      offset: 0,
      size: WATCHLIST_SIZE,
      throwOnError: true,
    });
    const plexType = plexTypeFor(mediaType);

    const entry = watchlist.items.find(
      (item) => item.tmdbId === tmdbId && item.type === plexType
    );

    if (!entry) {
      const response: PlexWatchlistMutationResponse = {
        tmdbId,
        mediaType,
        ratingKey: '',
        changed: false,
        onWatchlist: false,
      };

      return res.json(response);
    }

    await plex.removeFromWatchlist(entry.ratingKey);

    logger.info('Removed item from Plex watchlist', {
      label: 'Plex Watchlist',
      tmdbId,
      mediaType,
      ratingKey: entry.ratingKey,
    });

    const response: PlexWatchlistMutationResponse = {
      tmdbId,
      mediaType,
      ratingKey: entry.ratingKey,
      changed: true,
      onWatchlist: false,
    };

    return res.json(response);
  } catch (error) {
    logger.error('Failed to remove from Plex watchlist', {
      label: 'Plex Watchlist',
      tmdbId,
      mediaType,
      errorMessage: error.message,
    });

    return next({
      status: 502,
      message: 'Unable to remove this item from your Plex watchlist.',
    });
  }
});

export default plexWatchlistRoutes;
