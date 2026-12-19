// Ties a catalog title's IMDb rating lookup to the panel's detail record,
// which may carry its IMDb or TMDB id or original title.
import type { PlaylistEntry, SeriesItem, VodItem } from '../types';
import { catalogRatingQuery, type RatingDetail, type RatingQuery } from './imdb-rating';
import { loadSeriesInfo, loadVodInfo } from './xtream-catalog';

export function ratingQueryFor(
  kind: 'vod' | 'series',
  item: VodItem | SeriesItem,
  account: PlaylistEntry | null | undefined,
): RatingQuery {
  const q = catalogRatingQuery(kind, item);
  if (!account) return q;
  q.detail = async (): Promise<RatingDetail | null> => {
    const info = 'streamId' in item
      ? await loadVodInfo(account, item.streamId)
      : await loadSeriesInfo(account, item.seriesId);
    if (!info) return null;
    return { imdbId: info.imdbId, tmdbId: info.tmdbId, originalName: info.originalName, year: info.year || undefined };
  };
  return q;
}
