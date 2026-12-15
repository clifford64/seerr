import useToasts from '@app/hooks/useToasts';
import { UserType, useUser } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import axios from 'axios';
import type { ReactNode } from 'react';
import { useCallback, useState } from 'react';
import { useIntl } from 'react-intl';
import useSWR, { mutate } from 'swr';

const PLEX_WATCHLIST_KEY = '/api/v1/plex-watchlist';

const messages = defineMessages('components.TitleCard', {
  plexWatchlistSuccess:
    '<strong>{title}</strong> added to your <PlexLink>Plex watchlist</PlexLink>.',
  plexWatchlistDeleted:
    '<strong>{title}</strong> removed from your <PlexLink>Plex watchlist</PlexLink>.',
  plexWatchlistAlready:
    '<strong>{title}</strong> is already on your <PlexLink>Plex watchlist</PlexLink>.',
  plexWatchlistError:
    'Something went wrong updating your Plex watchlist. Please try again.',
});

interface PlexWatchlistEntry {
  ratingKey: string;
  tmdbId: number;
  mediaType: string;
  title: string;
}

interface PlexWatchlistResponse {
  totalSize: number;
  results: PlexWatchlistEntry[];
}

interface PlexWatchlistMutation {
  tmdbId: number;
  mediaType: string;
  ratingKey: string;
  changed: boolean;
  onWatchlist: boolean;
}

function matchesEntry(
  entry: PlexWatchlistEntry,
  tmdbId?: number,
  mediaType?: string
): boolean {
  return (
    !!tmdbId &&
    !!mediaType &&
    entry.tmdbId === tmdbId &&
    entry.mediaType === mediaType
  );
}

/**
 * react-intl requires a function for every tag a message uses. Leaving one out
 * makes the whole message fall back to its raw template, which is what showed
 * the literal <strong>{title}</strong> in the toast.
 */
const strong = (msg: ReactNode) => <strong>{msg}</strong>;

const plexLink = (msg: ReactNode) => (
  <a
    href="https://support.plex.tv/articles/universal-watchlist/"
    className="text-white transition duration-300 hover:underline"
    target="_blank"
    rel="noreferrer"
  >
    {msg}
  </a>
);

/**
 * Reads and writes the Plex watchlist for Plex users.
 *
 * Seerr can read the Plex watchlist but never wrote to it, and it hid the star
 * button for Plex users on the assumption that Plex owns the list. This hook is
 * the shared implementation the title card and the movie and TV detail pages
 * all call, so the behaviour stays identical in all three places.
 *
 * Membership is derived from the watchlist itself rather than from a value
 * passed in by the caller. The detail pages load their media asynchronously,
 * so anything seeded from a prop is stale by the time it renders, and
 * `onUserWatchlist` is Seerr's own list rather than Plex's.
 */
export default function usePlexWatchlist(tmdbId?: number, mediaType?: string) {
  const { user } = useUser();
  const { addToast } = useToasts();
  const intl = useIntl();

  const isPlexUser = user?.userType === UserType.PLEX;
  const [isUpdating, setIsUpdating] = useState<boolean>(false);

  // One shared request for every card and detail page on the screen, since
  // SWR dedupes by key. The watchlist is small enough to fetch whole.
  const { data } = useSWR<PlexWatchlistResponse>(
    isPlexUser ? PLEX_WATCHLIST_KEY : null,
    { revalidateOnMount: true }
  );

  const onPlexWatchlist = !!data?.results?.some((entry) =>
    matchesEntry(entry, tmdbId, mediaType)
  );

  const applyEntry = useCallback(
    (entry: PlexWatchlistEntry | null): void => {
      mutate<PlexWatchlistResponse>(
        PLEX_WATCHLIST_KEY,
        (current) => {
          if (!current) {
            return current;
          }

          const results = (current.results ?? []).filter(
            (existing) => !matchesEntry(existing, tmdbId, mediaType)
          );

          return {
            ...current,
            results: entry ? [...results, entry] : results,
          };
        },
        { revalidate: false }
      );
    },
    [mediaType, tmdbId]
  );

  const update = useCallback(
    async (action: 'add' | 'remove', title?: string): Promise<void> => {
      if (!tmdbId || !mediaType) {
        return;
      }

      // Plex has no way to look an item up by TMDB id, so without a title
      // there is nothing to search on and the add cannot be resolved.
      if (action === 'add' && !title) {
        return;
      }

      setIsUpdating(true);

      try {
        const response =
          action === 'add'
            ? await axios.post<PlexWatchlistMutation>(PLEX_WATCHLIST_KEY, {
                tmdbId,
                mediaType,
                title,
              })
            : await axios.delete<PlexWatchlistMutation>(
                `${PLEX_WATCHLIST_KEY}/${tmdbId}?mediaType=${mediaType}`
              );

        applyEntry(
          action === 'add' && response.data.onWatchlist
            ? {
                tmdbId,
                mediaType,
                ratingKey: response.data.ratingKey,
                title: title ?? '',
              }
            : null
        );

        // Plex reports whether it actually changed anything, so say so rather
        // than claiming an add that was already in place.
        const alreadyPresent = action === 'add' && !response.data.changed;

        addToast(
          <span>
            {intl.formatMessage(
              alreadyPresent
                ? messages.plexWatchlistAlready
                : action === 'add'
                  ? messages.plexWatchlistSuccess
                  : messages.plexWatchlistDeleted,
              { title, strong, PlexLink: plexLink }
            )}
          </span>,
          {
            appearance: action === 'add' ? 'success' : 'info',
            autoDismiss: true,
          }
        );
      } catch {
        addToast(intl.formatMessage(messages.plexWatchlistError), {
          appearance: 'error',
          autoDismiss: true,
        });
      } finally {
        setIsUpdating(false);
        // The optimistic update above is provisional; revalidate so the
        // server's view is what ends up on screen.
        mutate(PLEX_WATCHLIST_KEY);
        mutate('/api/v1/discover/watchlist');
      }
    },
    [addToast, applyEntry, intl, mediaType, tmdbId]
  );

  const addToPlex = useCallback(
    (title?: string): Promise<void> => update('add', title),
    [update]
  );

  const removeFromPlex = useCallback(
    (title?: string): Promise<void> => update('remove', title),
    [update]
  );

  return {
    isPlexUser,
    onPlexWatchlist,
    isUpdating,
    addToPlex,
    removeFromPlex,
  };
}
