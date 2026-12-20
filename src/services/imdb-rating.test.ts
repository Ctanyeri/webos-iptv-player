import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cachedImdbRating, catalogRatingQuery, cleanTitle, imdbQueueState, prefetchImdbRatings, datasetRating, detailImdbRating, imdbRatingFor, LookupUnavailable, pickCandidate, pickSuggestion, resetImdbRatingsForTest, resolveRating, setImdbDatasetUrl, setOmdbKey,
  type Candidate, type Suggestion, type TextFetcher,
} from './imdb-rating';

describe('cleanTitle', () => {
  it.each([
    ['TR | Alpha Bravo (2021)', 'Alpha Bravo', 2021],
    ['[TR] Alpha Bravo 4K', 'Alpha Bravo', undefined],
    ['4K - Alpha Bravo - 2019', 'Alpha Bravo', 2019],
    ['Alpha Bravo (Altyazılı) FHD', 'Alpha Bravo', undefined],
    ['TR: Alpha Bravo TR Dublaj', 'Alpha Bravo', undefined],
    ['|TR| Çalgı Çengi İkimiz [2017]', 'Çalgı Çengi İkimiz', 2017],
    ['Alpha 2049', 'Alpha 2049', undefined],
    ['Alpha 2049 (2017)', 'Alpha 2049', 2017],
    ['Alpha: Bravo Charlie', 'Alpha: Bravo Charlie', undefined],
    ['1917', '1917', undefined],
  ])('%s', (raw, title, year) => {
    expect(cleanTitle(raw)).toEqual(year === undefined ? { title } : { title, year });
  });

  it.each([
    ['Alpha Bravo S01', 'Alpha Bravo'],
    ['Alpha S02E05', 'Alpha'],
    ['Alpha 1. Sezon', 'Alpha'],
    ['Alpha Sezon 2', 'Alpha'],
    ['Alpha Season 3 (2021)', 'Alpha'],
    ['Alpha - Tüm Bölümler', 'Alpha'],
  ])('drops the season marker in %s', (raw, title) => {
    expect(cleanTitle(raw).title).toBe(title);
  });

  it('drops a streaming platform name', () => {
    expect(cleanTitle('Alpha Bravo EXXEN').title).toBe('Alpha Bravo');
    expect(cleanTitle('NETFLIX | Alpha').title).toBe('Alpha');
  });

  it('keeps a bracketed subtitle that is not a tag', () => {
    expect(cleanTitle('Alpha (Bravo Charlie)').title).toBe('Alpha (Bravo Charlie)');
  });
});

describe('pickCandidate', () => {
  const c = (qid: string, label: string, year?: number, matched = ''): Candidate =>
    (year === undefined ? { qid, imdbId: `tt${qid.slice(1).padStart(7, '0')}`, label, matched }
      : { qid, imdbId: `tt${qid.slice(1).padStart(7, '0')}`, label, matched, year });

  it('prefers an exact label in the right year', () => {
    const picked = pickCandidate([c('Q1', 'Alpha', 1990), c('Q2', 'Alpha', 2021)], 'Alpha', 2021);
    expect(picked?.qid).toBe('Q2');
  });

  it('accepts a one-year release drift', () => {
    expect(pickCandidate([c('Q1', 'Alpha', 2020)], 'Alpha', 2021)?.qid).toBe('Q1');
  });

  it('matches through the searched alias', () => {
    expect(pickCandidate([c('Q1', 'Bravo', 2021, 'Alpha')], 'alpha', 2021)?.qid).toBe('Q1');
  });

  it('rejects an exact label from another year', () => {
    expect(pickCandidate([c('Q1', 'Alpha', 1990)], 'Alpha', 2021)).toBeNull();
  });

  it('rejects two loose matches of the same year', () => {
    expect(pickCandidate([c('Q1', 'Alpha One', 2021), c('Q2', 'Alpha Two', 2021)], 'Alpha', 2021)).toBeNull();
  });

  it('without a year trusts only one exact label', () => {
    expect(pickCandidate([c('Q1', 'Alpha'), c('Q2', 'Alpha Two')], 'Alpha')?.qid).toBe('Q1');
    expect(pickCandidate([c('Q1', 'Alpha', 1990), c('Q2', 'Alpha', 2021)], 'Alpha')).toBeNull();
  });
});

function fakeFetcher(routes: Array<[RegExp, unknown]>, seen: string[] = []): TextFetcher {
  return (url) => {
    seen.push(url);
    const hit = routes.find(([re]) => re.test(decodeURIComponent(url)));
    return hit ? Promise.resolve(JSON.stringify(hit[1])) : Promise.reject(Object.assign(new Error('404'), { status: 404 }));
  };
}

describe('resolveRating', () => {
  const meta = { meta: { imdbRating: '7.84' } };

  it('uses the panel IMDb id directly', async () => {
    const seen: string[] = [];
    const f = fakeFetcher([[/meta\/movie\/tt0000001\.json/, meta]], seen);
    expect(await resolveRating(f, { kind: 'movie', name: 'x', imdbId: '0000001' }))
      .toEqual({ imdbId: 'tt0000001', rating: '7.8' });
    expect(seen).toHaveLength(1);
  });

  it('maps a TMDB id through Wikidata', async () => {
    const f = fakeFetcher([
      [/P4983 "42"/, { results: { bindings: [{ imdb: { value: 'tt0000002' } }] } }],
      [/meta\/series\/tt0000002\.json/, meta],
    ]);
    expect(await resolveRating(f, { kind: 'series', name: 'x', tmdbId: '42' }))
      .toEqual({ imdbId: 'tt0000002', rating: '7.8' });
  });

  it('searches the Turkish title with its year', async () => {
    const f = fakeFetcher([
      [/wbsearchentities.*search=Çalgı Çengi/, { search: [{ id: 'Q9', label: 'Çalgı Çengi' }] }],
      [/VALUES \?item \{ wd:Q9 \}/, { results: { bindings: [
        { item: { value: 'http://www.wikidata.org/entity/Q9' }, imdb: { value: 'tt0000009' }, y: { value: '2011' } },
      ] } }],
      [/meta\/movie\/tt0000009\.json/, meta],
    ]);
    expect(await resolveRating(f, { kind: 'movie', name: 'TR | Çalgı Çengi (2011)' }))
      .toEqual({ imdbId: 'tt0000009', rating: '7.8' });
  });

  it('shows nothing when no source matches', async () => {
    const f = fakeFetcher([[/wbsearchentities/, { search: [] }]]);
    expect(await resolveRating(f, { kind: 'movie', name: 'Alpha (2021)' })).toBeNull();
  });

  it('finds an English title through Cinemeta search', async () => {
    const f = fakeFetcher([
      [/catalog\/movie\/top\/search=Alpha Bravo\.json/, { metas: [
        { id: 'tt0000004', name: 'Alpha Bravo', releaseInfo: '1990' },
        { id: 'tt0000005', name: 'Alpha  Bravo', releaseInfo: '2025' },
      ] }],
      [/meta\/movie\/tt0000005\.json/, meta],
    ]);
    expect(await resolveRating(f, { kind: 'movie', name: 'AlphaBravo 2025'.replace('AlphaBravo', 'Alpha Bravo') }))
      .toEqual({ imdbId: 'tt0000005', rating: '7.8' });
  });

  it('matches a title typed without Turkish letters', () => {
    expect(pickSuggestion([{ imdbId: 'tt1', label: 'Çalgı Şarkısı', type: 'movie', year: 2001 },
      { imdbId: 'tt2', label: 'Bravo', type: 'tvSeries', year: 2001 }], 'movie', 'Calgi Sarkisi')?.imdbId).toBe('tt1');
  });

  it('matches across spacing differences', () => {
    expect(pickCandidate([{ qid: 'a', imdbId: 'tt0000001', label: '10 Alpha', year: 2025 }], '10Alpha', 2025)?.qid)
      .toBe('a');
  });

  it('reports a rate limit as unavailable instead of a miss', async () => {
    const f: TextFetcher = () => Promise.reject(Object.assign(new Error('HTTP 429'), { status: 429 }));
    await expect(resolveRating(f, { kind: 'movie', name: 'Alpha (2021)' })).rejects.toBeInstanceOf(LookupUnavailable);
  });

  it('ignores a rating outside 0-10', async () => {
    const f = fakeFetcher([[/meta\/movie\/tt0000001\.json/, { meta: { imdbRating: '0' } }]]);
    expect(await resolveRating(f, { kind: 'movie', name: '', imdbId: 'tt0000001' })).toBeNull();
  });
});

describe('pickSuggestion', () => {
  const sg = (id: string, label: string, type: string, year?: number): Suggestion =>
    (year === undefined ? { imdbId: id, label, type } : { imdbId: id, label, type, year });

  it('trusts the top film of the year for a local title', () => {
    const list = [sg('tt1', 'Alpha Bravo', 'movie', 2026), sg('tt2', 'Charlie', 'movie', 2016)];
    expect(pickSuggestion(list, 'movie', 'Yerel Ad', 2026)?.imdbId).toBe('tt1');
  });

  it('prefers the exact year over a sequel a year apart', () => {
    const list = [sg('tt1', 'Alpha: Part Two', 'movie', 2026), sg('tt2', 'Alpha', 'movie', 2025)];
    expect(pickSuggestion(list, 'movie', 'Yerel', 2025)?.imdbId).toBe('tt2');
  });

  it('skips results of the other kind', () => {
    const list = [sg('tt1', 'Alpha', 'tvSeries', 2026), sg('tt2', 'Alpha 2', 'movie', 2026)];
    expect(pickSuggestion(list, 'movie', 'Yerel', 2026)?.imdbId).toBe('tt2');
  });

  it('keeps an exact label of the year whatever its kind', () => {
    const list = [sg('tt1', 'Alpha 8', 'tvSeries', 2026), sg('tt2', 'Alpha', 'movie', 2008)];
    expect(pickSuggestion(list, 'movie', 'Alpha 8', 2026)?.imdbId).toBe('tt1');
  });

  it('prefers the more popular title of the year over an exact label', () => {
    const list = [sg('tt1', 'Alpha: Bravo', 'movie', 2017), sg('tt2', 'Alpha', 'movie', 2017)];
    expect(pickSuggestion(list, 'movie', 'Alpha', 2017)?.imdbId).toBe('tt1');
  });

  it('rejects a top result from another year', () => {
    expect(pickSuggestion([sg('tt1', 'Alpha', 'movie', 2008)], 'movie', 'Alpha 8', 2026)).toBeNull();
  });

  it('without a year trusts IMDb\'s best match when it is of the right kind', () => {
    expect(pickSuggestion([sg('tt1', 'Alpha', 'tvSeries', 2011)], 'series', 'Yerel')?.imdbId).toBe('tt1');
    expect(pickSuggestion([sg('tt1', 'Alpha', 'movie', 1983), sg('tt2', 'Alpha', 'tvSeries', 2011)], 'series', 'Yerel'))
      .toBeNull();
    expect(pickSuggestion([sg('tt1', 'Bravo', 'movie', 1983), sg('tt2', 'Alpha', 'tvSeries', 2011)], 'series', 'Alpha')?.imdbId)
      .toBe('tt2');
  });

  it('accepts any year of a series\' run', () => {
    const run = { ...sg('tt1', 'Alpha', 'tvSeries', 2022), endYear: 2025 };
    expect(pickSuggestion([run], 'series', 'Yerel', 2024)?.imdbId).toBe('tt1');
    expect(pickSuggestion([run], 'series', 'Yerel', 2027)).toBeNull();
    expect(pickSuggestion([sg('tt2', 'Bravo', 'tvSeries', 2016)], 'series', 'Yerel', 2025)?.imdbId).toBe('tt2');
  });

  it('keeps a film to its release year', () => {
    expect(pickSuggestion([sg('tt1', 'Alpha', 'movie', 2016)], 'movie', 'Yerel', 2025)).toBeNull();
  });
});

describe('resolveRating via IMDb search', () => {
  it('finds a Turkish title through IMDb suggestions', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/yerel ad\.json/, { d: [{ id: 'tt0000007', l: 'Alpha Bravo', y: 2026, qid: 'movie' }] }],
      [/meta\/movie\/tt0000007\.json/, { meta: { name: 'Alpha Bravo', imdbRating: '6.1' } }],
    ]);
    expect(await resolveRating(f, { kind: 'movie', name: 'Yerel Ad 2026' }))
      .toEqual({ imdbId: 'tt0000007', rating: '6.1' });
  });

  it('rejects another title Cinemeta files under the same id', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/yerel ad\.json/, { d: [{ id: 'tt0000008', l: 'Alpha', y: 2026, qid: 'tvMiniSeries' }] }],
      [/meta\/series\/tt0000008\.json/, { meta: { name: 'Alpha', imdbRating: '' } }],
      [/meta\/movie\/tt0000008\.json/, { meta: { name: 'Charlie Delta', imdbRating: '6.6' } }],
    ]);
    expect(await resolveRating(f, { kind: 'series', name: 'Yerel Ad 2026' })).toBeNull();
  });

  it('finds a series Cinemeta files as a film', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000009', l: 'Alpha', y: 2023, qid: 'tvMiniSeries' }] }],
      [/meta\/series\/tt0000009\.json/, { meta: null }],
      [/meta\/movie\/tt0000009\.json/, { meta: { name: 'Alpha', imdbRating: '7.2' } }],
    ]);
    expect(await resolveRating(f, { kind: 'series', name: 'Alpha' })).toEqual({ imdbId: 'tt0000009', rating: '7.2' });
  });

  it('drops trailing local words of a long title', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/alpha bravo\.json/, { d: [{ id: 'tt0000010', l: 'The Case of Alpha Bravó', y: 2026, qid: 'tvMiniSeries' }] }],
      [/meta\/series\/tt0000010\.json/, { meta: { name: 'The Case of Alpha Bravó', imdbRating: '6.9' } }],
    ]);
    expect(await resolveRating(f, { kind: 'series', name: 'Alpha Bravo Cinayeti' }))
      .toEqual({ imdbId: 'tt0000010', rating: '6.9' });
  });

  it('leaves a matched title without a rating blank', async () => {
    const seen: string[] = [];
    const f = fakeFetcher([
      [/suggestion\/x\/yerel ad\.json/, { d: [{ id: 'tt0000007', l: 'Alpha Bravo', y: 2026, qid: 'movie' }] }],
      [/meta\/movie\/tt0000007\.json/, { meta: {} }],
    ], seen);
    expect(await resolveRating(f, { kind: 'movie', name: 'Yerel Ad 2026' })).toBeNull();
    expect(seen.some((u) => u.indexOf('wikidata') >= 0)).toBe(false);
  });
});

describe('resolveRating when Wikidata refuses', () => {
  const refuse = (url: string): boolean => url.indexOf('wikidata') >= 0;

  it('still matches through IMDb search', async () => {
    const base = fakeFetcher([
      [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000011', l: 'Alpha', y: 2018, qid: 'movie' }] }],
      [/meta\/movie\/tt0000011\.json/, { meta: { name: 'Alpha', imdbRating: '6.7' } }],
    ]);
    const f: TextFetcher = (url) => (refuse(url)
      ? Promise.reject(Object.assign(new Error('HTTP 429'), { status: 429 })) : base(url));
    expect(await resolveRating(f, { kind: 'movie', name: 'Alpha - 2018', tmdbId: '42' }))
      .toEqual({ imdbId: 'tt0000011', rating: '6.7' });
  });

  it('retries later only a title nothing else matched', async () => {
    const f: TextFetcher = (url) => (refuse(url)
      ? Promise.reject(Object.assign(new Error('HTTP 429'), { status: 429 }))
      : Promise.resolve(JSON.stringify(url.indexOf('suggestion') >= 0 ? { d: [] } : { metas: [] })));
    await expect(resolveRating(f, { kind: 'movie', name: 'Alpha - 2018' })).rejects.toBeInstanceOf(LookupUnavailable);
  });
});

describe('resolveRating years', () => {
  it('tries the year in the name when the panel year does not fit', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000012', l: 'Alpha', y: 2018, qid: 'movie' }] }],
      [/meta\/movie\/tt0000012\.json/, { meta: { name: 'Alpha', imdbRating: '5.9' } }],
    ]);
    expect(await resolveRating(f, { kind: 'movie', name: 'Alpha - 2018', year: 2024 }))
      .toEqual({ imdbId: 'tt0000012', rating: '5.9' });
  });
});

describe('rating queue', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('backs off after a refusal and retries instead of caching a failure', async () => {
    vi.useFakeTimers();
    let refusing = true;
    const ok = fakeFetcher([
      [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000013', l: 'Alpha', y: 2018, qid: 'movie' }] }],
      [/meta\/movie\/tt0000013\.json/, { meta: { name: 'Alpha', imdbRating: '7.3' } }],
    ]);
    const calls: string[] = [];
    resetImdbRatingsForTest((url) => {
      calls.push(url);
      return refusing ? Promise.reject(Object.assign(new Error('HTTP 503'), { status: 503 })) : ok(url);
    });
    const q = { kind: 'movie' as const, name: 'Alpha - 2018' };
    expect(imdbRatingFor(q)).toBe('');
    await vi.advanceTimersByTimeAsync(100);
    const refused = calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.length).toBe(refused); // waiting, not hammering
    refusing = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(imdbRatingFor(q)).toBe('7.3');
  });
});

describe('resolveRating through the panel detail', () => {
  const nothing = (url: string): Promise<string> => Promise.resolve(JSON.stringify(
    url.indexOf('suggestion') >= 0 ? { d: [] } : url.indexOf('catalog') >= 0 ? { metas: [] } : { search: [] }));

  it('uses the detail\'s IMDb id when the title matches nothing', async () => {
    const meta = fakeFetcher([[/meta\/movie\/tt0000014\.json/, { meta: { name: 'Alpha', imdbRating: '6.2' } }]]);
    const f: TextFetcher = (url) => (url.indexOf('/meta/') >= 0 ? meta(url) : nothing(url));
    let asked = 0;
    const detail = (): Promise<{ imdbId: string }> => { asked++; return Promise.resolve({ imdbId: '0000014' }); };
    expect(await resolveRating(f, { kind: 'movie', name: 'Yerel Ad - 2017', detail }))
      .toEqual({ imdbId: 'tt0000014', rating: '6.2' });
    expect(asked).toBe(1);
  });

  it('searches the detail\'s original title', async () => {
    const found = fakeFetcher([
      [/suggestion\/x\/alpha bravo\.json/, { d: [{ id: 'tt0000015', l: 'Alpha Bravo', y: 2017, qid: 'movie' }] }],
      [/meta\/movie\/tt0000015\.json/, { meta: { name: 'Alpha Bravo', imdbRating: '5.4' } }],
    ]);
    const f: TextFetcher = (url) => (/alpha bravo|tt0000015/.test(decodeURIComponent(url)) ? found(url) : nothing(url));
    const detail = (): Promise<{ originalName: string; year: number }> =>
      Promise.resolve({ originalName: 'Alpha Bravo', year: 2017 });
    expect(await resolveRating(f, { kind: 'movie', name: 'Yerel Ad - 2017', detail }))
      .toEqual({ imdbId: 'tt0000015', rating: '5.4' });
  });

  it('does not ask for the detail when the title matches', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000016', l: 'Alpha', y: 2017, qid: 'movie' }] }],
      [/meta\/movie\/tt0000016\.json/, { meta: { name: 'Alpha', imdbRating: '7.0' } }],
    ]);
    let asked = 0;
    await resolveRating(f, { kind: 'movie', name: 'Alpha - 2017', detail: () => { asked++; return Promise.resolve(null); } });
    expect(asked).toBe(0);
  });
});

describe('detailImdbRating', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('shares a rating found from the detail with the title\'s tile', async () => {
    vi.useFakeTimers();
    resetImdbRatingsForTest(fakeFetcher([
      [/meta\/series\/tt0000017\.json/, { meta: { name: 'Alpha', imdbRating: '8.0' } }],
    ]));
    const tile = { kind: 'series' as const, name: 'Yerel Ad' };
    const detail = { ...tile, imdbId: 'tt0000017' };
    expect(detailImdbRating(detail, tile)).toBe('');
    await vi.advanceTimersByTimeAsync(100);
    expect(detailImdbRating(detail, tile)).toBe('8.0');
    expect(cachedImdbRating(tile)).toBe('8.0');
  });
});

describe('OMDb fallback', () => {
  let store: Record<string, string>;
  beforeEach(() => {
    store = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    });
    resetImdbRatingsForTest(() => Promise.reject(new Error('unused')));
    setOmdbKey('k1');
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  const suggest = [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000020', l: 'Alpha', y: 2026, qid: 'tvSeries' }] }] as [RegExp, unknown];
  const noRating = [/meta\/series\/tt0000020\.json/, { meta: { name: 'Alpha' } }] as [RegExp, unknown];

  it('rates a matched title the free sources have no rating for', async () => {
    const f = fakeFetcher([suggest, noRating,
      [/omdbapi\.com\/\?i=tt0000020/, { Response: 'True', Title: 'Alpha', Type: 'series', imdbID: 'tt0000020', imdbRating: '7.4' }]]);
    expect(await resolveRating(f, { kind: 'series', name: 'Alpha', year: 2026 }))
      .toEqual({ imdbId: 'tt0000020', rating: '7.4' });
    expect(JSON.parse(store.iptv_omdb_budget!).n).toBe(1);
  });

  it('ignores an OMDb answer of the other kind', async () => {
    const f = fakeFetcher([suggest, noRating,
      [/omdbapi\.com\/\?i=tt0000020/, { Response: 'True', Title: 'Alpha', Type: 'movie', imdbID: 'tt0000020', imdbRating: '7.4' }]]);
    expect(await resolveRating(f, { kind: 'series', name: 'Alpha', year: 2026 })).toBeNull();
  });

  it('looks a title up by name only for the same title and year', async () => {
    const empty = (url: string): Promise<string> => Promise.resolve(JSON.stringify(
      url.indexOf('suggestion') >= 0 ? { d: [] } : url.indexOf('catalog') >= 0 ? { metas: [] } : { search: [] }));
    const omdb = (title: string): TextFetcher => (url) => (url.indexOf('omdbapi') >= 0
      ? Promise.resolve(JSON.stringify({ Response: 'True', Title: title, Year: '2017', Type: 'movie', imdbID: 'tt0000021', imdbRating: '6.0' }))
      : empty(url));
    expect(await resolveRating(omdb('Alpha Bravo'), { kind: 'movie', name: 'Alpha Bravo - 2017' }))
      .toEqual({ imdbId: 'tt0000021', rating: '6.0' });
    expect(await resolveRating(omdb('Alpha Bravo Charlie'), { kind: 'movie', name: 'Alpha Bravo - 2017' })).toBeNull();
  });

  it('stops for the day at the daily limit', async () => {
    store.iptv_omdb_budget = JSON.stringify({ d: `${new Date().getFullYear()}-${new Date().getMonth() + 1}-${new Date().getDate()}`, n: 900 });
    const seen: string[] = [];
    await resolveRating(fakeFetcher([suggest, noRating], seen), { kind: 'series', name: 'Alpha', year: 2026 });
    expect(seen.some((u) => u.indexOf('omdbapi') >= 0)).toBe(false);
  });

  it('treats a limit answer as the day spent and a rejected key as off', async () => {
    const seen: string[] = [];
    await resolveRating(fakeFetcher([suggest, noRating,
      [/omdbapi/, { Response: 'False', Error: 'Request limit reached!' }]], seen), { kind: 'series', name: 'Alpha', year: 2026 });
    expect(JSON.parse(store.iptv_omdb_budget!).n).toBe(900);

    delete store.iptv_omdb_budget;
    await resolveRating(fakeFetcher([suggest, noRating,
      [/omdbapi/, { Response: 'False', Error: 'Invalid API key!' }]]), { kind: 'series', name: 'Alpha', year: 2026 });
    const after: string[] = [];
    await resolveRating(fakeFetcher([suggest, noRating], after), { kind: 'series', name: 'Alpha', year: 2026 });
    expect(after.some((u) => u.indexOf('omdbapi') >= 0)).toBe(false);
  });
});

describe('IMDb daily dataset', () => {
  let store: Record<string, string>;
  beforeEach(() => {
    store = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    });
    resetImdbRatingsForTest(() => Promise.reject(new Error('unused')));
    setImdbDatasetUrl('http://host/imdb');
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('reads the rating from the shard of the id\'s last three digits', async () => {
    const seen: string[] = [];
    const f = fakeFetcher([[/host\/imdb\/123\.json/, { 37675123: 53 }]], seen);
    expect(await datasetRating(f, 'tt37675123')).toBe('5.3');
    expect(await datasetRating(f, 'tt37675123')).toBe('5.3');
    expect(seen.filter((u) => u.indexOf('123.json') >= 0)).toHaveLength(1);
    expect(await datasetRating(f, 'tt0000123')).toBe('');
  });

  it('prefers the dataset over a stale source for an IMDb match', async () => {
    const f = fakeFetcher([
      [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000030', l: 'Alpha', y: 2026, qid: 'movie' }] }],
      [/host\/imdb\/030\.json/, { 30: 61 }],
      [/meta\/movie\/tt0000030\.json/, { meta: { name: 'Alpha' } }],
    ]);
    expect(await resolveRating(f, { kind: 'movie', name: 'Alpha', year: 2026 })).toEqual({ imdbId: 'tt0000030', rating: '6.1' });
  });

  it('needs the kind confirmed for an untyped candidate', async () => {
    const f = fakeFetcher([
      [/catalog\/series\/top\/search=Alpha\.json/, { metas: [{ id: 'tt0000031', name: 'Alpha', releaseInfo: '2026' }] }],
      [/host\/imdb\/031\.json/, { 31: 70 }],
      [/meta\/series\/tt0000031\.json/, { meta: {} }],
    ]);
    expect(await resolveRating(f, { kind: 'series', name: 'Alpha', year: 2026 })).toBeNull();
  });

  it('re-reads a found title by its id once its rating is old', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    let rating = 61;
    resetImdbRatingsForTest((url) => {
      seen.push(url);
      return fakeFetcher([
        [/suggestion\/x\/alpha\.json/, { d: [{ id: 'tt0000032', l: 'Alpha', y: 2026, qid: 'movie' }] }],
        [/host\/imdb\/032\.json/, { 32: rating }],
      ])(url);
    });
    setImdbDatasetUrl('http://host/imdb/');
    const q = { kind: 'movie' as const, name: 'Alpha', year: 2026 };
    imdbRatingFor(q);
    await vi.advanceTimersByTimeAsync(100);
    expect(imdbRatingFor(q)).toBe('6.1');
    rating = 66;
    vi.setSystemTime(Date.now() + 4 * 24 * 3600 * 1000);
    seen.length = 0;
    expect(imdbRatingFor(q)).toBe('6.1');
    await vi.advanceTimersByTimeAsync(5000);
    expect(imdbRatingFor(q)).toBe('6.6');
    expect(seen.some((u) => u.indexOf('suggestion') >= 0)).toBe(false);
  });
});

describe('rating queue with Wikidata refusing', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('keeps serving other titles when only Wikidata refuses one', async () => {
    vi.useFakeTimers();
    resetImdbRatingsForTest((url) => {
      if (url.indexOf('wikidata') >= 0) return Promise.reject(Object.assign(new Error('HTTP 429'), { status: 429 }));
      if (/suggestion\/x\/alpha\.json/.test(decodeURIComponent(url))) {
        return Promise.resolve(JSON.stringify({ d: [{ id: 'tt0000040', l: 'Alpha', y: 2020, qid: 'movie' }] }));
      }
      if (url.indexOf('tt0000040') >= 0) return Promise.resolve(JSON.stringify({ meta: { name: 'Alpha', imdbRating: '6.4' } }));
      return Promise.resolve(JSON.stringify(url.indexOf('suggestion') >= 0 ? { d: [] } : { metas: [] }));
    });
    const missing = { kind: 'movie' as const, name: 'Yerel Ad - 2020' };
    const found = { kind: 'movie' as const, name: 'Alpha - 2020' };
    imdbRatingFor(missing);
    await vi.advanceTimersByTimeAsync(50);
    imdbRatingFor(found);
    await vi.advanceTimersByTimeAsync(50);
    expect(imdbRatingFor(found)).toBe('6.4');
  });
});

describe('rating queue with Cinemeta timing out', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('keeps serving other titles when Cinemeta fails for one', async () => {
    vi.useFakeTimers();
    resetImdbRatingsForTest((url) => {
      const u = decodeURIComponent(url);
      if (/suggestion\/x\/alpha\.json/.test(u)) return Promise.resolve(JSON.stringify({ d: [{ id: 'tt0000041', l: 'Alpha', y: 2020, qid: 'movie' }] }));
      if (/suggestion\/x\/bravo\.json/.test(u)) return Promise.resolve(JSON.stringify({ d: [{ id: 'tt0000042', l: 'Bravo', y: 2020, qid: 'movie' }] }));
      if (u.indexOf('tt0000041') >= 0) return Promise.reject(Object.assign(new Error('HTTP 504'), { status: 504 }));
      if (u.indexOf('tt0000042') >= 0) return Promise.resolve(JSON.stringify({ meta: { name: 'Bravo', imdbRating: '7.1' } }));
      return Promise.resolve(JSON.stringify(u.indexOf('suggestion') >= 0 ? { d: [] } : { metas: [], search: [] }));
    });
    imdbRatingFor({ kind: 'movie', name: 'Alpha - 2020' });
    await vi.advanceTimersByTimeAsync(50);
    const bravo = { kind: 'movie' as const, name: 'Bravo - 2020' };
    imdbRatingFor(bravo);
    await vi.advanceTimersByTimeAsync(50);
    expect(imdbRatingFor(bravo)).toBe('7.1');
  });
});

describe('rating queue priority', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('moves a title on screen ahead of a category prefetch', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    resetImdbRatingsForTest((url) => {
      const m = /suggestion\/x\/([^.]+)\.json/.exec(decodeURIComponent(url));
      if (m) order.push(m[1]);
      return new Promise((resolve) => setTimeout(() => resolve(JSON.stringify({ d: [] })), 1000));
    });
    const names = Array.from({ length: 40 }, (_, i) => `title ${i}`);
    prefetchImdbRatings(names.map((name) => ({ kind: 'movie' as const, name: `${name} - 2020` })));
    await vi.advanceTimersByTimeAsync(10);
    imdbRatingFor({ kind: 'movie', name: 'title 39 - 2020' });
    // Each lookup here takes several one-second steps; the first six were already running.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(order.indexOf('title 39')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('title 39')).toBeLessThan(12);
  });
});

describe('rating queue watchdog', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('frees the slot of a lookup that never settles', async () => {
    vi.useFakeTimers();
    resetImdbRatingsForTest((url) => {
      if (/hang/.test(decodeURIComponent(url))) return new Promise(() => undefined);
      if (/suggestion\/x\/alpha\.json/.test(decodeURIComponent(url))) {
        return Promise.resolve(JSON.stringify({ d: [{ id: 'tt0000050', l: 'Alpha', y: 2020, qid: 'movie' }] }));
      }
      if (url.indexOf('tt0000050') >= 0) return Promise.resolve(JSON.stringify({ meta: { name: 'Alpha', imdbRating: '6.9' } }));
      return Promise.resolve(JSON.stringify({ d: [], metas: [], search: [] }));
    });
    for (let i = 0; i < 6; i++) imdbRatingFor({ kind: 'movie', name: `hang ${i} - 2020` });
    const alpha = { kind: 'movie' as const, name: 'Alpha - 2020' };
    prefetchImdbRatings([alpha]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(imdbQueueState().active).toBe(6);
    expect(cachedImdbRating(alpha)).toBe('');
    await vi.advanceTimersByTimeAsync(46_000);
    expect(cachedImdbRating(alpha)).toBe('6.9');
  });

  it('does not ask the panel for detail records in a prefetch', async () => {
    vi.useFakeTimers();
    resetImdbRatingsForTest(() => Promise.resolve(JSON.stringify({ d: [], metas: [], search: [] })));
    let asked = 0;
    prefetchImdbRatings([{ kind: 'movie', name: 'Yerel - 2020', detail: () => { asked++; return Promise.resolve(null); } }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toBe(0);
  });
});

describe('rating queue backoff', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('grows the pause once for failures that land together', async () => {
    vi.useFakeTimers();
    let failing = true;
    resetImdbRatingsForTest(() => (failing
      ? Promise.reject(Object.assign(new Error('HTTP 503'), { status: 503 }))
      : Promise.resolve(JSON.stringify({ d: [], metas: [], search: [] }))));
    for (let i = 0; i < 6; i++) imdbRatingFor({ kind: 'movie', name: `title ${i} - 2020` });
    await vi.advanceTimersByTimeAsync(100);
    const state = imdbQueueState();
    expect(state.backoffSec).toBe(2);
    failing = false;
    // A failed title is retried after 15 seconds.
    await vi.advanceTimersByTimeAsync(16_000);
    expect(imdbQueueState().queued).toBe(0);
    expect(imdbQueueState().backoffSec).toBe(0);
  });
});

describe('rating queue stray failures', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('does not pause the queue for one failing title', async () => {
    vi.useFakeTimers();
    resetImdbRatingsForTest((url) => {
      const u = decodeURIComponent(url);
      if (/suggestion\/x\/broken/.test(u)) return Promise.reject(Object.assign(new Error('HTTP 502'), { status: 502 }));
      if (/suggestion\/x\/alpha\.json/.test(u)) return Promise.resolve(JSON.stringify({ d: [{ id: 'tt0000060', l: 'Alpha', y: 2020, qid: 'movie' }] }));
      if (u.indexOf('tt0000060') >= 0) return Promise.resolve(JSON.stringify({ meta: { name: 'Alpha', imdbRating: '6.2' } }));
      return Promise.resolve(JSON.stringify({ d: [], metas: [], search: [] }));
    });
    imdbRatingFor({ kind: 'movie', name: 'broken - 2020' });
    await vi.advanceTimersByTimeAsync(50);
    const alpha = { kind: 'movie' as const, name: 'Alpha - 2020' };
    imdbRatingFor(alpha);
    await vi.advanceTimersByTimeAsync(50);
    expect(imdbQueueState().pausedForSec).toBe(0);
    expect(imdbRatingFor(alpha)).toBe('6.2');
    expect((imdbQueueState().recentErrors as string[])[0]).toMatch(/v3\.sg\.media-imdb\.com HTTP 502$/);
  });
});

describe('prepared catalog ratings', () => {
  let store: Record<string, string>;
  beforeEach(() => {
    store = {};
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => { store[k] = v; },
      removeItem: (k: string) => { delete store[k]; },
    });
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  it('serves a catalog item from the server\'s list without a lookup', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    resetImdbRatingsForTest(fakeFetcher([[/host\/imdb\/catalog\.json/, { v: { 10: 73 }, s: { 7: 81 } }]], seen));
    setImdbDatasetUrl('http://host/imdb/');
    const movie = catalogRatingQuery('vod', { name: 'Yerel Ad', streamId: '10' });
    const series = catalogRatingQuery('series', { name: 'Yerel Dizi', seriesId: '7' });
    imdbRatingFor(movie);
    await vi.advanceTimersByTimeAsync(100);
    expect(imdbRatingFor(movie)).toBe('7.3');
    expect(cachedImdbRating(series)).toBe('8.1');
    expect(seen.every((u) => u.indexOf('catalog.json') >= 0)).toBe(true);
    expect(prefetchImdbRatings([movie, series])).toBe(0);
  });

  it('looks up a title the list does not have', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    resetImdbRatingsForTest(fakeFetcher([[/host\/imdb\/catalog\.json/, { v: {}, s: {} }]], seen));
    setImdbDatasetUrl('http://host/imdb/');
    const q = catalogRatingQuery('vod', { name: 'Alpha - 2020', streamId: '11' });
    imdbRatingFor(q);
    await vi.advanceTimersByTimeAsync(100);
    // Waiting for the list, the tile did not look itself up yet.
    expect(seen.some((u) => u.indexOf('suggestion') >= 0)).toBe(false);
    // The list arrived without it: the repaint that follows looks it up.
    imdbRatingFor(q);
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.some((u) => u.indexOf('suggestion') >= 0)).toBe(true);
  });

  it('leaves a title blank when a complete list has no rating for it', async () => {
    vi.useFakeTimers();
    const seen: string[] = [];
    resetImdbRatingsForTest(fakeFetcher([[/host\/imdb\/catalog\.json/, { v: { 10: 73 }, s: {}, full: 1 }]], seen));
    setImdbDatasetUrl('http://host/imdb/');
    const q = catalogRatingQuery('vod', { name: 'Alpha - 2020', streamId: '11' });
    const rated = catalogRatingQuery('vod', { name: 'Bravo - 2020', streamId: '10' });
    imdbRatingFor(q);
    await vi.advanceTimersByTimeAsync(100);
    expect(imdbRatingFor(q)).toBe('');
    expect(prefetchImdbRatings([q])).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(seen.some((u) => u.indexOf('suggestion') >= 0)).toBe(false);
    // A detail record's own ids do not override the list either.
    expect(detailImdbRating({ kind: 'movie', name: 'Alpha', imdbId: 'tt0000070' }, q)).toBe('');
    expect(detailImdbRating({ kind: 'movie', name: 'Bravo', imdbId: 'tt0000071' }, rated)).toBe('7.3');
    expect(seen.some((u) => u.indexOf('tt00000') >= 0)).toBe(false);
  });
});

describe('pickSuggestion film types', () => {
  const sg = (id: string, label: string, type: string, year: number): Suggestion => ({ imdbId: id, label, type, year });

  it('takes a TV film for a local title only when no cinema film fits', () => {
    expect(pickSuggestion([sg('tt1', 'Alpha', 'tvMovie', 2017), sg('tt2', 'Bravo', 'movie', 2017)], 'movie', 'Yerel', 2017)?.imdbId).toBe('tt2');
    expect(pickSuggestion([sg('tt1', 'Alpha', 'tvMovie', 2017)], 'movie', 'Yerel', 2017)).toBeNull();
    expect(pickSuggestion([sg('tt1', 'Alpha', 'tvMovie', 2017)], 'movie', 'Alpha', 2017)?.imdbId).toBe('tt1');
  });
});
