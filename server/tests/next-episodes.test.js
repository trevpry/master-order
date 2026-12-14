const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const prismaPath = path.join(__dirname, '..', 'prismaClient.js');
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: {} };
const { getNextEpisodes } = require('../services/nextEpisodesService');

const SHOW = 'a'.repeat(32);
const NESTED_SHOW = 'b'.repeat(32);
const MOVIE = 'c'.repeat(32);
const NESTED_MOVIE = 'd'.repeat(32);
const HIDDEN_SHOW = 'e'.repeat(32);

function fixture(demoMode = false) {
  const state = {
    settings: { collectionName: 'Now Watching', demoMode },
    collections: [
      {
        id: 1, name: 'Now Watching', items: [
          { itemType: 'show', itemKey: SHOW, sortOrder: 0 },
          { itemType: 'collection', itemKey: 'nested', childCollectionId: 2, sortOrder: 1 },
          { itemType: 'movie', itemKey: MOVIE, sortOrder: 2 }
        ]
      },
      {
        id: 2, name: 'Nested Series', items: [
          { itemType: 'show', itemKey: NESTED_SHOW, sortOrder: 0 },
          { itemType: 'movie', itemKey: NESTED_MOVIE, sortOrder: 1 },
          { itemType: 'collection', itemKey: 'loop', childCollectionId: 1, sortOrder: 2 }
        ]
      }
    ],
    shows: [
      { ratingKey: SHOW, title: 'Direct Series', sectionKey: 'visible', removed: false },
      { ratingKey: NESTED_SHOW, title: 'Nested Series', sectionKey: 'visible', removed: false },
      { ratingKey: HIDDEN_SHOW, title: 'Hidden Series', sectionKey: 'hidden', removed: false }
    ],
    movies: [
      { ratingKey: MOVIE, title: 'Direct Movie', sectionKey: 'visible', viewCount: 0, originallyAvailableAt: '2021-01-01', removed: false },
      { ratingKey: NESTED_MOVIE, title: 'Nested Movie', sectionKey: 'visible', viewCount: 0, originallyAvailableAt: '2000-01-01', removed: false }
    ],
    seasons: [
      { showRatingKey: SHOW, index: 1, episodes: [{ ratingKey: '1'.repeat(32), title: 'Direct Next', index: 1, viewCount: 0, originallyAvailableAt: '2022-01-01' }] },
      { showRatingKey: NESTED_SHOW, index: 1, episodes: [{ ratingKey: '2'.repeat(32), title: 'Nested Next', index: 1, viewCount: 0, originallyAvailableAt: '2023-01-01' }] },
      { showRatingKey: HIDDEN_SHOW, index: 1, episodes: [{ ratingKey: '3'.repeat(32), title: 'Hidden Next', index: 1, viewCount: 0 }] }
    ]
  };
  const matchesLibraryFilter = (row, where) =>
    !where.sectionKey?.notIn?.includes(row.sectionKey);
  const mediaRows = rows => async ({ where }) => rows.filter(row =>
    where.ratingKey.in.includes(row.ratingKey) && !row.removed && matchesLibraryFilter(row, where));
  const db = {
    settings: { findUnique: async () => state.settings },
    plexLibrarySection: { findMany: async () => [{ sectionKey: 'hidden' }] },
    mediaCollection: { findMany: async () => state.collections },
    plexTVShow: { findMany: mediaRows(state.shows) },
    plexMovie: { findMany: mediaRows(state.movies) },
    plexSeason: {
      findMany: async ({ where }) => state.seasons
        .filter(season => season.showRatingKey === where.showRatingKey)
    }
  };
  const historyPlusService = {
    getNextUnreviewedEvent: async () => ({ id: 7, title: 'History event' }),
    getRandomContentFromEvent: async () => ({
      type: 'video',
      title: 'History video',
      content: { id: 99, url: 'https://example.test/video' },
      eventId: 7,
      eventTitle: 'History event'
    })
  };
  return { db, historyPlusService, state };
}

test('returns one next item per direct series, nested collection, and movie, followed by History Plus', async () => {
  const { db, historyPlusService } = fixture();
  const result = await getNextEpisodes({ prisma: db, historyPlusService });

  assert.equal(result.collectionName, 'Now Watching');
  assert.deepEqual(result.items.map(item => item.title), [
    'Direct Next',
    'Nested Movie',
    'Direct Movie',
    'History video'
  ]);
  assert.equal(result.items[0].name, 'Direct Series');
  assert.equal(result.items[0].mediaType, 'episode');
  assert.equal(result.items[1].name, 'Nested Series');
  assert.equal(result.items[3].mediaType, 'webvideo');
  assert.equal(result.items[3].webUrl, 'https://example.test/video');
});

test('omits series and movies from hidden libraries in Demo Mode', async () => {
  const { db, historyPlusService } = fixture(true);
  db.mediaCollection.findMany = async () => [{
    id: 1,
    name: 'Now Watching',
    items: [{ itemType: 'show', itemKey: HIDDEN_SHOW, sortOrder: 0 }]
  }];
  const result = await getNextEpisodes({ prisma: db, historyPlusService });
  assert.deepEqual(result.items.map(item => item.title), ['History video']);
});

test('a nested collection does not traverse back into its parent collection', async () => {
  const { db, historyPlusService, state } = fixture();
  state.movies.find(movie => movie.ratingKey === NESTED_MOVIE).viewCount = 1;
  const result = await getNextEpisodes({ prisma: db, historyPlusService });
  assert.equal(result.items[1].title, 'Nested Next');
  assert.equal(result.items[1].name, 'Nested Series');
});

test('returns History Plus even when no configured collection is available', async () => {
  const { db, historyPlusService } = fixture();
  db.settings.findUnique = async () => ({ collectionName: '', demoMode: false });
  const result = await getNextEpisodes({ prisma: db, historyPlusService });
  assert.equal(result.collectionName, null);
  assert.deepEqual(result.items.map(item => item.title), ['History video']);
});
