import type { PlexDevice } from '@server/interfaces/api/plexInterfaces';
import cacheManager from '@server/lib/cache';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { randomUUID } from 'node:crypto';
import xml2js from 'xml2js';
import ExternalAPI from './externalapi';

interface PlexAccountResponse {
  user: PlexUser;
}

interface PlexUser {
  id: number;
  uuid: string;
  email: string;
  joined_at: string;
  username: string;
  title: string;
  thumb: string;
  hasPassword: boolean;
  authToken: string;
  subscription: {
    active: boolean;
    status: string;
    plan: string;
    features: string[];
  };
  roles: {
    roles: string[];
  };
  entitlements: string[];
}

interface ConnectionResponse {
  $: {
    protocol: string;
    address: string;
    port: string;
    uri: string;
    local: string;
  };
}

interface DeviceResponse {
  $: {
    name: string;
    product: string;
    productVersion: string;
    platform: string;
    platformVersion: string;
    device: string;
    clientIdentifier: string;
    createdAt: string;
    lastSeenAt: string;
    provides: string;
    owned: string;
    accessToken?: string;
    publicAddress?: string;
    httpsRequired?: string;
    synced?: string;
    relay?: string;
    dnsRebindingProtection?: string;
    natLoopbackSupported?: string;
    publicAddressMatches?: string;
    presence?: string;
    ownerID?: string;
    home?: string;
    sourceTitle?: string;
  };
  Connection: ConnectionResponse[];
}

interface ServerResponse {
  $: {
    id: string;
    serverId: string;
    machineIdentifier: string;
    name: string;
    lastSeenAt: string;
    numLibraries: string;
    owned: string;
  };
}

interface UsersResponse {
  MediaContainer: {
    User: {
      $: {
        id: string;
        title: string;
        username: string;
        email: string;
        thumb: string;
      };
      Server: ServerResponse[];
    }[];
  };
}

interface WatchlistResponse {
  MediaContainer: {
    totalSize: number;
    Metadata?: {
      ratingKey: string;
    }[];
    Video?: {
      ratingKey: string;
    }[];
  };
}

function isWatchlistResponse(data: unknown): data is WatchlistResponse {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('MediaContainer' in data)
  ) {
    return false;
  }

  const { MediaContainer: container } = data as WatchlistResponse;
  return (
    typeof container === 'object' &&
    container !== null &&
    !Array.isArray(container) &&
    typeof container.totalSize === 'number'
  );
}

type PlexMetadataItem = {
  ratingKey: string;
  type: 'movie' | 'show';
  title: string;
  Guid?: {
    id: `imdb://tt${number}` | `tmdb://${number}` | `tvdb://${number}`;
  }[];
};
interface MetadataResponse {
  MediaContainer?: {
    Metadata?: PlexMetadataItem[];
    Video?: PlexMetadataItem[];
  };
}

interface SearchResponse {
  MediaContainer?: {
    SearchResults?: {
      SearchResult?: { Metadata?: PlexMetadataItem }[];
    }[];
  };
}

export interface PlexWatchlistItem {
  ratingKey: string;
  tmdbId: number;
  tvdbId?: number;
  type: 'movie' | 'show';
  title: string;
}

export interface PlexWatchlistCache {
  etag?: string;
  response: WatchlistResponse;
}

export const WATCHLIST_METADATA_CONCURRENCY = 5;

/**
 * Page size for walking the whole watchlist. Plex rejects some container sizes
 * outright with "Invalid value provided for x-plex-container-size!", so the
 * list is read in pages of a size the API has always accepted rather than in
 * one large request.
 */
export const WATCHLIST_PAGE_SIZE = 100;

/** Hard stop so a watchlist that keeps growing cannot page forever. */
export const WATCHLIST_MAX_ITEMS = 2000;

/**
 * How long an assembled watchlist is reused, in seconds.
 *
 * The UI asks the same question on every page load, and re-reading the whole
 * list each time is the expensive part of this feature. Mutations made through
 * Seerr invalidate it immediately, so this window only affects changes made
 * directly in Plex.
 */
export const FULL_WATCHLIST_TTL = 60;

/**
 * How many search hits to inspect before giving up on a resolve. Titles are
 * shared across unrelated films, so a handful of candidates is plenty and
 * keeps the metadata lookups bounded.
 */
export const RESOLVE_CANDIDATE_LIMIT = 10;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }

      results[index] = await fn(items[index]);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );

  return results;
}

class PlexTvAPI extends ExternalAPI {
  private authToken: string;

  constructor(authToken: string) {
    super(
      'https://plex.tv',
      {},
      {
        headers: {
          'X-Plex-Token': authToken,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        nodeCache: cacheManager.getCache('plextv').data,
      }
    );

    this.authToken = authToken;
  }

  public async getDevices(): Promise<PlexDevice[]> {
    try {
      const devicesResp = await this.axios.get(
        '/api/resources?includeHttps=1',
        {
          transformResponse: [],
          responseType: 'text',
        }
      );
      const parsedXml = await xml2js.parseStringPromise(
        devicesResp.data as DeviceResponse
      );
      return parsedXml?.MediaContainer?.Device?.map((pxml: DeviceResponse) => ({
        name: pxml.$.name,
        product: pxml.$.product,
        productVersion: pxml.$.productVersion,
        platform: pxml.$?.platform,
        platformVersion: pxml.$?.platformVersion,
        device: pxml.$?.device,
        clientIdentifier: pxml.$.clientIdentifier,
        createdAt: new Date(parseInt(pxml.$?.createdAt, 10) * 1000),
        lastSeenAt: new Date(parseInt(pxml.$?.lastSeenAt, 10) * 1000),
        provides: pxml.$.provides.split(','),
        owned: pxml.$.owned == '1' ? true : false,
        accessToken: pxml.$?.accessToken,
        publicAddress: pxml.$?.publicAddress,
        publicAddressMatches:
          pxml.$?.publicAddressMatches == '1' ? true : false,
        httpsRequired: pxml.$?.httpsRequired == '1' ? true : false,
        synced: pxml.$?.synced == '1' ? true : false,
        relay: pxml.$?.relay == '1' ? true : false,
        dnsRebindingProtection:
          pxml.$?.dnsRebindingProtection == '1' ? true : false,
        natLoopbackSupported:
          pxml.$?.natLoopbackSupported == '1' ? true : false,
        presence: pxml.$?.presence == '1' ? true : false,
        ownerID: pxml.$?.ownerID,
        home: pxml.$?.home == '1' ? true : false,
        sourceTitle: pxml.$?.sourceTitle,
        connection: pxml?.Connection?.map((conn: ConnectionResponse) => ({
          protocol: conn.$.protocol,
          address: conn.$.address,
          port: parseInt(conn.$.port, 10),
          uri: conn.$.uri,
          local: conn.$.local == '1' ? true : false,
        })),
      }));
    } catch (e) {
      logger.error('Something went wrong getting the devices from plex.tv', {
        label: 'Plex.tv API',
        errorMessage: e.message,
      });
      throw new Error('Invalid auth token', { cause: e });
    }
  }

  public async getUser(): Promise<PlexUser> {
    try {
      const account = await this.axios.get<PlexAccountResponse>(
        '/users/account.json'
      );

      return account.data.user;
    } catch (e) {
      logger.error(
        `Something went wrong while getting the account from plex.tv: ${e.message}`,
        { label: 'Plex.tv API' }
      );
      throw new Error('Invalid auth token', { cause: e });
    }
  }

  public async checkUserAccess(userId: number): Promise<boolean> {
    const settings = getSettings();

    try {
      if (!settings.plex.machineId) {
        throw new Error('Plex is not configured!');
      }

      const usersResponse = await this.getUsers();

      const users = usersResponse.MediaContainer.User;

      const user = users.find((u) => parseInt(u.$.id) === userId);

      if (!user) {
        throw new Error(
          "This user does not exist on the main Plex account's shared list"
        );
      }

      return !!user.Server?.find(
        (server) => server.$.machineIdentifier === settings.plex.machineId
      );
    } catch (e) {
      logger.error(`Error checking user access: ${e.message}`);
      return false;
    }
  }

  public async getUsers(): Promise<UsersResponse> {
    const response = await this.axios.get('/api/users', {
      transformResponse: [],
      responseType: 'text',
    });

    const parsedXml = (await xml2js.parseStringPromise(
      response.data
    )) as UsersResponse;
    return parsedXml;
  }

  private async fetchWatchlistItemMetadata(watchlistItem: {
    ratingKey: string;
  }): Promise<PlexWatchlistItem | null> {
    let detailedResponse: MetadataResponse;
    try {
      detailedResponse = await this.getRolling<MetadataResponse>(
        `/library/metadata/${watchlistItem.ratingKey}`,
        {
          baseURL: 'https://discover.provider.plex.tv',
          headers: {
            Accept: 'application/json',
          },
        }
      );
    } catch (e) {
      if (e.response?.status === 404) {
        logger.warn(
          `Item with ratingKey ${watchlistItem.ratingKey} not found, it may have been removed from the server.`,
          { label: 'Plex.TV Metadata API' }
        );
        return null;
      }

      if (e.code === 'ETIMEDOUT' || e.code === 'ENETUNREACH') {
        logger.warn(
          `Failed to fetch metadata for ratingKey ${watchlistItem.ratingKey}`,
          {
            label: 'Plex.TV Metadata API',
            errorMessage: e.message,
          }
        );
        return null;
      }

      throw e;
    }

    const metadata =
      detailedResponse.MediaContainer?.Metadata?.[0] ??
      detailedResponse.MediaContainer?.Video?.[0];

    if (!metadata) {
      logger.warn(
        `Item with ratingKey ${watchlistItem.ratingKey} returned no metadata, skipping.`,
        { label: 'Plex.TV Metadata API' }
      );
      return null;
    }

    const tmdbString = metadata.Guid?.find((guid) =>
      guid.id.startsWith('tmdb')
    );
    const tvdbString = metadata.Guid?.find((guid) =>
      guid.id.startsWith('tvdb')
    );

    return {
      ratingKey: metadata.ratingKey,
      // This should always be set? But I guess it also cannot be?
      // We will filter out the 0's afterwards
      tmdbId: tmdbString ? Number(tmdbString.id.split('//')[1]) : 0,
      tvdbId: tvdbString ? Number(tvdbString.id.split('//')[1]) : undefined,
      title: metadata.title,
      type: metadata.type,
    };
  }

  public async getWatchlist({
    offset = 0,
    size = 20,
    throwOnError = false,
  }: {
    offset?: number;
    size?: number;
    /**
     * Returning an empty list on failure is right for the discovery sliders,
     * which can simply show nothing, but it is wrong for anything that has to
     * tell "empty" apart from "broken".
     */
    throwOnError?: boolean;
  } = {}): Promise<{
    offset: number;
    size: number;
    totalSize: number;
    items: PlexWatchlistItem[];
  }> {
    const watchlistCache = cacheManager.getCache('plexwatchlist');
    let cachedWatchlist = watchlistCache.data.get<PlexWatchlistCache>(
      this.authToken
    );

    try {
      // Drop poisoned entries so we don't send If-None-Match for a body
      // without MediaContainer (which would 304 and keep failing).
      if (cachedWatchlist && !isWatchlistResponse(cachedWatchlist.response)) {
        watchlistCache.data.del(this.authToken);
        cachedWatchlist = undefined;
      }

      const response = await this.axios.get<WatchlistResponse>(
        '/library/sections/watchlist/all',
        {
          params: {
            'X-Plex-Container-Start': offset,
            'X-Plex-Container-Size': size,
          },
          headers: cachedWatchlist?.etag
            ? { 'If-None-Match': cachedWatchlist.etag }
            : undefined,
          baseURL: 'https://discover.provider.plex.tv',
          validateStatus: (status) => status < 400, // Allow HTTP 304 to return without error
        }
      );

      // If we don't recieve HTTP 304, the watchlist has been updated and we need to update the cache.
      if (
        response.status >= 200 &&
        response.status <= 299 &&
        isWatchlistResponse(response.data)
      ) {
        cachedWatchlist = {
          etag: response.headers.etag,
          response: response.data,
        };

        watchlistCache.data.set<PlexWatchlistCache>(
          this.authToken,
          cachedWatchlist
        );
      }

      const metadata = cachedWatchlist?.response.MediaContainer.Metadata;
      const video = cachedWatchlist?.response.MediaContainer.Video;
      const watchlistItems = Array.isArray(metadata)
        ? metadata
        : Array.isArray(video)
          ? video
          : [];

      const watchlistDetails = await mapWithConcurrency(
        watchlistItems,
        WATCHLIST_METADATA_CONCURRENCY,
        (watchlistItem) => this.fetchWatchlistItemMetadata(watchlistItem)
      );

      const filteredList = watchlistDetails.filter(
        (detail) => detail?.tmdbId
      ) as PlexWatchlistItem[];

      return {
        offset,
        size,
        totalSize: cachedWatchlist?.response.MediaContainer.totalSize ?? 0,
        items: filteredList,
      };
    } catch (e) {
      logger.error('Failed to retrieve watchlist items', {
        label: 'Plex.TV Metadata API',
        errorMessage: e.message,
        failedUrl: e.config?.url,
        status: e.response?.status,
        responseBody:
          typeof e.response?.data === 'string'
            ? e.response.data.slice(0, 300)
            : JSON.stringify(e.response?.data)?.slice(0, 300),
      });

      if (throwOnError) {
        throw e;
      }

      return {
        offset,
        size,
        totalSize: 0,
        items: [],
      };
    }
  }

  /**
   * Reads the entire watchlist.
   *
   * A single large page is not safe: Plex rejects some container sizes with a
   * 400, and the size it accepts has been observed to vary. Paging in a
   * modest page is both safe and complete. getWatchlist caches on the token
   * and Plex returns a fresh body whenever the requested page differs, so
   * walking the offsets does not replay the first page.
   */
  /**
   * Reads the entire watchlist.
   *
   * A single large page is not safe: Plex rejects some container sizes with a
   * 400, and the size it accepts has been observed to vary. Paging in a
   * modest page is both safe and complete.
   *
   * The assembled list is cached per user, because every page load asks the
   * same question and re-reading hundreds of items each time is wasteful. The
   * cache is keyed separately from the raw page cache, which getWatchlist
   * overwrites on every page and therefore cannot serve this.
   */
  public async getFullWatchlist(): Promise<{
    totalSize: number;
    items: PlexWatchlistItem[];
  }> {
    const cache = cacheManager.getCache('plexwatchlist').data;
    const cacheKey = `${this.authToken}:full`;

    const cached = cache.get<{
      totalSize: number;
      items: PlexWatchlistItem[];
    }>(cacheKey);

    if (cached) {
      return cached;
    }

    const items: PlexWatchlistItem[] = [];
    let offset = 0;
    let totalSize = 0;

    do {
      const page = await this.getWatchlist({
        offset,
        size: WATCHLIST_PAGE_SIZE,
        throwOnError: true,
      });

      totalSize = page.totalSize;
      items.push(...page.items);
      offset += WATCHLIST_PAGE_SIZE;
    } while (offset < totalSize && offset <= WATCHLIST_MAX_ITEMS);

    // Never let a list longer than the limit look complete.
    if (totalSize > WATCHLIST_MAX_ITEMS) {
      logger.warn(
        'Plex watchlist is longer than the read limit, results are partial',
        {
          label: 'Plex.TV Metadata API',
          totalSize,
          limit: WATCHLIST_MAX_ITEMS,
          returned: items.length,
        }
      );
    }

    cache.set(cacheKey, { totalSize, items }, FULL_WATCHLIST_TTL);

    return { totalSize, items };
  }

  /**
   * Drops the assembled watchlist so the next read goes back to Plex.
   *
   * Called after a write, so an item added or removed through Seerr is
   * reflected immediately rather than after the cache expires.
   */
  public invalidateFullWatchlist(): void {
    cacheManager.getCache('plexwatchlist').data.del(`${this.authToken}:full`);
  }

  /**
   * Resolve a TMDB id to the Plex ratingKey the watchlist is keyed on.
   *
   * Plex exposes no endpoint that looks metadata up by an external guid, so
   * this searches by title and then confirms each candidate against the TMDB
   * guid its metadata reports. Searching alone is not enough: a TMDB id used
   * as a query returns unrelated titles, and several films share a title.
   */
  public async resolveRatingKey(
    tmdbId: number,
    type: 'movie' | 'show',
    title: string
  ): Promise<string> {
    const searchResponse = await this.getRolling<SearchResponse>(
      '/library/search',
      {
        params: {
          query: title,
          searchProviders: 'discover',
          searchTypes: type === 'movie' ? 'movies' : 'tv',
          limit: 30,
        },
        headers: {
          Accept: 'application/json',
        },
        baseURL: 'https://discover.provider.plex.tv',
      }
    );

    const candidates = (searchResponse.MediaContainer?.SearchResults ?? [])
      .flatMap((group) => group.SearchResult ?? [])
      .map((result) => result?.Metadata?.ratingKey)
      .filter((ratingKey): ratingKey is string => !!ratingKey);

    for (const ratingKey of candidates.slice(0, RESOLVE_CANDIDATE_LIMIT)) {
      const metadataResponse = await this.getRolling<MetadataResponse>(
        `/library/metadata/${ratingKey}`,
        {
          baseURL: 'https://discover.provider.plex.tv',
          headers: {
            Accept: 'application/json',
          },
        }
      );

      const metadata =
        metadataResponse.MediaContainer?.Metadata?.[0] ??
        metadataResponse.MediaContainer?.Video?.[0];

      if (metadata?.type !== type) {
        continue;
      }

      const tmdbGuid = metadata.Guid?.find((guid) =>
        guid.id.startsWith('tmdb')
      );

      if (tmdbGuid && Number(tmdbGuid.id.split('//')[1]) === tmdbId) {
        return metadata.ratingKey;
      }
    }

    throw new Error(
      `Plex has no ${type} matching tmdb://${tmdbId} for "${title}"`
    );
  }

  /**
   * Add an item to the account's Plex watchlist.
   *
   * These action endpoints are undocumented but are the same ones
   * python-plexapi calls from MyPlexAccount.addToWatchlist, and they are the
   * only way to write to the watchlist programmatically.
   */
  public async addToWatchlist(ratingKey: string): Promise<void> {
    // Passing null here would have axios serialise the literal string "null"
    // as the request body, and Plex answers that with a 500. These actions
    // take everything they need in the query string.
    await this.axios.put('/actions/addToWatchlist', undefined, {
      params: { ratingKey },
      baseURL: 'https://discover.provider.plex.tv',
    });
  }

  public async removeFromWatchlist(ratingKey: string): Promise<void> {
    await this.axios.put('/actions/removeFromWatchlist', undefined, {
      params: { ratingKey },
      baseURL: 'https://discover.provider.plex.tv',
    });
  }

  public async pingToken() {
    try {
      const response = await this.axios.get('/api/v2/ping', {
        headers: {
          'X-Plex-Client-Identifier': randomUUID(),
        },
      });
      if (!response?.data?.pong) {
        throw new Error('No pong response');
      }
    } catch (e) {
      logger.error('Failed to ping token', {
        label: 'Plex Refresh Token',
        errorMessage: e.message,
      });
    }
  }
}

export default PlexTvAPI;
