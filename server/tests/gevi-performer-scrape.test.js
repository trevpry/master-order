const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const GeviScraperService = require('../services/geviScraperService');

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
