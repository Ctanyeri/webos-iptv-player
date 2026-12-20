// IMDb ratings for Movies & Series tiles, without an API key.
// Resolution order: the panel's IMDb id → its TMDB id mapped through Wikidata
// → a Wikidata label search (Turkish, then English) on the cleaned title and
// year. The rating itself comes from Cinemeta, which mirrors IMDb's ratings.
// A title that cannot be matched with confidence gets no rating.
import { fetchText } from '../utils/fetch-helper';
import { createLogger } from '../utils/logger';

const log = createLogger('ImdbRating');

export type RatingKind = 'movie' | 'series';

export interface RatingDetail {
  imdbId?: string;
  tmdbId?: string;
  originalName?: string;
  year?: number;
}

export interface RatingQuery {
  kind: RatingKind;
  // The catalog item ("v:<stream id>" or "s:<series id>"), for a server's prepared ratings.
  ref?: string;
  name: string;
  year?: number;
  imdbId?: string;
  tmdbId?: string;
  // The panel's detail record, asked for only when the title alone matches nothing.
  detail?: () => Promise<RatingDetail | null>;
}

export interface ImdbRating {
  imdbId: string;
  rating: string;
}

interface CacheRecord {
  i?: string; // IMDb id, absent when no match
  r?: string; // rating
  t: number; // fetched at (ms)
  e?: 1; // a lookup failed on the network: retried soon, not trusted as a miss
}

export type TextFetcher = (url: string) => Promise<string>;

const STORAGE_KEY = 'iptv_imdb_ratings_v5';
const PURGE_KEY = 'iptv_imdb_ratings_v5_purged3';
// Ratings move; a found title is re-read after this, by its IMDb id.
const HIT_TTL_MS = 3 * 24 * 3600 * 1000;
const MISS_TTL_MS = 7 * 24 * 3600 * 1000;
const ERROR_TTL_MS = 2 * 3600 * 1000;
const MAX_ATTEMPTS = 3;
const BACKOFF_START_MS = 2000;
const BACKOFF_MAX_MS = 10 * 1000;
const MAX_RECORDS = 25000;
const MAX_CONCURRENT = 6;
const MAX_QUEUE = 3500;
const REQUEST_TIMEOUT_MS = 12000;

const CINEMETA = 'https://v3-cinemeta.strem.io';
const IMDB_SUGGEST = 'https://v3.sg.media-imdb.com/suggestion/x';
const OMDB = 'https://www.omdbapi.com/';
const OMDB_KEY_STORAGE = 'iptv_omdb_key';
const OMDB_BUDGET_STORAGE = 'iptv_omdb_budget';
// OMDb's free key allows 1000 requests a day; some are left for the user's other uses.
export const OMDB_DAILY_LIMIT = 900;
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql';

// --- Title cleaning ---------------------------------------------------------

const TAG_WORDS = [
  '4k', 'uhd', 'fhd', 'hd', 'sd', 'hdr', 'hevc', 'h265', 'h264', 'x265', 'x264',
  '1080p', '720p', '2160p', 'multi', 'vip', 'new', 'yeni',
  'altyazili', 'altyazılı', 'altyazi', 'altyazı', 'dublaj', 'dublajli', 'dublajlı',
  'tr', 'en', 'eng', 'tur', 'turkce', 'türkçe', 'sub', 'dub', 'subbed', 'dubbed',
  // Streaming platforms panels add to a title.
  'exxen', 'netflix', 'disney', 'disney+', 'blutv', 'gain', 'tabii', 'prime', 'amazon',
  'hbo', 'hbomax', 'puhutv', 'tod', 'mubi', 'appletv', 'apple', 'max', 'orijinal', 'original',
];

let tagSet: Record<string, true> | null = null;

function isTagToken(token: string): boolean {
  if (!tagSet) {
    tagSet = {};
    for (const w of TAG_WORDS) tagSet[fold(w)] = true;
  }
  const t = fold(token);
  return !!t && tagSet[t] === true;
}

/** Strips panel prefixes and quality/language tags; captures a release year. */
export function cleanTitle(raw: string): { title: string; year?: number } {
  let s = ` ${raw} `.replace(/[\u00a0\t]/g, ' ');
  let year: number | undefined;
  const take = (y: string): void => {
    const n = Number(y);
    // "Alpha 2049": a year past the next one is part of the title.
    if (n >= 1900 && n <= new Date().getFullYear() + 2 && year === undefined) year = n;
  };
  // "(2023)", "[2023]", "- 2023" at the end.
  s = s.replace(/[([]\s*((?:19|20)\d{2})\s*[)\]]/g, (_m, y: string) => { take(y); return ' '; });
  s = s.replace(/\s[-–]\s*((?:19|20)\d{2})\s*$/, (_m, y: string) => { take(y); return ' '; });
  // Season and episode markers: "S01", "S02E05", "1. Sezon", "Sezon 2", "Season 3", "Tüm Bölümler".
  s = s.replace(/\s(?:S\d{1,2}(?:\s?E\d{1,3})?|\d{1,2}\.\s?sezon|sezon\s?\d{1,2}|season\s?\d{1,2}|t[üu]m\s+b[öo]l[üu]mler)(?=[\s)\]|:–-]|$)/gi, ' ');
  // Bracketed tags: "[TR]", "(Altyazılı)", "{4K}".
  s = s.replace(/[[({][^\])}]{0,24}[\])}]/g, (m) => {
    const inner = m.slice(1, -1).trim();
    return inner.split(/[\s/|,+-]+/).every((w) => !w || isTagToken(w)) ? ' ' : m;
  });
  // A leading "TR |", "TR:", "|TR|", "4K -" prefix, possibly repeated.
  let prev = '';
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*[|:]?\s*([^\s|:–-]{1,12})\s*[|:–-]\s*/, (m, w: string) => (isTagToken(w) ? ' ' : m));
  }
  // Trailing tag words and a bare trailing year.
  const words = s.trim().split(/\s+/);
  while (words.length > 1) {
    const last = words[words.length - 1].replace(/[|:–-]+$/g, '');
    if (!last) { words.pop(); continue; }
    if (isTagToken(last)) { words.pop(); continue; }
    if (/^(?:19|20)\d{2}$/.test(last) && Number(last) <= new Date().getFullYear() + 2) { take(last); words.pop(); continue; }
    break;
  }
  const title = words.join(' ').replace(/\s*[|:–-]\s*$/, '').replace(/\s+/g, ' ').trim();
  return year === undefined ? { title } : { title, year };
}

function normalizeImdbId(id: string | undefined): string {
  const digits = (id ?? '').trim().replace(/^tt/i, '');
  return /^\d{5,10}$/.test(digits) ? `tt${digits}` : '';
}

function cacheKey(q: RatingQuery): string {
  const imdb = normalizeImdbId(q.imdbId);
  if (imdb) return `${q.kind}:i:${imdb}`;
  const { title, year } = cleanTitle(q.name);
  return `${q.kind}:n:${title.toLocaleLowerCase('tr')}:${q.year ?? year ?? ''}`;
}

// --- Remote lookups ---------------------------------------------------------

function qs(params: Record<string, string>): string {
  return Object.keys(params).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&');
}

/** A lookup that could not finish: rate limits, timeouts, server errors. */
export class LookupUnavailable extends Error {}

/** Only a secondary source failed, and nothing else matched: retry this title later, without pausing the queue. */
export class PartialLookup extends LookupUnavailable {}

// A 404 or an unreadable body is an answer (no data); anything else is not.
// The last few failed requests, for diagnostics: host, status or code, time. No query strings.
const recentErrors: string[] = [];

function noteError(url: string, err: unknown): void {
  const host = (/^https?:\/\/([^/?#]+)/.exec(url) ?? [])[1] ?? '?';
  const e = err as { status?: number; code?: string } | null;
  const what = e?.status ? `HTTP ${e.status}` : e?.code ?? (err instanceof Error ? err.name : 'error');
  recentErrors.push(`${new Date().toISOString().slice(11, 19)} ${host} ${what}`);
  if (recentErrors.length > 8) recentErrors.shift();
}

async function getJson<T>(fetcher: TextFetcher, url: string): Promise<T | null> {
  let text: string;
  try {
    text = await fetcher(url);
  } catch (err) {
    if ((err as { status?: number } | null)?.status === 404) return null;
    noteError(url, err);
    throw new LookupUnavailable(String(err));
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

interface CinemetaMeta { meta?: { id?: string; imdbRating?: string; name?: string; year?: string } | null }

async function cinemetaMeta(fetcher: TextFetcher, kind: RatingKind, imdbId: string): Promise<{ name: string; rating: string }> {
  const body = await getJson<CinemetaMeta>(fetcher, `${CINEMETA}/meta/${kind}/${imdbId}.json`);
  const meta = body?.meta;
  const rating = meta?.imdbRating ?? '';
  const n = Number(rating);
  return { name: meta?.name ?? '', rating: rating && n > 0 && n <= 10 ? n.toFixed(1) : '' };
}

export async function cinemetaRating(fetcher: TextFetcher, kind: RatingKind, imdbId: string): Promise<string> {
  return (await cinemetaMeta(fetcher, kind, imdbId)).rating;
}

function sameTitle(a: string, b: string): boolean {
  const x = fold(a);
  const y = fold(b);
  return !!x && !!y && (x === y || x.indexOf(y) >= 0 || y.indexOf(x) >= 0);
}

/**
 * The rating of an id IMDb files under `kind`. Cinemeta files some titles
 * under the other kind, so that is tried too, but there it can answer with
 * another title's data: its name must then match one of `names`.
 */
export async function verifiedRating(
  fetcher: TextFetcher, imdbId: string, kind: RatingKind, names: string[],
): Promise<string> {
  const own = await cinemetaMeta(fetcher, kind, imdbId);
  if (own.rating) return own.rating;
  const other = await cinemetaMeta(fetcher, kind === 'movie' ? 'series' : 'movie', imdbId);
  return other.rating && names.some((n) => sameTitle(other.name, n)) ? other.rating : '';
}

interface SparqlResult { results?: { bindings?: Array<Record<string, { value: string } | undefined>> } }

function sparql(fetcher: TextFetcher, query: string): Promise<SparqlResult | null> {
  return getJson<SparqlResult>(fetcher, `${WIKIDATA_SPARQL}?${qs({ query, format: 'json' })}`);
}

async function imdbFromTmdb(fetcher: TextFetcher, kind: RatingKind, tmdbId: string): Promise<string> {
  if (!/^\d{1,9}$/.test(tmdbId)) return '';
  const prop = kind === 'movie' ? 'P4947' : 'P4983';
  const body = await sparql(fetcher, `SELECT ?imdb WHERE { ?i wdt:${prop} "${tmdbId}". ?i wdt:P345 ?imdb. }`);
  const ids = (body?.results?.bindings ?? []).map((b) => normalizeImdbId(b.imdb?.value)).filter(Boolean);
  return ids.length === 1 ? ids[0] : '';
}

interface SearchHit { id: string; label?: string; match?: { text?: string } }
interface WbSearch { search?: SearchHit[] }

export interface Candidate { qid: string; imdbId: string; year?: number; label: string; matched?: string }

async function searchCandidates(fetcher: TextFetcher, title: string, language: string): Promise<Candidate[]> {
  const found = await getJson<WbSearch>(fetcher, `${WIKIDATA_API}?${qs({
    action: 'wbsearchentities', search: title, language, uselang: language,
    type: 'item', limit: '8', format: 'json', origin: '*',
  })}`);
  const hits = (found?.search ?? []).filter((h) => /^Q\d+$/.test(h.id));
  if (!hits.length) return [];
  const values = hits.map((h) => `wd:${h.id}`).join(' ');
  const body = await sparql(fetcher,
    `SELECT ?item ?imdb (MIN(YEAR(?d)) AS ?y) WHERE { VALUES ?item { ${values} } `
    + `?item wdt:P345 ?imdb. FILTER(STRSTARTS(?imdb, "tt")) OPTIONAL { ?item wdt:P577|wdt:P580 ?d. } } GROUP BY ?item ?imdb`);
  const byQid: Record<string, Candidate> = {};
  for (const b of body?.results?.bindings ?? []) {
    const qid = (b.item?.value ?? '').replace(/^.*\//, '');
    const imdbId = normalizeImdbId(b.imdb?.value);
    if (!qid || !imdbId || byQid[qid]) continue;
    const y = Number(b.y?.value);
    const hit = hits.find((h) => h.id === qid);
    const base: Candidate = { qid, imdbId, label: hit?.label ?? '', matched: hit?.match?.text ?? '' };
    if (y > 0) base.year = y;
    byQid[qid] = base;
  }
  // Keep Wikidata's relevance order.
  return hits.map((h) => byQid[h.id]).filter((c): c is Candidate => !!c);
}

// Case, accents, Turkish letters and punctuation do not tell titles apart.
function fold(s: string): string {
  return s.toLocaleLowerCase('tr').replace(/ı/g, 'i').normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '').replace(/[^0-9a-z]+/g, '');
}

function words(s: string): string[] {
  return s.split(/\s+/).map(fold).filter(Boolean);
}

interface CinemetaSearch { metas?: Array<{ id?: string; name?: string; releaseInfo?: string }> }

async function cinemetaCandidates(fetcher: TextFetcher, kind: RatingKind, title: string): Promise<Candidate[]> {
  const body = await getJson<CinemetaSearch>(fetcher,
    `${CINEMETA}/catalog/${kind}/top/search=${encodeURIComponent(title)}.json`);
  const out: Candidate[] = [];
  for (const m of (body?.metas ?? []).slice(0, 10)) {
    const imdbId = normalizeImdbId(m.id);
    if (!imdbId) continue;
    const y = parseInt(m.releaseInfo ?? '', 10);
    const c: Candidate = { qid: imdbId, imdbId, label: m.name ?? '' };
    if (y > 1800) c.year = y;
    out.push(c);
  }
  return out;
}

/** Picks the candidate a title and year identify, or nothing when ambiguous. */
export function pickCandidate(cands: Candidate[], title: string, year?: number): Candidate | null {
  const want = fold(title);
  const exact = cands.filter((c) => fold(c.label) === want || fold(c.matched ?? '') === want);
  if (year !== undefined) {
    const near = (c: Candidate): boolean => c.year !== undefined && Math.abs(c.year - year) <= 1;
    const dated = exact.filter(near);
    if (dated.length) return dated[0];
    // A loose label match is trusted only when it is the sole title of that year.
    const loose = exact.length ? [] : cands.filter(near);
    return loose.length === 1 ? loose[0] : null;
  }
  // Without a year only an unambiguous exact label is trusted.
  return exact.length === 1 ? exact[0] : null;
}

interface ImdbSuggest { d?: Array<{ id?: string; l?: string; y?: number; yr?: string; qid?: string }> }

export interface Suggestion {
  imdbId: string;
  label: string;
  year?: number;
  type: string;
  endYear?: number; // a series' last year; absent while it runs
}

const TYPES: Record<RatingKind, string[]> = {
  movie: ['movie', 'tvMovie', 'video'],
  series: ['tvSeries', 'tvMiniSeries'],
};

async function imdbSuggestions(fetcher: TextFetcher, title: string): Promise<Suggestion[]> {
  const body = await getJson<ImdbSuggest>(fetcher,
    `${IMDB_SUGGEST}/${encodeURIComponent(title.toLocaleLowerCase('tr'))}.json?includeVideos=0`);
  const out: Suggestion[] = [];
  for (const x of body?.d ?? []) {
    const imdbId = /^tt\d+$/.test(x.id ?? '') ? normalizeImdbId(x.id) : '';
    if (!imdbId) continue;
    const s: Suggestion = { imdbId, label: x.l ?? '', type: x.qid ?? '' };
    if (typeof x.y === 'number' && x.y > 1800) s.year = x.y;
    const end = /^\d{4}-(\d{4})$/.exec(x.yr ?? '');
    if (end) s.endYear = Number(end[1]);
    out.push(s);
  }
  return out;
}

// Panels date a series by any of its seasons, so any year of its run fits.
function inRun(s: Suggestion, year: number): boolean {
  if (s.year === undefined) return false;
  return year >= s.year - 1 && (s.endYear === undefined || year <= s.endYear + 1);
}

/**
 * IMDb's own search matches local titles (AKAs) too, so labels rarely equal
 * the query. Trust only its top results of the right kind and year; failing
 * that, an exact label of the right year whatever IMDb files it under.
 */
export function pickSuggestion(list: Suggestion[], kind: RatingKind, title: string, year?: number): Suggestion | null {
  const want = fold(title);
  const exact = list.filter((s) => fold(s.label) === want);
  const typed = list.filter((s) => TYPES[kind].indexOf(s.type) >= 0);
  if (year === undefined) {
    // IMDb's best match overall, when it is of the right kind.
    if (list.length && typed[0] === list[0]) return list[0];
    const exactTyped = exact.filter((s) => TYPES[kind].indexOf(s.type) >= 0);
    return exactTyped.length === 1 ? exactTyped[0] : null;
  }
  // IMDb lists by popularity: the best known title of that kind and year wins.
  const top = typed.slice(0, 3);
  let sameYear = top.filter((s) => s.year === year);
  if (kind === 'movie') {
    // A cinema film first; a TV film or video only under its exact title.
    const films = sameYear.filter((s) => s.type === 'movie');
    if (films.length) return films[0];
    sameYear = sameYear.filter((s) => fold(s.label) === want);
  }
  if (sameYear.length) return sameYear[0];
  if (kind === 'series') {
    const running = top.filter((s) => inRun(s, year));
    if (running.length) return running[0];
  }
  const exactYear = exact.filter((s) => s.year === year);
  if (exactYear.length) return exactYear[0];
  const near = top.length && top[0].year !== undefined && Math.abs(top[0].year - year) <= 1 ? top[0] : null;
  if (near && kind === 'movie' && near.type !== 'movie' && fold(near.label) !== want) return null;
  return near;
}

// --- IMDb's own daily ratings, prepared by a home server ---------------------
// A server (Home Assistant here) splits IMDb's official title.ratings dataset
// into 1000 files by the id's last three digits: <base>NNN.json holding
// {"<id digits>": rating * 10}. When configured, it is the first rating source.

const DATASET_URL_STORAGE = 'iptv_imdb_dataset_url';
const DATASET_SHARDS = 1000;
const DATASET_CACHE = 120;
// The server refreshes nightly; a shard read longer ago is read again.
const SHARD_TTL_MS = 6 * 3600 * 1000;
let datasetUrl: string | null = null;
const shards = new Map<number, { at: number; data: Promise<Record<string, number> | null> }>();

export function getImdbDatasetUrl(): string {
  if (datasetUrl === null) {
    try {
      datasetUrl = (localStorage.getItem(DATASET_URL_STORAGE) || '').trim();
    } catch {
      datasetUrl = '';
    }
  }
  return datasetUrl;
}

/** Saves the dataset address; a new one looks up again every title still without a rating. */
export function setImdbDatasetUrl(url: string): void {
  let next = url.trim();
  if (next && !/\/$/.test(next)) next += '/';
  if (next === getImdbDatasetUrl()) return;
  datasetUrl = next;
  shards.clear();
  prepared = null;
  preparedAt = 0;
  try {
    if (next) localStorage.setItem(DATASET_URL_STORAGE, next);
    else localStorage.removeItem(DATASET_URL_STORAGE);
  } catch { /* storage unavailable */ }
  if (!next) return;
  const c = load();
  for (const k of Object.keys(c)) if (!c[k].r) delete c[k];
  scheduleSave();
}

function shardOf(fetcher: TextFetcher, n: number): Promise<Record<string, number> | null> {
  const held = shards.get(n);
  if (held && Date.now() - held.at < SHARD_TTL_MS) return held.data;
  const name = `00${n}`.slice(-3);
  const data = getJson<Record<string, number>>(fetcher, `${getImdbDatasetUrl()}${name}.json`).catch(() => null);
  const entry = { at: Date.now(), data };
  // A failed read is not kept, so the next title tries again.
  void data.then((value) => { if (!value && shards.get(n) === entry) shards.delete(n); });
  shards.delete(n);
  shards.set(n, entry);
  if (shards.size > DATASET_CACHE) shards.delete(shards.keys().next().value as number);
  return data;
}

/** IMDb's current rating for an id, from the daily dataset; '' when unknown or not configured. */
export async function datasetRating(fetcher: TextFetcher, imdbId: string): Promise<string> {
  if (!getImdbDatasetUrl()) return '';
  const digits = imdbId.replace(/^tt0*/, '') || '0';
  const shard = await shardOf(fetcher, Number(digits) % DATASET_SHARDS);
  const value = shard ? shard[digits] : undefined;
  return typeof value === 'number' && value >= 1 && value <= 100 ? (value / 10).toFixed(1) : '';
}

// --- Ratings a server prepared for the whole catalog -------------------------
// <base>catalog.json: {"v": {stream id: rating * 10}, "s": {series id: rating * 10}},
// matched on the server against IMDb's datasets. A title found there needs no lookup.

const PREPARED_TTL_MS = 6 * 3600 * 1000;
let prepared: { v: Record<string, number>; s: Record<string, number>; full: boolean } | null = null;
let preparedAt = 0;
let preparedLoading = false;

function loadPrepared(): void {
  const base = getImdbDatasetUrl();
  if (!base || preparedLoading || Date.now() - preparedAt < PREPARED_TTL_MS) return;
  preparedLoading = true;
  preparedAt = Date.now();
  getJson<{ v?: Record<string, number>; s?: Record<string, number>; full?: number }>(fetcher, `${base}catalog.json`)
    .then((data) => {
      if (data && (data.v || data.s)) {
        prepared = { v: data.v ?? {}, s: data.s ?? {}, full: data.full === 1 };
        notify();
      }
    })
    .catch(() => { preparedAt = Date.now() - PREPARED_TTL_MS + 60000; })
    .then(() => {
      preparedLoading = false;
      // Tiles that waited for the list look themselves up now if it lacks them.
      notify();
    });
}

// While the first list is on its way, a catalog item waits for it rather than looking itself up.
function preparedPending(q: RatingQuery): boolean {
  return !!q.ref && !prepared && preparedLoading;
}

// A complete list ("full") is the only source for catalog items: the server
// verified every match, and a title it left blank stays blank rather than
// being guessed on the TV.
function preparedOwns(q: RatingQuery): boolean {
  return !!q.ref && !!prepared && prepared.full;
}

/** The server's prepared rating for a catalog item, '' when it has none. */
export function preparedRating(q: RatingQuery): string {
  loadPrepared();
  if (!prepared || !q.ref) return '';
  const [kind, id] = [q.ref.charAt(0), q.ref.slice(2)];
  const value = kind === 'v' ? prepared.v[id] : kind === 's' ? prepared.s[id] : undefined;
  return typeof value === 'number' && value >= 1 && value <= 100 ? (value / 10).toFixed(1) : '';
}

// --- OMDb, an optional fallback for ratings the free sources lack -----------

let omdbKey: string | null = null;
let omdbRefused = false; // the key was rejected; retried once it changes

export function getOmdbKey(): string {
  if (omdbKey === null) {
    try {
      omdbKey = (localStorage.getItem(OMDB_KEY_STORAGE) || '').trim();
    } catch {
      omdbKey = '';
    }
  }
  return omdbKey;
}

/** Saves the key; a new key looks up again every title still without a rating. */
export function setOmdbKey(key: string): void {
  const next = key.trim();
  if (next === getOmdbKey()) return;
  omdbKey = next;
  omdbRefused = false;
  try {
    if (next) localStorage.setItem(OMDB_KEY_STORAGE, next);
    else localStorage.removeItem(OMDB_KEY_STORAGE);
  } catch { /* storage unavailable */ }
  if (!next) return;
  const c = load();
  for (const k of Object.keys(c)) if (!c[k].r) delete c[k];
  scheduleSave();
}

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

function omdbBudget(): { d: string; n: number } {
  try {
    const b = JSON.parse(localStorage.getItem(OMDB_BUDGET_STORAGE) || 'null') as { d?: string; n?: number } | null;
    if (b && b.d === today() && typeof b.n === 'number') return { d: b.d, n: b.n };
  } catch { /* fall through */ }
  return { d: today(), n: 0 };
}

function spendOmdb(): boolean {
  const b = omdbBudget();
  if (b.n >= OMDB_DAILY_LIMIT) return false;
  b.n++;
  try { localStorage.setItem(OMDB_BUDGET_STORAGE, JSON.stringify(b)); } catch { /* best effort */ }
  return true;
}

function exhaustOmdb(): void {
  try { localStorage.setItem(OMDB_BUDGET_STORAGE, JSON.stringify({ d: today(), n: OMDB_DAILY_LIMIT })); } catch { /* best effort */ }
}

interface OmdbTitle {
  Response?: string; Error?: string; Title?: string; Year?: string; Type?: string; imdbID?: string; imdbRating?: string;
}

async function omdbGet(fetcher: TextFetcher, params: Record<string, string>): Promise<OmdbTitle | null> {
  const key = getOmdbKey();
  if (!key || omdbRefused || !spendOmdb()) return null;
  const body = await getJson<OmdbTitle>(fetcher, `${OMDB}?${qs({ ...params, apikey: key })}`);
  if (body?.Response === 'False') {
    const error = (body.Error ?? '').toLowerCase();
    if (error.indexOf('limit') >= 0) exhaustOmdb();
    else if (error.indexOf('invalid api key') >= 0 || error.indexOf('no api key') >= 0) omdbRefused = true;
    return null;
  }
  return body;
}

function omdbRatingOf(t: OmdbTitle | null, kind: RatingKind): string {
  if (!t || (t.Type ?? '') !== (kind === 'movie' ? 'movie' : 'series')) return '';
  const n = Number(t.imdbRating);
  return n > 0 && n <= 10 ? n.toFixed(1) : '';
}

/** An exact id's rating from OMDb, when the free sources have none yet. */
export async function omdbRatingById(fetcher: TextFetcher, kind: RatingKind, imdbId: string): Promise<string> {
  const t = await omdbGet(fetcher, { i: imdbId });
  return t && normalizeImdbId(t.imdbID) === imdbId ? omdbRatingOf(t, kind) : '';
}

/** OMDb's title lookup, trusted only for the same title in the right year. */
export async function omdbRatingByTitle(
  fetcher: TextFetcher, kind: RatingKind, title: string, year?: number,
): Promise<ImdbRating | null> {
  if (year === undefined) return null;
  const t = await omdbGet(fetcher, { t: title, y: String(year), type: kind === 'movie' ? 'movie' : 'series' });
  if (!t || fold(t.Title ?? '') !== fold(title)) return null;
  const years = (t.Year ?? '').match(/\d{4}/g) ?? [];
  const start = Number(years[0]);
  const end = years[1] ? Number(years[1]) : undefined;
  // A running series ("2018–") has no end year.
  const fits = kind === 'series'
    ? year >= start - 1 && (end === undefined || year <= end + 1)
    : Math.abs(start - year) <= 1;
  const rating = fits ? omdbRatingOf(t, kind) : '';
  const imdbId = normalizeImdbId(t.imdbID);
  return rating && imdbId ? { imdbId, rating } : null;
}

/** Resolves a title to its IMDb id and rating, or null when not matched. */
export async function resolveRating(fetcher: TextFetcher, q: RatingQuery): Promise<ImdbRating | null> {
  // Wikidata and Cinemeta refuse or time out under load: when they do, the
  // other sources still run, and only a title nothing else matched is retried
  // later. IMDb's search is the one source whose failure pauses the queue.
  let degraded = false;
  const soft = async <R>(task: () => Promise<R>, empty: R): Promise<R> => {
    try {
      return await task();
    } catch (err) {
      if (!(err instanceof LookupUnavailable)) throw err;
      degraded = true;
      return empty;
    }
  };
  // `typed`: the id is known to be of the query's kind (from the panel, a typed
  // TMDB mapping or IMDb's search); otherwise Cinemeta must confirm the kind.
  const tryId = async (imdbId: string, typed = true): Promise<ImdbRating | null> => {
    if (!imdbId) return null;
    const current = await datasetRating(fetcher, imdbId);
    if (current && typed) return { imdbId, rating: current };
    const meta = await soft(() => cinemetaMeta(fetcher, q.kind, imdbId), { name: '', rating: '' });
    const rating = (meta.name ? current : '') || meta.rating
      || await soft(() => omdbRatingById(fetcher, q.kind, imdbId), '');
    return rating ? { imdbId, rating } : null;
  };
  const direct = await tryId(normalizeImdbId(q.imdbId));
  if (direct) return direct;
  if (q.tmdbId) {
    const viaTmdb = await tryId(await soft(() => imdbFromTmdb(fetcher, q.kind, q.tmdbId!.trim()), ''));
    if (viaTmdb) return viaTmdb;
  }
  const { title, year: nameYear } = cleanTitle(q.name);
  if (title.length < 2) return null;
  // The year written in the name first: a panel's own year field is
  // sometimes the year the title was added.
  const year = nameYear ?? q.year;
  // The panel's year first, then one written in the name if it differs.
  const years = q.year !== undefined && q.year !== year ? [year, q.year] : [year];
  if (year !== undefined || title.length >= 4) {
    const found = await imdbSuggestions(fetcher, title);
    let s: Suggestion | null = null;
    for (const y of years) s = s ?? pickSuggestion(found, q.kind, title, y);
    // A long local title ("Alpha Bravo Cinayeti"): drop trailing words, keeping
    // only results whose title holds every word left.
    const all = title.split(/\s+/);
    for (let n = all.length - 1; !s && n >= 2; n--) {
      const head = all.slice(0, n).join(' ');
      const need = words(head);
      const list = (await imdbSuggestions(fetcher, head))
        .filter((x) => need.every((w) => fold(x.label).indexOf(w) >= 0));
      s = pickSuggestion(list, q.kind, head, year);
    }
    if (s) {
      const other: RatingKind = q.kind === 'movie' ? 'series' : 'movie';
      const kind = TYPES[q.kind].indexOf(s.type) >= 0 ? q.kind : other;
      const rating = await datasetRating(fetcher, s.imdbId)
        || await soft(() => verifiedRating(fetcher, s!.imdbId, kind, [s!.label, title]), '')
        || await soft(() => omdbRatingById(fetcher, kind, s!.imdbId), '');
      // A known title with no rating yet stays blank rather than guessed elsewhere.
      return rating ? { imdbId: s.imdbId, rating } : null;
    }
  }
  const searches: Array<() => Promise<Candidate[]>> = [
    () => soft(() => cinemetaCandidates(fetcher, q.kind, title), []),
    () => soft(() => searchCandidates(fetcher, title, 'tr'), []),
    () => soft(() => searchCandidates(fetcher, title, 'en'), []),
  ];
  for (const search of searches) {
    const pick = pickCandidate(await search(), title, year);
    // Cinemeta answers only for the right kind, which rejects a film matched as a series.
    const hit = pick ? await tryId(pick.imdbId, false) : null;
    if (hit) return hit;
  }
  const viaOmdb = await soft(() => omdbRatingByTitle(fetcher, q.kind, title, year), null);
  if (viaOmdb) return viaOmdb;
  if (q.detail) {
    let d: RatingDetail | null = null;
    try {
      let detailTimer: ReturnType<typeof setTimeout> | undefined;
      d = await Promise.race([
        q.detail(),
        new Promise<null>((resolve) => { detailTimer = setTimeout(() => resolve(null), DETAIL_TIMEOUT_MS); }),
      ]);
      clearTimeout(detailTimer);
    } catch {
      d = null;
    }
    if (d) {
      const viaId = await tryId(normalizeImdbId(d.imdbId));
      if (viaId) return viaId;
      if (d.tmdbId && d.tmdbId.trim() !== (q.tmdbId ?? '').trim()) {
        const viaTmdb = await tryId(await soft(() => imdbFromTmdb(fetcher, q.kind, d!.tmdbId!.trim()), ''));
        if (viaTmdb) return viaTmdb;
      }
      const original = (d.originalName ?? '').trim();
      if (original && fold(original) !== fold(title)) {
        const viaName = await resolveRating(fetcher, { kind: q.kind, name: original, year: d.year || year });
        if (viaName) return viaName;
      }
    }
  }
  if (degraded) throw new PartialLookup('wikidata');
  return null;
}

// --- Cache and queue --------------------------------------------------------

let cache: Record<string, CacheRecord> | null = null;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
const inFlight: Record<string, true> = {};
const queue: Array<{ key: string; q: RatingQuery; tries?: number; notBefore?: number }> = [];
const RETRY_DELAY_MS = 15000;
let active = 0;
let done = 0;
let failuresInRow = 0;
const OUTAGE_FAILURES = 3;
const runningSince: Record<string, number> = {};
const JOB_TIMEOUT_MS = 45000;
const DETAIL_TIMEOUT_MS = 10000;

/** Diagnostics: the queue as it stands, read from the TV's inspector. */
export function imdbQueueState(): Record<string, unknown> {
  const now = Date.now();
  return {
    active,
    queued: queue.length,
    done,
    pausedForSec: Math.max(0, Math.round((pausedUntil - now) / 1000)),
    backoffSec: Math.round(backoffMs / 1000),
    running: Object.keys(runningSince).map((k) => `${k} ${Math.round((now - runningSince[k]) / 1000)}s`),
    next: queue.slice(0, 5).map((job) => job.key),
    failuresInRow,
    recentErrors: recentErrors.slice(),
  };
}
if (typeof window !== 'undefined') {
  (window as unknown as { __imdbRatings?: () => Record<string, unknown> }).__imdbRatings = imdbQueueState;
}
// After a refused or failed lookup the queue waits, longer each time in a row.
let backoffMs = 0;
let pausedUntil = 0;
let resumeTimer: ReturnType<typeof setTimeout> | null = null;
const listeners: Array<() => void> = [];
let notifyTimer: ReturnType<typeof setTimeout> | null = null;
let fetcher: TextFetcher = (url) => fetchText(url, REQUEST_TIMEOUT_MS);

function load(): Record<string, CacheRecord> {
  if (cache) return cache;
  // Older versions cached misses that the current search can now match.
  try {
    localStorage.removeItem('iptv_imdb_ratings_v1');
    localStorage.removeItem('iptv_imdb_ratings_v2');
    localStorage.removeItem('iptv_imdb_ratings_v3');
    localStorage.removeItem('iptv_imdb_ratings_v4');
  } catch { /* storage unavailable */ }
  try {
    cache = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') as Record<string, CacheRecord>;
  } catch {
    cache = {};
  }
  // Once: misses and failures from before the refusal backoff are looked up
  // again; ratings already found are kept.
  try {
    if (!localStorage.getItem(PURGE_KEY)) {
      for (const k of Object.keys(cache)) if (!cache[k].r) delete cache[k];
      localStorage.setItem(PURGE_KEY, '1');
      scheduleSave();
    }
  } catch { /* storage unavailable */ }
  return cache;
}

function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const c = load();
    const keys = Object.keys(c);
    if (keys.length > MAX_RECORDS) {
      keys.sort((a, b) => c[a].t - c[b].t);
      for (const k of keys.slice(0, keys.length - MAX_RECORDS)) delete c[k];
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(c));
    } catch {
      log.warn('event=imdb.cache_save_failed');
    }
  }, 2000);
}

function notify(): void {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    for (const fn of listeners.slice()) fn();
  }, 400);
}

function fresh(rec: CacheRecord | undefined): boolean {
  if (!rec) return false;
  return Date.now() - rec.t < (rec.r ? HIT_TTL_MS : rec.e ? ERROR_TTL_MS : MISS_TTL_MS);
}

function pump(): void {
  const wait = pausedUntil - Date.now();
  if (wait > 0) {
    if (!resumeTimer) resumeTimer = setTimeout(() => { resumeTimer = null; pump(); }, wait);
    return;
  }
  while (active < MAX_CONCURRENT && queue.length) {
    // A title that just failed waits its turn; the next ready one goes first.
    const now = Date.now();
    const at = queue.findIndex((j) => !j.notBefore || j.notBefore <= now);
    if (at < 0) {
      const soonest = Math.min(...queue.map((j) => j.notBefore ?? now));
      if (!resumeTimer) resumeTimer = setTimeout(() => { resumeTimer = null; pump(); }, Math.max(50, soonest - now));
      return;
    }
    const job = queue.splice(at, 1)[0];
    active++;
    let retry = false;
    const started = Date.now();
    runningSince[job.key] = started;
    // A lookup that never settles must not hold its slot.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PartialLookup('timeout')), JOB_TIMEOUT_MS);
    });
    Promise.race([resolveRating(fetcher, job.q), deadline])
      .then((hit) => {
        backoffMs = 0;
        failuresInRow = 0;
        load()[job.key] = hit ? { i: hit.imdbId, r: hit.rating, t: Date.now() } : { t: Date.now() };
        scheduleSave();
        if (hit) notify();
      })
      .catch((err: unknown) => {
        if (err instanceof PartialLookup) {
          load()[job.key] = { t: Date.now(), e: 1 };
          scheduleSave();
          return;
        }
        // A stray failure only sends its title to the back of the queue; several
        // in a row mean an outage, which pauses lookups (growing once per outage).
        failuresInRow++;
        if (failuresInRow >= OUTAGE_FAILURES && Date.now() >= pausedUntil) {
          backoffMs = Math.min(backoffMs ? backoffMs * 2 : BACKOFF_START_MS, BACKOFF_MAX_MS);
          pausedUntil = Date.now() + backoffMs;
        }
        job.tries = (job.tries ?? 0) + 1;
        if (job.tries < MAX_ATTEMPTS) {
          retry = true;
          job.notBefore = Date.now() + RETRY_DELAY_MS;
          queue.push(job);
          return;
        }
        log.warn('event=imdb.lookup_unavailable attempts=' + String(job.tries));
        load()[job.key] = { t: Date.now(), e: 1 };
        scheduleSave();
      })
      .then(() => undefined, () => undefined)
      .then(() => {
        clearTimeout(timer);
        delete runningSince[job.key];
        if (!retry) delete inFlight[job.key];
        active--;
        done++;
        pump();
      });
  }
}

// A title matched before is re-read by its IMDb id, skipping the search.
function refreshQuery(q: RatingQuery, rec: CacheRecord | undefined): RatingQuery {
  return rec?.i && !q.imdbId ? { ...q, imdbId: rec.i } : q;
}

/** The cached rating, queuing a lookup when there is none yet. */
export function imdbRatingFor(q: RatingQuery): string {
  const ready = preparedRating(q);
  if (ready || preparedOwns(q)) return ready;
  if (!q.name && !q.imdbId) return '';
  const key = cacheKey(q);
  const rec = load()[key];
  if (fresh(rec)) return rec!.r ?? '';
  if (preparedPending(q)) return rec?.r ?? '';
  // Newest requests first: those are the tiles on screen. A title already
  // waiting behind a category prefetch moves to the front.
  if (inFlight[key]) {
    const at = queue.findIndex((job) => job.key === key);
    if (at >= 0) {
      const job = queue.splice(at, 1)[0];
      // The tile's query may carry what a prefetch left out (its detail record).
      job.q = refreshQuery(q, rec);
      queue.unshift(job);
    }
    return rec?.r ?? '';
  }
  inFlight[key] = true;
  queue.unshift({ key, q: refreshQuery(q, rec) });
  if (queue.length > MAX_QUEUE) {
    for (const dropped of queue.splice(MAX_QUEUE)) delete inFlight[dropped.key];
  }
  pump();
  return rec?.r ?? '';
}

/**
 * A detail screen's rating, from ids its detail record carries. Once found it
 * is also kept under the tile's query, so the title's tile shows it too.
 */
export function detailImdbRating(detail: RatingQuery, tile: RatingQuery): string {
  if (preparedOwns(tile)) return preparedRating(tile);
  const rating = imdbRatingFor(detail);
  if (rating) {
    const c = load();
    const key = cacheKey(tile);
    if (key !== cacheKey(detail) && c[key]?.r !== rating) {
      const rec = c[cacheKey(detail)];
      c[key] = { i: rec?.i, r: rating, t: Date.now() };
      scheduleSave();
      notify();
    }
  }
  return rating;
}

/** The cached rating only, without queuing a lookup. */
export function cachedImdbRating(q: RatingQuery): string {
  const ready = preparedRating(q);
  if (ready || preparedOwns(q)) return ready;
  if (!q.name && !q.imdbId) return '';
  return load()[cacheKey(q)]?.r ?? '';
}

/** Queues lookups behind the on-screen ones, as room allows; returns how many are pending. */
export function prefetchImdbRatings(qs: RatingQuery[]): number {
  const c = load();
  let pending = 0;
  for (const q of qs) {
    if (!q.name && !q.imdbId) continue;
    if (preparedRating(q) || preparedPending(q) || preparedOwns(q)) continue;
    const key = cacheKey(q);
    if (fresh(c[key])) continue;
    pending++;
    if (inFlight[key] || queue.length >= MAX_QUEUE) continue;
    inFlight[key] = true;
    // A prefetch never asks the panel for detail records; a tile on screen may.
    const bare: RatingQuery = { ...q };
    delete bare.detail;
    queue.push({ key, q: refreshQuery(bare, c[key]) });
  }
  pump();
  return pending;
}

/** The query a catalog item's tile uses, so sorting reads the same cache entry. */
export function catalogRatingQuery(
  kind: 'vod' | 'series',
  item: { name: string; year?: number; tmdbId?: string; streamId?: string; seriesId?: string },
): RatingQuery {
  const id = kind === 'vod' ? item.streamId : item.seriesId;
  const q: RatingQuery = { kind: kind === 'vod' ? 'movie' : 'series', name: item.name, year: item.year, tmdbId: item.tmdbId };
  if (id) q.ref = `${kind === 'vod' ? 'v' : 's'}:${id}`;
  return q;
}

export function onImdbRatings(fn: () => void): () => void {
  listeners.push(fn);
  return () => {
    const i = listeners.indexOf(fn);
    if (i >= 0) listeners.splice(i, 1);
  };
}

/** Test seam. */
export function resetImdbRatingsForTest(f: TextFetcher): void {
  cache = {};
  queue.length = 0;
  active = 0;
  done = 0;
  failuresInRow = 0;
  recentErrors.length = 0;
  for (const k of Object.keys(runningSince)) delete runningSince[k];
  backoffMs = 0;
  pausedUntil = 0;
  omdbKey = null;
  omdbRefused = false;
  datasetUrl = null;
  shards.clear();
  prepared = null;
  preparedAt = 0;
  preparedLoading = false;
  for (const k of Object.keys(inFlight)) delete inFlight[k];
  fetcher = f;
}
