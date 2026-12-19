import { describe, expect, it } from 'vitest';
import { cleanTitle, LookupUnavailable, pickCandidate, resolveRating, type Candidate, type TextFetcher } from './imdb-rating';

describe('cleanTitle', () => {
  it.each([
    ['TR | Alpha Bravo (2021)', 'Alpha Bravo', 2021],
    ['[TR] Alpha Bravo 4K', 'Alpha Bravo', undefined],
    ['4K - Alpha Bravo - 2019', 'Alpha Bravo', 2019],
    ['Alpha Bravo (Altyazılı) FHD', 'Alpha Bravo', undefined],
    ['TR: Alpha Bravo TR Dublaj', 'Alpha Bravo', undefined],
    ['|TR| Çalgı Çengi İkimiz [2017]', 'Çalgı Çengi İkimiz', 2017],
    ['Alpha 2049', 'Alpha', 2049],
    ['Alpha: Bravo Charlie', 'Alpha: Bravo Charlie', undefined],
    ['1917', '1917', undefined],
  ])('%s', (raw, title, year) => {
    expect(cleanTitle(raw)).toEqual(year === undefined ? { title } : { title, year });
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
