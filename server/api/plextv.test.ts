import PlexTvAPI, {
  WATCHLIST_METADATA_CONCURRENCY,
  WATCHLIST_PAGE_SIZE,
  type PlexWatchlistCache,
} from '@server/api/plextv';
import cacheManager from '@server/lib/cache';
import type {
  AxiosAdapter,
  AxiosInstance,
  AxiosRequestConfig,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

class TestPlexTvAPI extends PlexTvAPI {
  public installAdapter(adapter: AxiosAdapter): void {
    this.axios.defaults.adapter = adapter;
  }
}

function getAxios(api: PlexTvAPI): AxiosInstance {
  return (api as unknown as { axios: AxiosInstance }).axios;
}

function watchlistCache() {
  return cacheManager.getCache('plexwatchlist').data;
}

function axiosResponse<T>(
  config: InternalAxiosRequestConfig,
  data: T,
  headers: Record<string, string> = {}
): AxiosResponse<T> {
  return {
    data,
    status: 200,
    statusText: 'OK',
    headers,
    config,
    request: {},
  };
}

function watchlistResponse(count: number) {
  return {
    MediaContainer: {
      totalSize: count,
      Metadata: Array.from({ length: count }, (_, index) => ({
        ratingKey: `rk-${index + 1}`,
      })),
    },
  };
}

function metadataResponse(ratingKey: string) {
  const id = ratingKey.replace('rk-', '');

  return {
    MediaContainer: {
      Metadata: [
        {
          ratingKey,
          type: 'movie' as const,
          title: `Movie ${id}`,
          Guid: [{ id: `tmdb://${id}` as const }],
        },
      ],
    },
  };
}

function isMetadataRequest(url: string | undefined): boolean {
  return !!url?.includes('/library/metadata/');
}

function isWatchlistRequest(url: string | undefined): boolean {
  return !!url?.includes('/library/sections/watchlist/all');
}

describe('PlexTvAPI.getWatchlist', () => {
  beforeEach(() => {
    cacheManager.getCache('plexwatchlist').flush();
    cacheManager.getCache('plextv').flush();
  });

  afterEach(() => {
    mock.restoreAll();
    cacheManager.getCache('plexwatchlist').flush();
    cacheManager.getCache('plextv').flush();
  });

  it('does not cache or crash on a 2xx body without MediaContainer', async () => {
    const api = new PlexTvAPI('token-empty');
    mock.method(getAxios(api), 'get', async () => ({
      status: 200,
      headers: { etag: '"poison"' },
      data: { errors: [{ code: 1001, message: 'Unavailable' }] },
    }));

    const result = await api.getWatchlist();

    assert.deepEqual(result, {
      offset: 0,
      size: 20,
      totalSize: 0,
      items: [],
    });
    assert.equal(watchlistCache().get('token-empty'), undefined);
  });

  it('keeps a valid cached watchlist when Discover returns a 2xx without MediaContainer', async () => {
    const api = new PlexTvAPI('token-stale');
    watchlistCache().set<PlexWatchlistCache>('token-stale', {
      etag: '"good"',
      response: {
        MediaContainer: { totalSize: 4, Metadata: [] },
      },
    });
    mock.method(getAxios(api), 'get', async () => ({
      status: 200,
      headers: { etag: '"poison"' },
      data: '<html>error</html>',
    }));

    const result = await api.getWatchlist();

    assert.equal(result.totalSize, 4);
    assert.equal(
      watchlistCache().get<PlexWatchlistCache>('token-stale')?.etag,
      '"good"'
    );
  });

  it('drops a poisoned cache entry and does not send If-None-Match', async () => {
    const api = new PlexTvAPI('token-poisoned');
    watchlistCache().set('token-poisoned', {
      etag: '"bad"',
      response: { errors: ['nope'] },
    });

    let requestConfig: AxiosRequestConfig | undefined;
    mock.method(
      getAxios(api),
      'get',
      async (_url: string, config?: AxiosRequestConfig) => {
        requestConfig = config;
        return {
          status: 200,
          headers: { etag: '"fresh"' },
          data: { MediaContainer: { totalSize: 0 } },
        };
      }
    );

    const result = await api.getWatchlist();

    assert.equal(result.totalSize, 0);
    assert.equal(requestConfig?.headers?.['If-None-Match'], undefined);
    assert.equal(
      watchlistCache().get<PlexWatchlistCache>('token-poisoned')?.etag,
      '"fresh"'
    );
  });

  it('does not cache a 2xx body whose MediaContainer is an array', async () => {
    const api = new PlexTvAPI('token-array');
    mock.method(getAxios(api), 'get', async () => ({
      status: 200,
      headers: { etag: '"array"' },
      data: { MediaContainer: [] },
    }));

    const result = await api.getWatchlist();

    assert.deepEqual(result, {
      offset: 0,
      size: 20,
      totalSize: 0,
      items: [],
    });
    assert.equal(watchlistCache().get('token-array'), undefined);
  });

  it('does not cache a 2xx body whose totalSize is not a number', async () => {
    const api = new PlexTvAPI('token-bad-size');
    mock.method(getAxios(api), 'get', async () => ({
      status: 200,
      headers: { etag: '"bad-size"' },
      data: { MediaContainer: { totalSize: 'invalid' } },
    }));

    const result = await api.getWatchlist();

    assert.deepEqual(result, {
      offset: 0,
      size: 20,
      totalSize: 0,
      items: [],
    });
    assert.equal(watchlistCache().get('token-bad-size'), undefined);
  });

  it('returns an empty watchlist when the watchlist fetch fails', async () => {
    const api = new PlexTvAPI('token-fetch-error');
    mock.method(getAxios(api), 'get', async () => {
      throw new Error('network down');
    });

    const result = await api.getWatchlist();

    assert.deepEqual(result, {
      offset: 0,
      size: 20,
      totalSize: 0,
      items: [],
    });
  });

  it('propagates cache manager failures instead of returning an empty watchlist', async () => {
    const api = new PlexTvAPI('token-cache-error');
    const cacheError = new Error('cache unavailable');
    mock.method(cacheManager, 'getCache', () => {
      throw cacheError;
    });

    await assert.rejects(() => api.getWatchlist(), cacheError);
  });

  it('limits concurrent metadata requests', async () => {
    const itemCount = 12;
    let inFlight = 0;
    let maxInFlight = 0;

    const api = new TestPlexTvAPI('test-token');
    api.installAdapter(async (config) => {
      const url = config.url;

      if (isWatchlistRequest(url)) {
        return axiosResponse(config, watchlistResponse(itemCount), {
          etag: 'test-etag',
        });
      }

      if (isMetadataRequest(url)) {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight--;

        const ratingKey = url?.split('/library/metadata/')[1] ?? '';
        return axiosResponse(config, metadataResponse(ratingKey));
      }

      throw new Error(`Unexpected request: ${url}`);
    });

    const result = await api.getWatchlist({ size: itemCount });

    assert.strictEqual(result.items.length, itemCount);
    assert.ok(
      maxInFlight <= WATCHLIST_METADATA_CONCURRENCY,
      `expected at most ${WATCHLIST_METADATA_CONCURRENCY} concurrent metadata requests, saw ${maxInFlight}`
    );
  });

  it('returns partial results when individual metadata requests fail', async () => {
    const itemCount = 8;

    const api = new TestPlexTvAPI('test-token');
    api.installAdapter(async (config) => {
      const url = config.url;

      if (isWatchlistRequest(url)) {
        return axiosResponse(config, watchlistResponse(itemCount), {
          etag: 'test-etag',
        });
      }

      if (isMetadataRequest(url)) {
        const ratingKey = url?.split('/library/metadata/')[1] ?? '';

        if (Number(ratingKey.replace('rk-', '')) % 2 === 0) {
          const error = new Error('connect ETIMEDOUT') as Error & {
            code: string;
          };
          error.code = 'ETIMEDOUT';
          throw error;
        }

        return axiosResponse(config, metadataResponse(ratingKey));
      }

      throw new Error(`Unexpected request: ${url}`);
    });

    const result = await api.getWatchlist({ size: itemCount });

    assert.strictEqual(result.items.length, 4);
    assert.ok(
      result.items.every((item) => Number(item.tmdbId) % 2 === 1),
      'only odd-numbered watchlist items should be returned'
    );
  });

  it('fails the sync when metadata requests return auth errors', async () => {
    const itemCount = 3;

    const api = new TestPlexTvAPI('test-token');
    api.installAdapter(async (config) => {
      const url = config.url;

      if (isWatchlistRequest(url)) {
        return axiosResponse(config, watchlistResponse(itemCount), {
          etag: 'test-etag',
        });
      }

      if (isMetadataRequest(url)) {
        const error = new Error(
          'Request failed with status code 401'
        ) as Error & {
          response: { status: number };
        };
        error.response = { status: 401 };
        throw error;
      }

      throw new Error(`Unexpected request: ${url}`);
    });

    const result = await api.getWatchlist({ size: itemCount });

    assert.deepStrictEqual(result, {
      offset: 0,
      size: itemCount,
      totalSize: 0,
      items: [],
    });
  });

  it('skips items whose metadata request returns 404', async () => {
    const api = new PlexTvAPI('token-404');
    mock.method(getAxios(api), 'get', async (url: string) => {
      if (url === '/library/sections/watchlist/all') {
        return {
          status: 200,
          headers: { etag: '"fresh"' },
          data: {
            MediaContainer: { totalSize: 1, Metadata: [{ ratingKey: 'abc' }] },
          },
        };
      }

      if (url === '/library/metadata/abc') {
        throw Object.assign(new Error('not found'), {
          response: { status: 404 },
        });
      }

      throw new Error(`unexpected url: ${url}`);
    });

    const result = await api.getWatchlist();

    assert.deepEqual(result, {
      offset: 0,
      size: 20,
      totalSize: 1,
      items: [],
    });
  });

  it('skips items whose metadata response contains no metadata', async () => {
    const api = new PlexTvAPI('token-no-meta');
    mock.method(getAxios(api), 'get', async (url: string) => {
      if (url === '/library/sections/watchlist/all') {
        return {
          status: 200,
          headers: { etag: '"fresh"' },
          data: {
            MediaContainer: {
              totalSize: 2,
              Metadata: [{ ratingKey: 'empty' }, { ratingKey: 'good' }],
            },
          },
        };
      }

      if (url === '/library/metadata/empty') {
        return { status: 200, data: { MediaContainer: {} } };
      }

      if (url === '/library/metadata/good') {
        return {
          status: 200,
          data: {
            MediaContainer: {
              Metadata: [
                {
                  ratingKey: 'good',
                  type: 'movie',
                  title: 'Good Movie',
                  Guid: [{ id: 'tmdb://550' }],
                },
              ],
            },
          },
        };
      }

      throw new Error(`unexpected url: ${url}`);
    });

    const result = await api.getWatchlist();

    assert.deepEqual(result, {
      offset: 0,
      size: 20,
      totalSize: 2,
      items: [
        {
          ratingKey: 'good',
          tmdbId: 550,
          tvdbId: undefined,
          title: 'Good Movie',
          type: 'movie',
        },
      ],
    });
  });
});

describe('PlexTvAPI.getFullWatchlist', () => {
  beforeEach(() => {
    cacheManager.getCache('plexwatchlist').flush();
    cacheManager.getCache('plextv').flush();
  });

  afterEach(() => {
    mock.restoreAll();
    cacheManager.getCache('plexwatchlist').flush();
    cacheManager.getCache('plextv').flush();
  });

  it('pages through the whole watchlist rather than one large request', async () => {
    const api = new PlexTvAPI('token-paging');
    const pageSizes = new Set<number>();

    mock.method(
      getAxios(api),
      'get',
      async (url: string, config?: AxiosRequestConfig) => {
        const offset = Number(config?.params?.['X-Plex-Container-Start']);
        const size = Number(config?.params?.['X-Plex-Container-Size']);

        if (url?.includes('/library/sections/watchlist/all')) {
          pageSizes.add(size);

          const all = Array.from({ length: 150 }, (_, index) => ({
            ratingKey: `rk-${index + 1}`,
          }));

          return {
            data: {
              MediaContainer: {
                totalSize: 150,
                Metadata: all.slice(offset, offset + size),
              },
            },
            status: 200,
            headers: {},
          } as AxiosResponse;
        }

        const ratingKey = url?.split('/library/metadata/')[1] ?? '';

        return {
          data: {
            MediaContainer: {
              Metadata: [
                {
                  ratingKey,
                  type: 'movie' as const,
                  title: `Movie ${ratingKey}`,
                  Guid: [{ id: 'tmdb://1' as const }],
                },
              ],
            },
          },
          status: 200,
          headers: {},
        } as AxiosResponse;
      }
    );

    const result = await api.getFullWatchlist();

    assert.equal(result.totalSize, 150);
    assert.equal(result.items.length, 150);
    // Plex rejects some container sizes outright, so no page may exceed it.
    assert.deepEqual([...pageSizes], [WATCHLIST_PAGE_SIZE]);
  });

  it('stops once the whole list has been read', async () => {
    const api = new PlexTvAPI('token-single-page');
    let watchlistCalls = 0;

    mock.method(getAxios(api), 'get', async (url: string) => {
      if (url?.includes('/library/sections/watchlist/all')) {
        watchlistCalls += 1;

        return {
          data: {
            MediaContainer: {
              totalSize: 10,
              Metadata: Array.from({ length: 10 }, (_, index) => ({
                ratingKey: `rk-${index + 1}`,
              })),
            },
          },
          status: 200,
          headers: {},
        } as AxiosResponse;
      }

      const ratingKey = url?.split('/library/metadata/')[1] ?? '';

      return {
        data: {
          MediaContainer: {
            Metadata: [
              {
                ratingKey,
                type: 'movie' as const,
                title: `Movie ${ratingKey}`,
                Guid: [{ id: 'tmdb://1' as const }],
              },
            ],
          },
        },
        status: 200,
        headers: {},
      } as AxiosResponse;
    });

    const result = await api.getFullWatchlist();

    assert.equal(result.items.length, 10);
    assert.equal(watchlistCalls, 1);
  });

  it('serves a second read from the cache instead of Plex', async () => {
    const api = new PlexTvAPI('token-cached');
    let watchlistCalls = 0;

    mock.method(getAxios(api), 'get', async (url: string) => {
      if (url?.includes('/library/sections/watchlist/all')) {
        watchlistCalls += 1;

        return {
          data: {
            MediaContainer: {
              totalSize: 10,
              Metadata: Array.from({ length: 10 }, (_, index) => ({
                ratingKey: `rk-${index + 1}`,
              })),
            },
          },
          status: 200,
          headers: {},
        } as AxiosResponse;
      }

      const ratingKey = url?.split('/library/metadata/')[1] ?? '';

      return {
        data: {
          MediaContainer: {
            Metadata: [
              {
                ratingKey,
                type: 'movie' as const,
                title: `Movie ${ratingKey}`,
                Guid: [{ id: 'tmdb://1' as const }],
              },
            ],
          },
        },
        status: 200,
        headers: {},
      } as AxiosResponse;
    });

    const first = await api.getFullWatchlist();
    const second = await api.getFullWatchlist();

    assert.equal(first.items.length, 10);
    assert.equal(second.items.length, 10);
    // Every page load asks the same question; only the first should pay for it.
    assert.equal(watchlistCalls, 1);
  });

  it('re-reads after a write invalidates the cache', async () => {
    const api = new PlexTvAPI('token-invalidated');
    let watchlistCalls = 0;

    mock.method(getAxios(api), 'get', async (url: string) => {
      if (url?.includes('/library/sections/watchlist/all')) {
        watchlistCalls += 1;

        return {
          data: {
            MediaContainer: {
              totalSize: 10,
              Metadata: Array.from({ length: 10 }, (_, index) => ({
                ratingKey: `rk-${index + 1}`,
              })),
            },
          },
          status: 200,
          headers: {},
        } as AxiosResponse;
      }

      const ratingKey = url?.split('/library/metadata/')[1] ?? '';

      return {
        data: {
          MediaContainer: {
            Metadata: [
              {
                ratingKey,
                type: 'movie' as const,
                title: `Movie ${ratingKey}`,
                Guid: [{ id: 'tmdb://1' as const }],
              },
            ],
          },
        },
        status: 200,
        headers: {},
      } as AxiosResponse;
    });

    await api.getFullWatchlist();
    assert.equal(watchlistCalls, 1);

    api.invalidateFullWatchlist();

    await api.getFullWatchlist();
    assert.equal(watchlistCalls, 2);
  });
});

describe('PlexTvAPI watchlist writes', () => {
  beforeEach(() => {
    cacheManager.getCache('plexwatchlist').flush();
    cacheManager.getCache('plextv').flush();
  });

  afterEach(() => {
    mock.restoreAll();
    cacheManager.getCache('plexwatchlist').flush();
    cacheManager.getCache('plextv').flush();
  });

  it('resolves a TMDB id by searching the title and confirming the guid', async () => {
    const api = new PlexTvAPI('token-resolve');
    const seen: { url?: string; params?: unknown }[] = [];

    mock.method(
      getAxios(api),
      'get',
      async (url: string, config?: AxiosRequestConfig) => {
        seen.push({ url, params: config?.params });

        if (url?.includes('/library/search')) {
          return {
            data: {
              MediaContainer: {
                SearchResults: [
                  {
                    SearchResult: [
                      { Metadata: { ratingKey: 'rk-lookalike' } },
                      { Metadata: { ratingKey: 'rk-right' } },
                    ],
                  },
                ],
              },
            },
            status: 200,
            statusText: 'OK',
            headers: {},
            config: {} as InternalAxiosRequestConfig,
            request: {},
          } as AxiosResponse;
        }

        // A same-titled film that is not the one we want. Matching on title
        // alone would have returned this one.
        const ratingKey = url?.split('/library/metadata/')[1];

        return {
          data: {
            MediaContainer: {
              Metadata: [
                {
                  ratingKey,
                  type: 'movie',
                  title: 'Fight Club',
                  Guid: [
                    {
                      id:
                        ratingKey === 'rk-right'
                          ? ('tmdb://550' as const)
                          : ('tmdb://111' as const),
                    },
                  ],
                },
              ],
            },
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {} as InternalAxiosRequestConfig,
          request: {},
        } as AxiosResponse;
      }
    );

    const ratingKey = await api.resolveRatingKey(550, 'movie', 'Fight Club');

    assert.equal(ratingKey, 'rk-right');
    assert.equal(seen[0]?.url, '/library/search');
    assert.deepEqual(seen[0]?.params, {
      query: 'Fight Club',
      searchProviders: 'discover',
      limit: 30,
      searchTypes: 'movies',
    });
  });

  it('searches with the tv type for shows', async () => {
    const api = new PlexTvAPI('token-show');
    const seen: { params?: unknown }[] = [];

    mock.method(
      getAxios(api),
      'get',
      async (_url: string, config?: AxiosRequestConfig) => {
        seen.push({ params: config?.params });

        return {
          data: {
            MediaContainer: { SearchResults: [] },
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {} as InternalAxiosRequestConfig,
          request: {},
        } as AxiosResponse;
      }
    );

    await assert.rejects(() =>
      api.resolveRatingKey(550, 'show', 'Arrested Development')
    );
    assert.deepEqual(seen[0]?.params, {
      query: 'Arrested Development',
      searchProviders: 'discover',
      limit: 30,
      searchTypes: 'tv',
    });
  });

  it('throws when no candidate matches the TMDB id', async () => {
    const api = new PlexTvAPI('token-nomatch');

    mock.method(getAxios(api), 'get', async (url: string) => {
      if (url?.includes('/library/search')) {
        return {
          data: {
            MediaContainer: {
              SearchResults: [
                { SearchResult: [{ Metadata: { ratingKey: 'rk-other' } }] },
              ],
            },
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {} as InternalAxiosRequestConfig,
          request: {},
        } as AxiosResponse;
      }

      return {
        data: {
          MediaContainer: {
            Metadata: [
              {
                ratingKey: 'rk-other',
                type: 'movie',
                title: 'Something Else',
                Guid: [{ id: 'tmdb://111' as const }],
              },
            ],
          },
        },
        status: 200,
        statusText: 'OK',
        headers: {},
        config: {} as InternalAxiosRequestConfig,
        request: {},
      } as AxiosResponse;
    });

    await assert.rejects(
      () => api.resolveRatingKey(550, 'movie', 'Fight Club'),
      /no movie matching tmdb:\/\/550/
    );
  });

  it('throws when Plex returns no search results', async () => {
    const api = new PlexTvAPI('token-empty-search');

    mock.method(
      getAxios(api),
      'get',
      async () =>
        ({
          data: {
            MediaContainer: { SearchResults: [] },
          },
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {} as InternalAxiosRequestConfig,
          request: {},
        }) as AxiosResponse
    );

    await assert.rejects(() =>
      api.resolveRatingKey(999999, 'movie', 'Nothing Here')
    );
  });

  it('PUTs the add action with the ratingKey', async () => {
    const api = new PlexTvAPI('token-add');
    const seen: {
      url?: string;
      body?: unknown;
      params?: unknown;
      baseURL?: string;
    }[] = [];

    mock.method(
      getAxios(api),
      'put',
      async (url: string, body: unknown, config?: AxiosRequestConfig) => {
        seen.push({
          url,
          body,
          params: config?.params,
          baseURL: config?.baseURL,
        });

        return {
          data: {},
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {} as InternalAxiosRequestConfig,
          request: {},
        } as AxiosResponse;
      }
    );

    await api.addToWatchlist('rk-add');

    assert.equal(seen[0]?.url, '/actions/addToWatchlist');
    // A null body would be serialised as the literal string "null", and Plex
    // answers that with a 500. These actions take no body at all.
    assert.equal(seen[0]?.body, undefined);
    assert.deepEqual(seen[0]?.params, { ratingKey: 'rk-add' });
    assert.equal(seen[0]?.baseURL, 'https://discover.provider.plex.tv');
  });

  it('PUTs the remove action with the ratingKey', async () => {
    const api = new PlexTvAPI('token-remove');
    const seen: { url?: string; body?: unknown; params?: unknown }[] = [];

    mock.method(
      getAxios(api),
      'put',
      async (url: string, body: unknown, config?: AxiosRequestConfig) => {
        seen.push({ url, body, params: config?.params });

        return {
          data: {},
          status: 200,
          statusText: 'OK',
          headers: {},
          config: {} as InternalAxiosRequestConfig,
          request: {},
        } as AxiosResponse;
      }
    );

    await api.removeFromWatchlist('rk-remove');

    assert.equal(seen[0]?.url, '/actions/removeFromWatchlist');
    assert.equal(seen[0]?.body, undefined);
    assert.deepEqual(seen[0]?.params, { ratingKey: 'rk-remove' });
  });
});
