const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ID = 'a'.repeat(32);
const USER = 'b'.repeat(32);
const quietConsole = { log() {}, warn() {}, error() {} };
const plain = value => JSON.parse(JSON.stringify(value));

function loadModule(filename, dependencies) {
  const context = vm.createContext({
    require(name) {
      if (Object.hasOwn(dependencies, name)) return dependencies[name];
      throw new Error(`Unexpected dependency: ${name}`);
    },
    module: { exports: {} },
    console: quietConsole,
    Buffer
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', filename), 'utf8'), context);
  return context.module.exports;
}

function fixture(type) {
  const state = {
    viewCount: 0,
    items: [
      { plexKey: ID, mediaType: type, isWatched: false },
      { plexKey: ID, mediaType: type, isWatched: false },
      { plexKey: ID, mediaType: type === 'movie' ? 'episode' : 'movie', isWatched: false },
      { plexKey: 'other', mediaType: type, isWatched: false }
    ],
    updates: [],
    remote: []
  };
  const prisma = {
    plexEpisode: {
      findUnique: async () => type === 'episode'
        ? { ratingKey: ID, viewCount: state.viewCount, seasonRatingKey: 'season', season: { showRatingKey: 'show' } }
        : null,
      update: async ({ data }) => { state.viewCount = data.viewCount; }
    },
    plexMovie: {
      findUnique: async () => type === 'movie' ? { ratingKey: ID } : null,
      update: async ({ data }) => { state.viewCount = data.viewCount; }
    },
    plexSeason: { update: async () => {} },
    plexTVShow: { update: async () => {} },
    customOrderItem: {
      updateMany: async ({ where, data }) => {
        state.updates.push(plain({ where, data }));
        for (const item of state.items) {
          if (item.plexKey === where.plexKey && item.mediaType === where.mediaType && !item.isWatched) {
            item.isWatched = data.isWatched;
          }
        }
      }
    }
  };
  const jellyfin = {
    isJellyfinId: id => id === ID,
    isConfigured: async () => true,
    markPlayed: async id => state.remote.push(['played', id]),
    markUnplayed: async id => state.remote.push(['unplayed', id])
  };
  const service = loadModule('services/jellyfinWatchState.js', {
    '../prismaClient': prisma,
    './jellyfinService': jellyfin
  });
  return { state, prisma, service };
}

for (const type of ['movie', 'episode']) {
  test(`completed ${type} updates every matching custom-order item immediately and idempotently`, async () => {
    const { state, service } = fixture(type);
    const result = await service.markJellyfinItemWatched(ID);
    assert.equal(result.type, type);
    assert.equal(result.success, true);
    assert.deepEqual(state.items.map(item => item.isWatched), [true, true, false, false]);
    assert.deepEqual(state.updates[0], {
      where: { plexKey: ID, mediaType: type, isWatched: false },
      data: { isWatched: true }
    });
    await service.markJellyfinItemWatched(ID);
    assert.deepEqual(state.items.map(item => item.isWatched), [true, true, false, false]);
  });

  test(`unplaying a ${type} does not reset custom-order progress`, async () => {
    const { state, service } = fixture(type);
    state.items[0].isWatched = true;
    await service.markJellyfinItemWatched(ID, false);
    assert.deepEqual(state.items.map(item => item.isWatched), [true, false, false, false]);
    assert.equal(state.updates.length, 0);
    assert.deepEqual(state.remote, [['unplayed', ID]]);
  });

  test(`${type} completion propagates custom-order update failures and can retry`, async () => {
    const { state, prisma, service } = fixture(type);
    const updateMany = prisma.customOrderItem.updateMany;
    prisma.customOrderItem.updateMany = async () => { throw new Error('database unavailable'); };
    await assert.rejects(service.markJellyfinItemWatched(ID), /database unavailable/);
    assert.deepEqual(state.remote, []);
    prisma.customOrderItem.updateMany = updateMany;
    await service.markJellyfinItemWatched(ID);
    assert.deepEqual(state.items.map(item => item.isWatched), [true, true, false, false]);
  });
}

function webhookFixture(type) {
  const { state, service } = fixture(type);
  const handlers = new Map();
  const calls = [];
  const router = { post: (route, ...callbacks) => handlers.set(route, callbacks.at(-1)) };
  const settings = { selectedPlexUser: 'Old Plex User', jellyfinUserId: USER };
  loadModule('routes/webhooks.js', {
    express: { Router: () => router },
    multer: () => ({ single: () => () => {} }),
    http: { request: () => { throw new Error('Network disabled'); } },
    '../watchLogService': class { async logWatched() {} },
    '../plexDatabaseService': class {
      async getItemMetadata() { return null; }
      async getMovieByRatingKey() { return null; }
      async markEpisodeAsWatched() { calls.push('plex'); }
      async markMovieAsWatched() { calls.push('plex'); }
    },
    '../getNextCustomOrder': {
      markCustomOrderItemAsWatched: async () => {},
      reconcileCustomOrderWatchStateFromPlex: async () => {}
    },
    '../prismaClient': {
      customOrderItem: { findFirst: async () => ({ id: 1, title: 'Title', mediaType: type, isWatched: true }) }
    },
    '../databaseUtils': { getSettings: async () => settings },
    '../services/jellyfinWatchState': service
  });
  const send = async body => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      send(message) { this.body = message; return this; }
    };
    await handlers.get('/jellyfin')({ body, headers: {} }, res);
    return res;
  };
  return { state, service, calls, send };
}

for (const type of ['movie', 'episode']) {
  test(`Jellyfin ${type} completion webhook updates local state and all order items`, async () => {
    const { state, calls, send } = webhookFixture(type);
    const response = await send({
      NotificationType: 'PlaybackStop', PlayedToCompletion: true,
      ItemType: type, ItemId: ID, UserId: USER, Name: 'Title'
    });
    assert.equal(response.statusCode, 200);
    assert.equal(state.viewCount, 1);
    assert.deepEqual(state.items.map(item => item.isWatched), [true, true, false, false]);
    assert.deepEqual(state.remote, []);
    assert.deepEqual(calls, []);
  });

  test(`incomplete ${type} playback and other users do not complete order items`, async () => {
    const { state, send } = webhookFixture(type);
    await send({ NotificationType: 'PlaybackStop', PlayedToCompletion: false, ItemType: type, ItemId: ID, UserId: USER });
    await send({ NotificationType: 'PlaybackStop', PlayedToCompletion: true, ItemType: type, ItemId: ID, UserId: 'c'.repeat(32) });
    assert.deepEqual(state.items.map(item => item.isWatched), [false, false, false, false]);
  });
}

test('Jellyfin webhook returns an error when local completion cannot be saved', async () => {
  const { service, send } = webhookFixture('movie');
  service.updateLocalState = async () => { throw new Error('database unavailable'); };
  const response = await send({
    NotificationType: 'UserDataSaved', Played: true, SaveReason: 'TogglePlayed',
    ItemType: 'movie', ItemId: ID, UserId: USER
  });
  assert.equal(response.statusCode, 500);
});

test('Jellyfin library sync reconciles watched movie and episode items and heals missing keys', async () => {
  const episodeId = 'c'.repeat(32);
  const items = [
    { id: 1, mediaType: 'movie', plexKey: ID, title: 'Movie', isWatched: false },
    { id: 2, mediaType: 'movie', plexKey: ID, title: 'Movie', isWatched: false },
    { id: 3, mediaType: 'episode', plexKey: null, title: 'Episode', seriesTitle: 'Series', seasonNumber: 1, episodeNumber: 2, isWatched: false },
    { id: 4, mediaType: 'episode', plexKey: 'd'.repeat(32), title: 'Unfinished', isWatched: false }
  ];
  const movies = [{ ratingKey: ID, title: 'Movie', viewCount: 1 }];
  const episodes = [
    { ratingKey: episodeId, showTitle: 'Series', seasonIndex: 1, index: 2, viewCount: 1 },
    { ratingKey: 'd'.repeat(32), showTitle: 'Series', seasonIndex: 1, index: 3, viewCount: 0 }
  ];
  const findMedia = rows => async ({ where }) => rows.filter(row =>
    (!where.ratingKey || where.ratingKey.in.includes(row.ratingKey)) &&
    (!where.viewCount || row.viewCount > where.viewCount.gt));
  const prisma = {
    customOrderItem: {
      findMany: async ({ where }) => where.isWatched === false
        ? items.filter(item => !item.isWatched && item.plexKey)
        : items,
      update: async ({ where, data }) => Object.assign(items.find(item => item.id === where.id), data),
      updateMany: async ({ where, data }) => {
        items.filter(item => where.id.in.includes(item.id)).forEach(item => Object.assign(item, data));
      }
    },
    plexMovie: { findMany: findMedia(movies) },
    plexEpisode: { findMany: findMedia(episodes) }
  };
  const jellyfin = { isJellyfinId: id => /^[0-9a-f]{32}$/i.test(id) };
  const { JellyfinSyncService } = loadModule('jellyfinSyncService.js', {
    './prismaClient': prisma,
    './services/jellyfinService': jellyfin
  });
  assert.equal(await new JellyfinSyncService().reconcileCustomOrderWatchStates(), 3);
  assert.deepEqual(items.map(item => item.isWatched), [true, true, true, false]);
  assert.equal(items[2].plexKey, episodeId);
  assert.equal(items[2].sourceProvider, 'jellyfin');
});

test('Jellyfin library sync surfaces reconciliation failures', async () => {
  const prisma = { customOrderItem: { findMany: async () => { throw new Error('database unavailable'); } } };
  const { JellyfinSyncService } = loadModule('jellyfinSyncService.js', {
    './prismaClient': prisma,
    './services/jellyfinService': { isJellyfinId: () => true }
  });
  await assert.rejects(new JellyfinSyncService().reconcileCustomOrderWatchStates(), /database unavailable/);
});
