const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const GeviScraperService = require('../services/geviScraperService');
const StashNativeScraperService = require('../services/scrapers/StashNativeScraperService');

async function scrapePerformer(html) {
  const service = new GeviScraperService();
  service.client.get = async () => ({ data: `<div id="data"><section>${html}</section></div>` });
  const result = await service.scrapePerformer('https://gayeroticvideoindex.com/performer/test');
  assert.equal(result.success, true);
  return result.metadata;
}

test('preserves parentheses in performer names and heading aliases', async () => {
  const metadata = await scrapePerformer(`
    <h1 class="text-yellow-200">John (Smith)</h1>
    <h2>Jack (Jones)</h2>
    <h2>Jack (Jones)</h2>
  `);

  assert.equal(metadata.name, 'John (Smith)');
  assert.equal(metadata.disambiguation, 'Smith');
  assert.equal(metadata.aliases, 'Jack (Jones), John (Smith)');
  assert.ok(!metadata.aliases.includes('John (Smith) (Smith)'));
});

test('includes Also modeled as credits and preserves parentheses outside linked names', async () => {
  const metadata = await scrapePerformer(`
    <h1 class="text-yellow-200">John</h1>
    <h2>Jack (Jones)</h2>
    <div>Also modeled as:</div>
    <div><a href="/performer/other">Jack</a> (Jones)<br>
      <span>Jim (Brown)</span><br>James, Johnny (Doe)</div>
  `);

  assert.equal(metadata.aliases, 'Jack (Jones), Jim (Brown), James, Johnny (Doe)');
});

test('reads modeled-as list credits without treating their heading as an alias', async () => {
  const metadata = await scrapePerformer(`
    <h1 class="text-yellow-200">John</h1>
    <h2>Also modeled as</h2>
    <div><ul><li>Jack (Jones)</li><li>Jim (Brown)</li></ul></div>
  `);

  assert.equal(metadata.aliases, 'Jack (Jones), Jim (Brown)');
});

test('leaves aliases absent when no aliases or modeling credits are listed', async () => {
  const metadata = await scrapePerformer('<h1 class="text-yellow-200">John</h1>');

  assert.equal(metadata.name, 'John');
  assert.equal(metadata.aliases, undefined);
  assert.equal(metadata.disambiguation, undefined);
});

test('native scraper normalization preserves performer profile URLs', async () => {
  const url = 'https://gayeroticvideoindex.com/performer/26240';
  const scraper = new StashNativeScraperService({
    scrapeURL: async () => ({ performers: [{ name: 'Diego Sanchez (eu)', url }] })
  }, 'gevi', 'GEVI');
  const result = await scraper.scrape('https://gayeroticvideoindex.com/video/19499');
  assert.equal(result.success, true);
  assert.deepEqual(result.scraped.performers, [{ name: 'Diego Sanchez (eu)', url }]);
});

test('fills missing GEVI profile URLs from named movie links without overwriting existing URLs', async () => {
  const service = new GeviScraperService();
  service.client.get = async () => ({ data: `
    <a href="performer/26240"><span>Diego Sanchez (eu)</span></a>
    <a href="/performer/7572">Enrico Benetti</a>
    <a href="https://gayeroticvideoindex.com/performer/8379">Fred Goldsmith</a>
    <a href="performer/26240"><img alt="Portrait"></a>
  ` });
  const result = await service.addPerformerProfileUrls([
    { name: ' Diego  Sanchez (eu) ', actionCode: 'T' },
    'Enrico Benetti',
    { name: 'Fred Goldsmith', url: 'https://existing.example/profile' }
  ], 'https://gayeroticvideoindex.com/video/19499');
  assert.equal(result[0].url, 'https://gayeroticvideoindex.com/performer/26240');
  assert.equal(result[0].actionCode, 'T');
  assert.equal(result[1].url, 'https://gayeroticvideoindex.com/performer/7572');
  assert.equal(result[2].url, 'https://existing.example/profile');
  service.client.get = async () => assert.fail('No download is needed');
  assert.equal(await service.addPerformerProfileUrls(result, 'https://gayeroticvideoindex.com/video/19499'), result);
  const otherSource = [{ name: 'Performer' }];
  assert.equal(await service.addPerformerProfileUrls(otherSource, 'https://other.example/video/1'), otherSource);
});

test('missing, ambiguous and unavailable GEVI performer links are reported instead of guessed', async () => {
  const service = new GeviScraperService();
  for (const html of ['', '<a href="performer/1">Performer</a><a href="performer/2">Performer</a>']) {
    service.client.get = async () => ({ data: html });
    await assert.rejects(service.addPerformerProfileUrls([{ name: 'Performer' }],
      'https://gayeroticvideoindex.com/video/19499'), /Could not resolve a unique GEVI profile URL/);
  }
  service.client.get = async () => { throw new Error('GEVI unavailable'); };
  await assert.rejects(service.addPerformerProfileUrls([{ name: 'Performer' }],
    'https://gayeroticvideoindex.com/video/19499'), /GEVI unavailable/);
});

test('GEVI movie scrape keeps profile links through matching and Add as new creation with multiple sources', async () => {
  const movieUrl = 'https://gayeroticvideoindex.com/video/19499';
  const profileUrl = 'https://gayeroticvideoindex.com/performer/26240';
  const service = new GeviScraperService();
  service.client.get = async () => ({ data: '<a href="performer/26240">Diego Sanchez (eu)</a>' });
  const scraper = new StashNativeScraperService({
    scrapeURL: async () => ({ title: 'Uncut Centerfolds', url: movieUrl, performers: [{ name: 'Diego Sanchez (eu)' }] })
  }, 'gevi', 'GEVI');
  scraper.supportedUrls = ['gayeroticvideoindex.com/video/'];
  let handler, scrapeResult;
  const routeSource = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const routeContext = vm.createContext({
    router: { post: (route, callback) => { handler = callback; } },
    asyncHandler: callback => callback,
    prisma: {
      stashScene: { findUnique: async () => ({ performers: [] }) },
      stashPerformer: { findMany: async () => [] }
    },
    geviScraper: service,
    getScraperRegistry: async () => ({ getScraperForUrl: () => scraper }),
    console: { log() {}, warn() {}, error() {} },
    sendSuccess: (res, data) => { scrapeResult = data; },
    sendBadRequest: (res, error) => assert.fail(error),
    sendServerError: (res, error) => assert.fail(error)
  });
  vm.runInContext(routeSource.slice(
    routeSource.indexOf('// POST /api/stash/scenes/:id/scrape-generic -'),
    routeSource.indexOf('// POST /api/stash/scenes/:id/search-yaml -')
  ), routeContext);
  await handler({ params: { id: 'scene-1' }, body: { url: movieUrl } }, {});
  assert.equal(scrapeResult.scraped.performers[0].url, profileUrl);
  assert.equal(scrapeResult.unmatched.performers[0].url, profileUrl);

  const { pathToFileURL } = require('node:url');
  const clientPath = path.join(__dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'stash');
  const { buildSelectedPerformersForApply } = await import(pathToFileURL(path.join(clientPath, 'utils', 'scrapeReviewSelectionUtils.mjs')).href);
  let created, assigned;
  const context = vm.createContext({
    id: 'scene-1', config: { apiBaseUrl: '' }, data: {},
    scrapeData: { ...scrapeResult, selectedResults: [{ scraped: { performers: [{ name: 'Diego Sanchez (eu)' }] } }] },
    reviewPerformerSelections: { 'diego sanchez (eu)': '__ADD_NEW__' },
    fieldSelections: {}, reviewGroupSelections: {}, buildSelectedPerformersForApply,
    setShowScrapeReviewModal() {},
    console: { log() {}, warn() {}, error() {} }, alert: message => assert.fail(message),
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      if (url === '/api/stash/performers/create') {
        created = body;
        return { ok: true, json: async () => ({ success: true, data: { performer: { id: 'new-performer' } } }) };
      }
      assert.equal(url, '/api/stash/scenes/scene-1');
      assigned = body;
      return { ok: true, json: async () => ({ success: true }) };
    }
  });
  const source = readFileSync(path.join(clientPath, 'SceneDetail.jsx'), 'utf8');
  await vm.runInContext(source.slice(
    source.indexOf('  const handleAcceptScrape = async'),
    source.indexOf('  const handleApplyAndNext = async')
  ) + '\nhandleAcceptScrape({ onSuccess: async () => {} });', context);
  assert.equal(created.url, profileUrl);
  assert.deepEqual(assigned.performerIds, ['new-performer']);
});

test('performer creation saves the GEVI profile URL locally, including modern Stash URL-list responses', async t => {
  const geviUrl = 'https://gayeroticvideoindex.com/performer/12345';
  const otherUrl = 'https://example.test/performer';
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const routeSource = source.slice(
    source.indexOf('// POST /api/stash/performers/create -'),
    source.indexOf('// POST /api/stash/studios/create -')
  );
  const helperSource = source.slice(
    source.indexOf('// Collects the performer\'s URLs'),
    source.indexOf('// Finds YAML scrapers relevant to a performer')
  );

  for (const scenario of [
    { name: 'URL list only', url: null, urls: [geviUrl, otherUrl], expected: [geviUrl, otherUrl] },
    { name: 'legacy scalar and duplicate URL list', url: geviUrl, urls: [geviUrl], expected: [geviUrl] },
    { name: 'legacy scalar only', url: geviUrl, expected: [geviUrl] },
    { name: 'no scraped URL', url: null, urls: [], expected: [] }
  ]) {
    await t.test(scenario.name, async () => {
      let handler, mutation, response, stored;
      const requestedUrl = scenario.expected.length ? geviUrl : null;
      const syncService = {
        ensureConfigLoaded: async () => {},
        makeGraphQLRequest: async (query, variables) => {
          assert.match(query, /mutation PerformerCreate/);
          mutation = variables.input;
          return { performerCreate: { id: 'new-performer', name: 'New Performer', url: scenario.url, urls: scenario.urls } };
        }
      };
      const context = {
        router: { post: (route, callback) => { handler = callback; } },
        asyncHandler: callback => callback,
        validateRequiredFieldsDirect: body => assert.ok(body.name),
        stashSyncService: syncService, getActiveSyncService: () => syncService,
        prisma: { stashPerformer: {
          create: async ({ data }) => { stored = { ...data }; return { ...stored }; },
          findUnique: async () => ({ ...stored })
        } },
        sendSuccess: (res, data) => { response = data; },
        sendServerError: (res, error) => assert.fail(error),
        console: { log() {}, warn() {}, error() {} }
      };
      vm.createContext(context);
      vm.runInContext(helperSource + routeSource, context);
      await handler({ body: { name: 'New Performer', url: requestedUrl, aliases: [] } }, {});
      assert.equal(mutation.url, requestedUrl);
      assert.deepEqual(Array.from(mutation.urls), requestedUrl ? [requestedUrl] : []);
      assert.equal(response.performer.url, requestedUrl);
      assert.deepEqual(JSON.parse(response.performer.urls), scenario.expected);
      const reloaded = await context.prisma.stashPerformer.findUnique({ where: { id: 'new-performer' } });
      assert.deepEqual(JSON.parse(reloaded.urls), scenario.expected);
    });
  }
});

test('performer creation reports when Stash succeeded but the local save failed', async () => {
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const routeSource = source.slice(
    source.indexOf('// POST /api/stash/performers/create -'),
    source.indexOf('// POST /api/stash/studios/create -')
  );
  const helperSource = source.slice(
    source.indexOf("// Collects the performer's URLs"),
    source.indexOf('// Finds YAML scrapers relevant to a performer')
  );
  let handler, error;
  const syncService = {
    ensureConfigLoaded: async () => {},
    makeGraphQLRequest: async () => ({ performerCreate: { id: 'p1', name: 'Name', urls: [] } })
  };
  const context = vm.createContext({
    router: { post: (route, callback) => { handler = callback; } },
    asyncHandler: callback => callback,
    validateRequiredFieldsDirect() {},
    stashSyncService: syncService, getActiveSyncService: () => syncService,
    prisma: { stashPerformer: { create: async () => { throw new Error('database offline'); } } },
    sendSuccess: () => assert.fail('Creation must not report success'),
    sendServerError: (res, message) => { error = message; },
    console: { log() {}, warn() {}, error() {} }
  });
  vm.runInContext(helperSource + routeSource, context);
  await handler({ body: { name: 'Name' } }, {});
  assert.match(error, /p1 was created in Stash but could not be saved locally/);
  assert.match(error, /Sync Stash.*before retrying.*database offline/);
  syncService.makeGraphQLRequest = async () => { throw new Error('Connection lost'); };
  await handler({ body: { name: 'Name' } }, {});
  assert.match(error, /Could not confirm whether Stash created the performer.*Check Stash before retrying.*Connection lost/);
});

test('new performer automatically runs Scrape All once after loading and clears the trigger', async () => {
  const source = readFileSync(path.join(__dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'stash', 'PerformerDetail.jsx'), 'utf8');
  const code = source.slice(source.indexOf('  const handleScrapeAll = useCallback'), source.indexOf('  const handleApplyScrapeAll ='));
  let effect, savedParams, requests = 0, modal = false, sources;
  const context = vm.createContext({
    id: 'p1', data: null, searchParams: new URLSearchParams('fromPage=3&scrapeAll=1'),
    autoScrapeStarted: { current: null }, URLSearchParams,
    useCallback: callback => callback,
    useEffect: callback => { effect = callback; },
    setSearchParams: (params, options) => { savedParams = params; assert.equal(options.replace, true); },
    setScrapeAllStatus() {},
    setScrapeAllSources: value => { sources = value; },
    setShowScrapeAllModal: value => { modal = value; },
    fetch: async url => {
      requests++;
      assert.equal(url, '/api/stash/performers/p1/scrape-all');
      return { json: async () => ({ success: true, data: { sources: [{ id: 'source' }] } }) };
    },
    config: { apiBaseUrl: '' },
    toast: { error: message => assert.fail(message) },
    console
  });
  vm.runInContext(`(() => { ${code} })()`, context);
  effect();
  assert.equal(requests, 0);
  context.data = { id: 'p1' };
  vm.runInContext(`(() => { ${code} })()`, context);
  effect();
  effect();
  await new Promise(setImmediate);
  assert.equal(requests, 1);
  assert.equal(savedParams.toString(), 'fromPage=3');
  assert.equal(modal, true);
  assert.equal(sources[0].id, 'source');
  context.searchParams = savedParams;
  vm.runInContext(`(() => { ${code} })()`, context);
  effect();
  assert.equal(requests, 1);
});
