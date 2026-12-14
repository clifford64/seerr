import useToasts from '@app/hooks/useToasts';
import { UserType, useUser } from '@app/hooks/useUser';
import defineMessages from '@app/utils/defineMessages';
import axios from 'axios';
import { useCallback, useState } from 'react';
import { useIntl } from 'react-intl';
import { mutate } from 'swr';

const messages = defineMessages('components.TitleCard', {
  plexWatchlistSuccess:
    '<strong>{title}</strong> added to your <PlexLink>Plex watchlist</PlexLink>.',
  plexWatchlistDeleted:
    '<strong>{title}</strong> removed from your <PlexLink>Plex watchlist</PlexLink>.',
  plexWatchlistError:
    'Something went wrong updating your Plex watchlist. Please try again.',
});

interface PlexWatchlistResponse {
  tmdbId: number;
  mediaType: string;
  ratingKey: string;
  changed: boolean;
  onWatchlist: boolean;
}

interface UsePlexWatchlistResult {
  /** True when the Plex account owns the watchlist, so writes go to Plex. */
  isPlexUser: boolean;
  /** Star shown when false, minus shown when true. */
  onPlexWatchlist: boolean;
  setOnPlexWatchlist: (value: boolean) => void;
  isUpdating: boolean;
  addToPlex: (
    tmdbId: number | undefined,
    mediaType: string,
    title: string | undefined
  ) => Promise<void>;
  removeFromPlex: (
    tmdbId: number | undefined,
    mediaType: string,
    title: string | undefined
  ) => Promise<void>;
}

/**
 * Writes to the Plex watchlist for Plex users.
 *
 * Seerr can read the Plex watchlist but never wrote to it, and it hid the star
 * button for Plex users on the assumption that Plex owns the list. This hook
 * is the shared implementation the title card and the movie and TV detail
 * pages all call, so the behaviour stays identical in all three places.
 */
export default function usePlexWatchlist(
  initialOnWatchlist = false
): UsePlexWatchlistResult {
  const { user } = useUser();
  const { addToast } = useToasts();
  const intl = useIntl();

  const [onPlexWatchlist, setOnPlexWatchlist] =
    useState<boolean>(initialOnWatchlist);
  const [isUpdating, setIsUpdating] = useState<boolean>(false);

  const isPlexUser = user?.userType === UserType.PLEX;

  const plexLink = (msg: React.ReactNode) => (
    <a
      href="https://support.plex.tv/articles/universal-watchlist/"
      className="text-white transition duration-300 hover:underline"
      target="_blank"
      rel="noreferrer"
    >
      {msg}
    </a>
  );

  const addToPlex = useCallback(
    async (
      tmdbId: number | undefined,
      mediaType: string,
      title: string | undefined
    ): Promise<void> => {
      if (!tmdbId) {
        return;
      }

      setIsUpdating(true);

      try {
        await axios.post<PlexWatchlistResponse>('/api/v1/plex-watchlist', {
          tmdbId,
          mediaType,
        });

        addToast(
          <span>
            {intl.formatMessage(messages.plexWatchlistSuccess, {
              title,
              PlexLink: plexLink,
            })}
          </span>,
          { appearance: 'success', autoDismiss: true }
        );

        setOnPlexWatchlist(true);
        mutate('/api/v1/discover/watchlist');
      } catch {
        addToast(intl.formatMessage(messages.plexWatchlistError), {
          appearance: 'error',
          autoDismiss: true,
        });
      } finally {
        setIsUpdating(false);
      }
    },
    [addToast, intl]
  );

  const removeFromPlex = useCallback(
    async (
      tmdbId: number | undefined,
      mediaType: string,
      title: string | undefined
    ): Promise<void> => {
      if (!tmdbId) {
        return;
      }

      setIsUpdating(true);

      try {
        await axios.delete<PlexWatchlistResponse>(
          `/api/v1/plex-watchlist/${tmdbId}?mediaType=${mediaType}`
        );

        addToast(
          <span>
            {intl.formatMessage(messages.plexWatchlistDeleted, {
              title,
              PlexLink: plexLink,
            })}
          </span>,
          { appearance: 'info', autoDismiss: true }
        );

        setOnPlexWatchlist(false);
        mutate('/api/v1/discover/watchlist');
      } catch {
        addToast(intl.formatMessage(messages.plexWatchlistError), {
          appearance: 'error',
          autoDismiss: true,
        });
      } finally {
        setIsUpdating(false);
      }
    },
    [addToast, intl]
  );

  return {
    isPlexUser,
    onPlexWatchlist,
    setOnPlexWatchlist,
    isUpdating,
    addToPlex,
    removeFromPlex,
  };
}
