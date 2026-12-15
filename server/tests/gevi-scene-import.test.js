const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const GeviScraperService = require('../services/geviScraperService');
const { annotatePerformerImports, importScenePerformers, createMissingPerformers, resolvePerformerChoices, addSceneUrl } = require('../services/geviSceneImportService');

const sceneUrlPrisma = scene => {
  const updates = [];
  return {
    updates,
    stashScene: {
      findUnique: async () => scene,
      update: async ({ data }) => updates.push(data)
    }
  };
};

const sceneUrlStash = urls => {
  const mutations = [];
  return {
    mutations,
    makeGraphQLRequest: async (query, variables) => {
      if (query.includes('findScene')) return { findScene: { urls } };
      mutations.push(variables.input);
      return { sceneUpdate: { id: variables.input.id } };
    }
  };
};

test('addSceneUrl appends the GEVI scene URL locally and in Stash, keeping existing URLs', async () => {
  const prisma = sceneUrlPrisma({ url: null, episodeUrls: JSON.stringify(['https://aebn/x']) });
  const stash = sceneUrlStash(['https://aebn/x']);
  const added = await addSceneUrl({ prisma, syncService: stash, sceneId: '5', url: 'https://gevi/episode/1' });
  assert.strictEqual(added, true);
  assert.deepStrictEqual(prisma.updates, [{ episodeUrls: JSON.stringify(['https://aebn/x', 'https://gevi/episode/1']) }]);
  assert.deepStrictEqual(stash.mutations, [{ id: '5', urls: ['https://aebn/x', 'https://gevi/episode/1'] }]);
});

test('addSceneUrl does nothing when the scene already has the URL', async () => {
  const prisma = sceneUrlPrisma({ url: null, episodeUrls: JSON.stringify([{ url: 'https://gevi/episode/1' }]) });
  const stash = sceneUrlStash(['https://gevi/episode/1']);
  const added = await addSceneUrl({ prisma, syncService: stash, sceneId: '5', url: 'https://gevi/episode/1' });
  assert.strictEqual(added, false);
  assert.deepStrictEqual(prisma.updates, []);
  assert.deepStrictEqual(stash.mutations, []);
});

const quietly = async fn => {
  const originalLog = console.log;
  console.log = () => {};
  try {
    return await fn();
  } finally {
    console.log = originalLog;
  }
};

test('movie/group scraping appends linked GEVI scene URLs locally and in Stash without replacing existing URLs', async () => {
  const service = new GeviScraperService();
  service.client.get = async () => ({
    data: `
      <section id="data"><section><h1>Movie</h1></section></section>
      <div id="scenes">
        <div class="scene">
          <div><span class="text-yellow-200">Scene 1:</span></div>
          <div class="sceneText">Scene details</div>
          <a href="/episode/123">Scene page</a>
        </div>
      </div>
    `
  });
  const geviUrl = 'https://gayeroticvideoindex.com/episode/123';
  const scene = {
    id: 's1',
    title: 'Scene',
    details: 'Existing details',
    performers: [],
    url: 'https://existing/main',
    episodeUrls: JSON.stringify([{ url: 'https://existing/episode' }])
  };
  let stashUrls = ['https://stash-only/episode'];
  const syncService = {
    makeGraphQLRequest: async (query, variables) => {
      if (query.includes('findScene')) return { findScene: { urls: [...stashUrls] } };
      if (variables.input.urls) stashUrls = variables.input.urls;
      return { sceneUpdate: { id: scene.id, urls: stashUrls } };
    }
  };
  const prisma = {
    stashGroupScene: {
      findMany: async () => [{ groupId: 'group', sceneIndex: 1, scene }],
      update: async () => {}
    },
    stashScene: {
      findUnique: async () => scene,
      update: async ({ data }) => Object.assign(scene, data)
    }
  };
  let handler;
  const source = fs.readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const context = vm.createContext({
    router: { post: (route, callback) => { handler = callback; } },
    asyncHandler: callback => callback,
    console: { log() {}, warn() {}, error() {} },
    prisma,
    geviScraper: service,
    geviSceneImport: require('../services/geviSceneImportService'),
    getScraperRegistry: async () => ({ getScraperForUrl: () => null }),
    getActiveSyncService: () => syncService,
    sendSuccess: (res, data) => { res.data = data; },
    sendServerError: (res, message) => { throw new Error(message); },
    sendBadRequest: (res, message) => { throw new Error(message); }
  });
  vm.runInContext(source.slice(
    source.indexOf('// POST /api/stash/gevi/movie -'),
    source.indexOf('// POST /api/stash/compilations/create -')
  ), context);

  const response = {};
  const request = { body: { url: 'https://gayeroticvideoindex.com/video/1', groupId: 'group' } };
  await quietly(() => handler(request, response));

  assert.strictEqual(response.data.matchedScenes[0].episodeUrl, geviUrl);
  assert.deepStrictEqual(JSON.parse(scene.episodeUrls), [{ url: 'https://existing/episode' }, geviUrl]);
  assert.deepStrictEqual(stashUrls, ['https://stash-only/episode', scene.url, geviUrl]);
  assert.strictEqual(scene.details, 'Existing details');

  await quietly(() => handler(request, response));
  assert.deepStrictEqual(JSON.parse(scene.episodeUrls), [{ url: 'https://existing/episode' }, geviUrl]);
  assert.deepStrictEqual(stashUrls, ['https://stash-only/episode', scene.url, geviUrl]);
});

test('scenes without performers are matched to GEVI scenes by scene number', async () => {
  const service = new GeviScraperService();
  const movieScenes = [
    { sceneNumber: 1, details: 'One', performers: [{ name: 'Al', actionCode: 'T' }] },
    { sceneNumber: 2, details: 'Two', performers: [{ name: 'Bo', actionCode: 'B' }, { name: 'Cy', actionCode: 'T' }] }
  ];
  const dbScenes = [
    { id: 's2', title: 'clip', performers: [], groups: [{ sceneIndex: 2 }] },
    { id: 's1', title: 'clip', performers: [], groups: [{ sceneIndex: 1 }] }
  ];
  const matches = await quietly(() => service.matchMovieScenes(movieScenes, dbScenes));
  const byId = Object.fromEntries(matches.map(m => [m.sceneId, m]));
  assert.strictEqual(byId.s1.sceneNumber, 1);
  assert.strictEqual(byId.s2.sceneNumber, 2);
  assert.strictEqual(byId.s2.details, 'Two');
  assert.strictEqual(byId.s2.matchMethod, 'position');
});

function groupCreationFixture({ movies = [], selectedResults = [], movieResponse, sourceUrl, scrapedUrl } = {}) {
  const calls = [], errors = [], successes = [];
  let state = { sourceUrl, scraped: { movies, url: scrapedUrl }, matched: { groups: [], studio: null }, unmatched: { groups: [{ name: 'Movie' }] }, selectedResults };
  let creating = new Set();
  const context = vm.createContext({
    config: { apiBaseUrl: 'https://api.example.test' },
    scrapeData: state,
    setCreatingGroups: update => { creating = update(creating); },
    setScrapeData: update => { state = update(state); },
    toast: { success: message => successes.push(message), error: message => errors.push(message) },
    alert: message => errors.push(message),
    console: { log() {}, warn() {}, error() {} },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({ url, body });
      if (url.endsWith('/api/stash/gevi/movie')) {
        assert.strictEqual(url, 'https://api.example.test/api/stash/gevi/movie');
        return movieResponse || { ok: true, status: 200, json: async () => ({
          success: true, data: { movie: { name: 'Movie', url: body.url, duration: 5400 } }
        }) };
      }
      assert.strictEqual(url, 'https://api.example.test/api/stash/groups/create');
      return { ok: true, json: async () => ({ success: true, data: { group: { id: 'group-new', name: body.name } } }) };
    }
  });
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'stash', 'SceneDetail.jsx'), 'utf8');
  vm.runInContext(source.slice(
    source.indexOf('  const handleCreateGroup = async'),
    source.indexOf('  const handleRemovePerformer = async')
  ) + '\nglobalThis.createGroup = handleCreateGroup;', context);
  return { calls, errors, successes, create: group => context.createGroup(group), state: () => state, creating: () => creating };
}

test('Create Group reuses scraped movie details and URL instead of refetching them', async () => {
  const movieUrl = 'https://gayeroticvideoindex.com/video/61557';
  const fixture = groupCreationFixture({ movies: [{
    name: 'Movie', url: movieUrl, front_image: 'https://images.example/front.jpg',
    back_image: 'https://images.example/back.jpg', date: '2018-01-01', duration: 7680, synopsis: 'Movie synopsis'
  }] });
  await fixture.create({ name: 'Movie' });
  assert.deepStrictEqual(fixture.errors, []);
  assert.strictEqual(fixture.calls.length, 1);
  const payload = fixture.calls[0].body;
  assert.strictEqual(payload.url, movieUrl);
  assert.strictEqual(payload.geviUrl, movieUrl);
  assert.strictEqual(payload.duration, 128);
  assert.strictEqual(payload.front_image, 'https://images.example/front.jpg');
  assert.strictEqual(payload.back_image, 'https://images.example/back.jpg');
  assert.strictEqual(payload.synopsis, 'Movie synopsis');
  assert.strictEqual(fixture.state().matched.groups[0].id, 'group-new');
  assert.strictEqual(fixture.state().unmatched.groups.length, 0);
  assert.strictEqual(fixture.creating().size, 0);
});

test('Create Group uses the selected source movie rather than another source with the same title', async () => {
  const fixture = groupCreationFixture({
    movies: [{ name: 'Movie', url: 'https://other.example/movie', synopsis: 'Wrong source' }],
    selectedResults: [{ sourceKey: 'gevi', scraped: { movies: [{
      name: 'Movie', url: 'https://gayeroticvideoindex.com/video/61557', synopsis: 'Selected source'
    }] } }]
  });
  await fixture.create({ name: 'Movie', sourceKey: 'gevi' });
  assert.deepStrictEqual(fixture.errors, []);
  assert.strictEqual(fixture.calls[0].body.synopsis, 'Selected source');
  assert.strictEqual(fixture.state().selectedResults[0].matched.groups[0].id, 'group-new');
});

test('Create Group fetches name/URL-only results through the configured API before creating', async () => {
  const fixture = groupCreationFixture();
  const movieUrl = 'https://gayeroticvideoindex.com/video/61557';
  await fixture.create({ name: 'Movie', url: movieUrl });
  assert.deepStrictEqual(fixture.errors, []);
  assert.strictEqual(fixture.calls.length, 2);
  assert.strictEqual(fixture.calls[0].body.url, movieUrl);
  assert.strictEqual(fixture.calls[1].body.geviUrl, movieUrl);
  assert.strictEqual(fixture.calls[1].body.duration, 90);
  assert.strictEqual(fixture.successes.length, 1);
});

test('Create Group uses the original GEVI video URL when the group has no movie URL', async () => {
  const movieUrl = 'https://gayeroticvideoindex.com/video/19499';
  for (const source of [{ sourceUrl: movieUrl }, { scrapedUrl: movieUrl }]) {
    const fixture = groupCreationFixture(source);
    await fixture.create({ name: 'Uncut Centerfolds' });
    assert.deepStrictEqual(fixture.errors, []);
    assert.strictEqual(fixture.calls[0].body.url, movieUrl);
    assert.strictEqual(fixture.calls[1].body.url, movieUrl);
    assert.strictEqual(fixture.calls[1].body.geviUrl, movieUrl);
    assert.strictEqual(fixture.state().matched.groups[0].id, 'group-new');
  }
});

test('multi-source group review retains the source key when the group has no URL', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'stash', 'components', 'ScrapeAllReviewModal.jsx'), 'utf8');
  const entries = vm.runInNewContext(source.slice(
    source.indexOf('  const getGroupReviewEntries = () =>'),
    source.indexOf('  const normalizeGroupName =')
  ) + '\ngetGroupReviewEntries();', {
    isMultiSourceReview: true,
    scrapeData: { selectedResults: [
      { sourceKey: 'gevi', unmatched: { groups: [{ name: 'Uncut Centerfolds' }] } },
      { sourceKey: 'other', unmatched: { groups: [{ name: 'Other Movie' }] } }
    ] },
    resolveDisplayName: entry => typeof entry === 'string' ? entry : entry.name
  });
  assert.deepStrictEqual(JSON.parse(JSON.stringify(entries)).map(({ name, sourceKey }) => ({ name, sourceKey })), [
    { name: 'Uncut Centerfolds', sourceKey: 'gevi' },
    { name: 'Other Movie', sourceKey: 'other' }
  ]);
});

test('Create Group takes the original movie URL from its own selected source and preserves explicit group URLs', async () => {
  const movieUrl = 'https://gayeroticvideoindex.com/video/19499';
  const source = {
    sourceUrl: 'https://gayeroticvideoindex.com/video/61557',
    selectedResults: [
      { sourceKey: 'other', sourceUrl: 'https://gayeroticvideoindex.com/video/61557' },
      { sourceKey: 'gevi', sourceUrl: movieUrl }
    ]
  };
  const fixture = groupCreationFixture(source);
  await fixture.create({ name: 'Uncut Centerfolds', sourceKey: 'gevi' });
  assert.deepStrictEqual(fixture.errors, []);
  assert.strictEqual(fixture.calls[0].body.url, movieUrl);
  assert.strictEqual(fixture.calls[1].body.geviUrl, movieUrl);

  const explicit = groupCreationFixture(source);
  const compilationUrl = 'https://gayeroticvideoindex.com/video/68331';
  await explicit.create({ name: 'Compilation', sourceKey: 'gevi', url: compilationUrl });
  assert.deepStrictEqual(explicit.errors, []);
  assert.strictEqual(explicit.calls[0].body.url, compilationUrl);
});

test('Create Group does not mistake an episode URL or a different website for a GEVI movie URL', async () => {
  for (const sourceUrl of [
    'https://gayeroticvideoindex.com/episode/19499',
    'https://other.example/video/19499',
    'https://gayeroticvideoindex.com.other.example/video/19499'
  ]) {
    const fixture = groupCreationFixture({ sourceUrl });
    await fixture.create({ name: 'Uncut Centerfolds' });
    assert.strictEqual(fixture.calls.length, 0);
    assert.match(fixture.errors[0], /No movie URL/);
  }
});

test('Create Group reports detail failures and missing URLs without creating a partial group', async () => {
  for (const response of [
    { ok: false, status: 502, json: async () => ({ success: false, error: 'GEVI is unavailable' }) },
    { ok: true, status: 200, json: async () => ({ success: false, error: 'Movie was not found' }) },
    { ok: true, status: 200, json: async () => ({ success: true, data: {} }) }
  ]) {
    const fixture = groupCreationFixture({ movieResponse: response });
    await fixture.create({ name: 'Movie', url: 'https://gayeroticvideoindex.com/video/61557' });
    assert.strictEqual(fixture.calls.length, 1);
    assert.strictEqual(fixture.errors.length, 1);
    const result = await response.json();
    assert.ok(fixture.errors[0].includes(result.error || 'Failed to fetch movie details'));
    assert.ok(fixture.errors[0].includes(`HTTP ${response.status}`));
    assert.strictEqual(fixture.successes.length, 0);
    assert.strictEqual(fixture.creating().size, 0);
  }
  const missing = groupCreationFixture();
  await missing.create({ name: 'Movie' });
  assert.strictEqual(missing.calls.length, 0);
  assert.match(missing.errors[0], /No movie URL/);
  assert.strictEqual(missing.creating().size, 0);
});

test('annotatePerformerImports resolves GEVI performers for performer-less scenes only', async () => {
  const matches = [
    {
      sceneId: 'empty',
      performers: [
        { name: 'Bo', actionCode: 'B' },
        { name: 'Cy', actionCode: 'T' },
        { name: 'Unknown', url: 'https://gevi/performer/9' },
        { name: 'unknown', actionCode: 'Bf' }
      ]
    },
    { sceneId: 'full', performers: [{ name: 'Bo', actionCode: 'B' }] }
  ];
  const dbScenes = [
    { id: 'empty', performers: [] },
    { id: 'full', performers: [{ performer: { name: 'Bo' } }] }
  ];
  let lookedUp;
  await annotatePerformerImports(matches, dbScenes, async performers => {
    lookedUp = performers.map(p => p.name);
    return {
      matched: [
        { id: 'p-bo', name: 'Bo Library', originalName: 'Bo' },
        { id: 'p-cy', name: 'Cy', originalName: 'Cy' }
      ]
    };
  });
  assert.deepStrictEqual(lookedUp, ['Bo', 'Cy', 'Unknown']);
  assert.strictEqual(matches[0].importPerformers, true);
  assert.deepStrictEqual(matches[0].performersToImport, [
    { id: 'p-bo', name: 'Bo Library', scrapedName: 'Bo', actionCode: 'B' },
    { id: 'p-cy', name: 'Cy', scrapedName: 'Cy', actionCode: 'T' }
  ]);
  assert.deepStrictEqual(matches[0].performersToCreate, [
    { name: 'Unknown', url: 'https://gevi/performer/9', actionCode: 'Bf', forceNew: true }
  ]);
  assert.deepStrictEqual(matches[0].performerImports.map(e => [e.scrapedName, e.choice.type]), [
    ['Bo', 'library'], ['Cy', 'library'], ['Unknown', 'new']
  ]);
  assert.strictEqual(matches[1].importPerformers, undefined);
});

test('annotatePerformerImports keeps library alternatives so the match can be switched', async () => {
  const matches = [{ sceneId: 'empty', performers: [{ name: 'Max', actionCode: 'T' }] }];
  await annotatePerformerImports(matches, [{ id: 'empty', performers: [] }], async () => ({
    matched: [{
      id: 7, name: 'Max Power', originalName: 'Max', matchedVia: 'name',
      alternatives: [{ id: 8, name: 'Max (II)', disambiguation: 'twink', matchedVia: 'alias', matchedAlias: 'Max' }]
    }]
  }));
  const [entry] = matches[0].performerImports;
  assert.deepStrictEqual(entry.match, { id: '7', name: 'Max Power', disambiguation: null, matchedVia: 'name', matchedAlias: null });
  assert.deepStrictEqual(entry.alternatives, [{ id: '8', name: 'Max (II)', disambiguation: 'twink', matchedVia: 'alias', matchedAlias: 'Max' }]);
  assert.deepStrictEqual(entry.choice, { type: 'library', id: '7', name: 'Max Power' });
});

test('resolvePerformerChoices honors switched, new and skipped performers', () => {
  const resolved = resolvePerformerChoices([
    { scrapedName: 'Max', actionCode: 'T', choice: { type: 'library', id: '8', name: 'Max (II)' } },
    { scrapedName: 'Matched Wrong', url: 'https://gevi/p/1', actionCode: 'B', choice: { type: 'new', name: 'Matched Wrong' } },
    { scrapedName: 'Extra', actionCode: 'Bf', choice: { type: 'skip' } },
    { scrapedName: 'Max alias', actionCode: 'Bf', choice: { type: 'library', id: '8', name: 'Max (II)' } }
  ]);
  assert.deepStrictEqual(resolved.performersToImport, [{ id: '8', name: 'Max (II)', scrapedName: 'Max', actionCode: 'T' }]);
  assert.deepStrictEqual(resolved.performersToCreate, [
    { name: 'Matched Wrong', url: 'https://gevi/p/1', actionCode: 'B', forceNew: true }
  ]);
});

test('createMissingPerformers creates explicitly-new performers even when an alias matches', async () => {
  const prisma = fakePrisma([], [{ id: 'lib-1', name: 'Real Name', alias: 'Stage Name' }]);
  const stash = fakeStash();
  const resolved = await createMissingPerformers({
    prisma,
    syncService: stash,
    performers: [{ name: 'Stage Name', actionCode: 'T', forceNew: true }]
  });
  assert.strictEqual(resolved[0].created, true);
  assert.strictEqual(resolved[0].name, 'Stage Name');
});

const fakePrisma = (existingLinks = [], library = []) => {
  const created = [];
  const upserted = [];
  return {
    created,
    upserted,
    stashScenePerformer: {
      findMany: async () => existingLinks,
      create: async ({ data }) => created.push(data)
    },
    stashPerformer: {
      findMany: async ({ where }) => {
        if (where.id) return where.id.in.filter(id => id !== 'missing').map(id => ({ id }));
        const name = where.OR[0].name.contains.toLowerCase();
        return library.filter(p => p.name.toLowerCase() === name || String(p.alias || '').toLowerCase().includes(name));
      },
      upsert: async args => upserted.push(args)
    }
  };
};

test('importScenePerformers attaches library performers in Stash and locally', async () => {
  const prisma = fakePrisma();
  const calls = [];
  const syncService = { makeGraphQLRequest: async (query, variables) => calls.push(variables) };
  const imported = await importScenePerformers({
    prisma,
    syncService,
    sceneId: 's1',
    performers: [
      { id: 'p1', name: 'A', actionCode: 'T' },
      { id: 'missing', name: 'Gone' },
      { id: 'p1', name: 'A again' }
    ]
  });
  assert.deepStrictEqual(calls, [{ input: { id: 's1', performer_ids: ['p1'] } }]);
  assert.deepStrictEqual(prisma.created, [{ sceneId: 's1', performerId: 'p1' }]);
  assert.deepStrictEqual(imported, [{ id: 'p1', name: 'A', actionCode: 'T', created: false }]);
});

const fakeStash = (stashPerformers = []) => {
  const calls = [];
  let nextId = 100;
  return {
    calls,
    makeGraphQLRequest: async (query, variables) => {
      calls.push({ query, variables });
      if (query.includes('findPerformers')) {
        const name = variables.filter.name.value.toLowerCase();
        return { findPerformers: { performers: stashPerformers.filter(p => p.name.toLowerCase() === name) } };
      }
      if (query.includes('performerCreate')) {
        const { name, urls } = variables.input;
        return { performerCreate: { id: String(nextId++), name, alias_list: [], url: urls[0] || null, urls } };
      }
      return { sceneUpdate: { id: variables.input.id } };
    }
  };
};

test('importScenePerformers creates GEVI performers missing from the library and attaches them', async () => {
  const prisma = fakePrisma();
  const stash = fakeStash();
  const imported = await importScenePerformers({
    prisma,
    syncService: stash,
    sceneId: 's1',
    performers: [{ id: 'p1', name: 'A', actionCode: 'T' }],
    performersToCreate: [{ name: 'New Guy', url: 'https://gevi/performer/5', actionCode: 'B' }]
  });

  const create = stash.calls.find(c => c.query.includes('performerCreate'));
  assert.deepStrictEqual(create.variables.input, {
    name: 'New Guy',
    url: 'https://gevi/performer/5',
    urls: ['https://gevi/performer/5']
  });
  assert.strictEqual(prisma.upserted.length, 1);
  assert.strictEqual(prisma.upserted[0].create.id, '100');
  assert.strictEqual(prisma.upserted[0].create.url, 'https://gevi/performer/5');
  assert.ok(!('image' in prisma.upserted[0].update));

  const sceneUpdate = stash.calls.find(c => c.query.includes('sceneUpdate'));
  assert.deepStrictEqual(sceneUpdate.variables.input, { id: 's1', performer_ids: ['p1', '100'] });
  assert.deepStrictEqual(prisma.created, [
    { sceneId: 's1', performerId: 'p1' },
    { sceneId: 's1', performerId: '100' }
  ]);
  assert.deepStrictEqual(imported.map(p => [p.id, p.actionCode, p.created]), [['p1', 'T', false], ['100', 'B', true]]);
});

test('createMissingPerformers reuses library aliases and existing Stash performers instead of duplicating', async () => {
  const prisma = fakePrisma([], [{ id: 'lib-1', name: 'Real Name', alias: 'Stage Name, Other' }]);
  const stash = fakeStash([{ id: 'st-9', name: 'In Stash', alias_list: [], urls: [] }]);
  const resolved = await createMissingPerformers({
    prisma,
    syncService: stash,
    performers: [{ name: 'Stage Name', actionCode: 'T' }, { name: 'in stash', actionCode: 'B' }]
  });
  assert.deepStrictEqual(resolved, [
    { id: 'lib-1', name: 'Real Name', scrapedName: 'Stage Name', actionCode: 'T', created: false },
    { id: 'st-9', name: 'In Stash', scrapedName: 'in stash', actionCode: 'B', created: false }
  ]);
  assert.ok(!stash.calls.some(c => c.query.includes('performerCreate')));
  assert.strictEqual(prisma.upserted[0].create.id, 'st-9');
});

test('importScenePerformers does not create performers for scenes that gained performers', async () => {
  const prisma = fakePrisma([{ sceneId: 's1', performerId: 'other' }]);
  const stash = fakeStash();
  const imported = await importScenePerformers({
    prisma,
    syncService: stash,
    sceneId: 's1',
    performers: [],
    performersToCreate: [{ name: 'New Guy' }]
  });
  assert.deepStrictEqual(imported, []);
  assert.deepStrictEqual(stash.calls, []);
});

test('importScenePerformers leaves scenes that gained performers untouched', async () => {
  const prisma = fakePrisma([{ sceneId: 's1', performerId: 'other' }]);
  let called = false;
  const imported = await importScenePerformers({
    prisma,
    syncService: { makeGraphQLRequest: async () => { called = true; } },
    sceneId: 's1',
    performers: [{ id: 'p1', name: 'A' }]
  });
  assert.deepStrictEqual(imported, []);
  assert.strictEqual(called, false);
  assert.deepStrictEqual(prisma.created, []);
});
