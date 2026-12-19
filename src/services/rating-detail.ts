// Ties a catalog title's IMDb rating lookup to the panel's detail record,
// which may carry its IMDb or TMDB id or original title.
import type { PlaylistEntry, SeriesItem, VodItem } from '../types';
import { catalogRatingQuery, type RatingDetail, type RatingQuery } from './imdb-rating';
import { loadVodInfo } from './xtream-catalog';

/**
 * A tile's rating query. A movie the title alone cannot match falls back to
 * its detail record; a series does not, as its detail carries every episode:
 * opening the series matches it from the detail already loaded.
 */
export function ratingQueryFor(
  kind: 'vod' | 'series',
  item: VodItem | SeriesItem,
  account: PlaylistEntry | null | undefined,
): RatingQuery {
  const q = catalogRatingQuery(kind, item);
  if (!account || !('streamId' in item)) return q;
  q.detail = async (): Promise<RatingDetail | null> => {
    const info = await loadVodInfo(account, item.streamId);
    if (!info) return null;
    return { imdbId: info.imdbId, tmdbId: info.tmdbId, originalName: info.originalName, year: info.year || undefined };
  };
  return q;
}

/** The query a detail screen uses, from the detail record it has loaded. */
export function detailRatingQuery(
  kind: 'vod' | 'series',
  item: VodItem | SeriesItem,
  info: { imdbId: string; tmdbId: string; year: number; originalName?: string } | null,
): RatingQuery {
  const q = catalogRatingQuery(kind, item);
  if (!info) return q;
  if (info.year) q.year = info.year;
  if (info.imdbId) q.imdbId = info.imdbId;
  if (info.tmdbId) q.tmdbId = info.tmdbId;
  if (info.originalName) {
    const detail: RatingDetail = { originalName: info.originalName };
    if (info.year) detail.year = info.year;
    q.detail = () => Promise.resolve(detail);
  }
  return q;
}
