const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const FIRST = 'a'.repeat(32);
const SECOND = 'b'.repeat(32);
const SHOW = 'c'.repeat(32);
let settings;
let queries;
let movies;
let collections;
let customMovieKeys;
const db = {
  settings: { findUnique: async () => settings },
  plexMovie: { findMany: async ({ where }) => {
    queries.push(where);
    return movies.filter(movie => !movie.removed &&
      (!where.ratingKey || where.ratingKey.in.includes(movie.ratingKey)) &&
      (!where.sectionKey?.notIn || !where.sectionKey.notIn.includes(movie.sectionKey)) &&
      (!where.collections || movie.collections?.includes(where.collections.contains)));
  } },
  plexLibrarySection: {
    findMany: async () => settings.demoMode ? [{ sectionKey: 'library-one' }] : []
  },
  plexTVShow: {
    findMany: async ({ where } = {}) => {
      queries.push(where || {});
      return [{ ratingKey: SHOW, title: 'Series', collections: '["Mixed"]' }];
    }
  },
  plexSeason: { findMany: async () => [{
    index: 1, title: 'Season One', episodes: [{
      ratingKey: 'd'.repeat(32), index: 1, title: 'Episode', viewCount: 0,
      originallyAvailableAt: '2020-01-01'
    }]
  }] },
  mediaCollection: { findMany: async () => collections.filter(collection => !collection.removed) },
  customOrderItem: {
    findFirst: async ({ where }) => customMovieKeys.has(where.plexKey) ? { plexKey: where.plexKey } : null,
    findMany: async () => [...customMovieKeys].map(plexKey => ({ plexKey, mediaType: 'movie' }))
  }
};
db.Settings = db.settings;
const stubs = {
  'prismaClient.js': db,
  'getNextCustomOrder.js': {},
  'services/libraryUpNextService.js': {},
  'services/historyPlusService.js': class {},
  'tvdbCachedService.js': {},
  'utils/seasonArtwork.js': { applySeasonArtwork: async () => {}, applyBackgroundArtwork: async result => result },
  'services/tvdbEpisodeStatusService.js': { applyTvdbEpisodeStatus: async () => {} },
  'services/movieCreditScenesService.js': { applyMovieCreditScenes: async () => {} },
  'utils/collectionArtwork.js': { applyCollectionArtwork: async () => {} }
};
for (const [name, exports] of Object.entries(stubs)) {
  const filename = path.join(__dirname, '..', name);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
const getNextMovie = require('../getNextMovie');
const { resolveUpNext } = require('../services/upNextService');
const PlexDatabaseService = require('../plexDatabaseService');

test.beforeEach(() => {
  settings = { tvGeneralPercent: 0, moviesGeneralPercent: 100, partiallyWatchedCollectionPercent: 0 };
  queries = [];
  customMovieKeys = new Set();
  movies = [
    { ratingKey: FIRST, title: 'First Library Movie', sectionKey: 'library-one', collections: '["Mixed"]', viewCount: 0, originallyAvailableAt: '2000-01-01' },
    { ratingKey: SECOND, title: 'Second Library Movie', sectionKey: 'library-two', collections: null, viewCount: 0 }
  ];
  collections = [{
    id: 1, name: 'Mixed', items: [
      { itemKey: FIRST, itemType: 'movie' }, { itemKey: SHOW, itemType: 'show' }
    ]
  }];
});

async function withRandom(value, action) {
  const original = Math.random;
  Math.random = () => value;
  try { return await action(); } finally { Math.random = original; }
}

test('movie seed in a mixed TV/movie collection is eligible alongside movies without collections', async () => {
  const result = await withRandom(0.1, () => getNextMovie());
  assert.equal(result.ratingKey, FIRST);
  assert.equal(result.type, 'movie');
  assert.equal(result.orderType, 'MOVIES_GENERAL');
  assert.ok(queries.every(query => query.sectionKey === undefined));
});

test('movie weighting reaches a movie in the second library through shared Android/web Up Next', async () => {
  movies[0].viewCount = 1;
  const result = await withRandom(0.9, () => resolveUpNext({}));
  assert.equal(result.ratingKey, SECOND);
  assert.equal(result.type, 'movie');
  assert.equal(result.sectionKey, 'library-two');
  assert.ok(queries.some(query => query.removed === false && query.sectionKey === undefined));
});

test('Demo Mode excludes movies from hidden Jellyfin libraries', async () => {
  settings.demoMode = true;
  const result = await withRandom(0.9, () => getNextMovie());

  assert.equal(result.ratingKey, SECOND);
  assert.ok(queries.some(query => query.sectionKey?.notIn?.includes('library-one')));
});

test('Demo Mode excludes TV shows from hidden Jellyfin libraries', async () => {
  settings.demoMode = true;
  const plexDb = new PlexDatabaseService(db);

  await plexDb.getAllTVShows();

  assert.ok(queries.some(query => query.sectionKey?.notIn?.includes('library-one')));
});

test('100 percent movie weighting selects outside Now Watching even when that collection has movies', async () => {
  settings.collectionName = 'Now Watching';
  movies[0].collections = '["Now Watching"]';
  const result = await withRandom(0.9, () => resolveUpNext({}));
  assert.equal(result.ratingKey, SECOND);
  assert.equal(result.type, 'movie');
  assert.equal(result.sectionKey, 'library-two');
  const initialQuery = queries[0];
  assert.deepEqual(initialQuery, { removed: false });
});

test('watched movies in Now Watching do not hide unplayed movies in other libraries', async () => {
  settings.collectionName = 'Now Watching';
  movies[0].collections = '["Now Watching"]';
  movies[0].viewCount = 1;
  const result = await withRandom(0.9, () => resolveUpNext({}));
  assert.equal(result.ratingKey, SECOND);
  assert.equal(result.type, 'movie');
  assert.deepEqual(queries[0], { removed: false });
});

test('positive fractional movie weights select movies without falling into a zero-weight order type', async () => {
  settings.tvGeneralPercent = 0.25;
  settings.moviesGeneralPercent = 0.75;
  movies[0].viewCount = 1;
  const result = await withRandom(0.5, () => resolveUpNext({}));
  assert.equal(result.ratingKey, SECOND);
  assert.equal(result.type, 'movie');
});

test('100 percent priority picks a partially watched Jellyfin collection rather than a standalone movie', async () => {
  settings.partiallyWatchedCollectionPercent = 100;
  const watchedKey = 'e'.repeat(32);
  movies.push({
    ratingKey: watchedKey, title: 'Watched Collection Movie',
    sectionKey: 'library-one', collections: '["Mixed"]', viewCount: 1
  });
  collections[0].items.push({ itemKey: watchedKey, itemType: 'movie' });
  for (const random of [0.1, 0.9]) {
    const result = await withRandom(random, () => getNextMovie());
    assert.equal(result.ratingKey, FIRST);
    assert.equal(result.type, 'movie');
    assert.equal(result.selectedCollectionName, 'Mixed');
  }
});

test('priority collection chronology can select an earlier TV episode', async () => {
  settings.partiallyWatchedCollectionPercent = 100;
  movies[0].originallyAvailableAt = '2025-01-01';
  const watchedKey = 'e'.repeat(32);
  movies.push({ ratingKey: watchedKey, title: 'Watched', collections: '["Mixed"]', viewCount: 1 });
  collections[0].items.push({ itemKey: watchedKey, itemType: 'movie' });
  const collectionPick = await withRandom(0.1, () => getNextMovie());
  assert.equal(collectionPick.type, 'episode');
  assert.equal(collectionPick.episodeRatingKey, 'd'.repeat(32));
  assert.equal(collectionPick.selectedCollectionName, 'Mixed');
});

test('zero percent priority selects outside partially watched collections', async () => {
  const watchedKey = 'e'.repeat(32);
  movies.push({ ratingKey: watchedKey, title: 'Watched', collections: '["Mixed"]', viewCount: 1 });
  collections[0].items.push({ itemKey: watchedKey, itemType: 'movie' });
  for (const random of [0.1, 0.9]) {
    const result = await withRandom(random, () => getNextMovie());
    assert.equal(result.ratingKey, SECOND);
  }
});

test('priority threshold uses the configured percentage', async () => {
  settings.partiallyWatchedCollectionPercent = 75;
  const watchedKey = 'e'.repeat(32);
  movies.push({ ratingKey: watchedKey, title: 'Watched', collections: '["Mixed"]', viewCount: 1 });
  collections[0].items.push({ itemKey: watchedKey, itemType: 'movie' });
  assert.equal((await withRandom(0.74, () => getNextMovie())).ratingKey, FIRST);
  assert.equal((await withRandom(0.75, () => getNextMovie())).ratingKey, SECOND);
});

test('shared Android and web Up Next honors Jellyfin collection priority', async () => {
  settings.partiallyWatchedCollectionPercent = 100;
  const watchedKey = 'e'.repeat(32);
  movies.push({ ratingKey: watchedKey, title: 'Watched', collections: '["Mixed"]', viewCount: 1 });
  collections[0].items.push({ itemKey: watchedKey, itemType: 'movie' });
  const result = await withRandom(0.9, () => resolveUpNext({}));
  assert.equal(result.ratingKey, FIRST);
  assert.equal(result.type, 'movie');
});

test('watched custom-order movies establish priority without making excluded movies playable', async () => {
  settings.partiallyWatchedCollectionPercent = 100;
  const watchedKey = 'e'.repeat(32);
  const excludedKey = 'f'.repeat(32);
  movies.push(
    { ratingKey: watchedKey, title: 'Watched', collections: '["Mixed"]', viewCount: 1 },
    { ratingKey: excludedKey, title: 'Excluded', collections: '["Mixed"]', viewCount: 0, originallyAvailableAt: '1900-01-01' }
  );
  collections[0].items.push(
    { itemKey: watchedKey, itemType: 'movie' },
    { itemKey: excludedKey, itemType: 'movie' }
  );
  customMovieKeys.add(watchedKey);
  customMovieKeys.add(excludedKey);
  const result = await withRandom(0.9, () => getNextMovie());
  assert.equal(result.ratingKey, FIRST);
  assert.equal(result.selectedCollectionName, 'Mixed');
  assert.equal(result.eligibleMovieKeys, undefined);
});

test('fully watched movie libraries return no content instead of using watched movies as seeds', async () => {
  movies.forEach(movie => { movie.viewCount = 1; });
  const result = await withRandom(0.9, () => getNextMovie());
  assert.equal(result.ratingKey, undefined);
  assert.match(result.message, /No unwatched movies/);
});
