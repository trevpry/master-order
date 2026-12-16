const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const cheerio = require('cheerio');
const YamlScraperService = require('../services/scrapers/YamlScraperService');

const profileUrl = 'https://www.fanscentral.com/profile/aaron48';
const profileName = 'Aaron 23 CM/9.5 INCH\u{1F525}';
const imageUrl = 'https://media.fanscentral.com/onlyfans/cropped/1x1/31474063_300w.jpg';
const profileHtml = `
  <header><img src="/logo.png"><p>Country: Wrong country</p></header>
  <main>
    <h1>${profileName}</h1>
    <a class="profile-image absolute inset-0"><img src="${imageUrl}" alt="Profile photo"></a>
    <p>
      <strong>About:</strong> Photographer &amp; creator. New posts every week.
    </p>
    <p>
      <strong>Country:</strong> <img src="/flag.png" alt="Spain Flag">Spain
    </p>
    <h2>You Might Also Like</h2><img src="/related-profile.jpg">
  </main>`;

function scraperFor(html = profileHtml) {
  const scraper = new YamlScraperService(path.join(__dirname, '..', 'services', 'scrapers', 'configs', 'FansCentral.yml'));
  scraper.fetchHtml = async url => {
    assert.equal(url, profileUrl);
    return cheerio.load(html);
  };
  return scraper;
}

test('Fans Central extracts name, main portrait, About and Country without labels or unrelated images', async () => {
  const result = await scraperFor().scrapePerformer(profileUrl);
  assert.equal(result.success, true);
  assert.equal(result.scraped.name, profileName);
  assert.equal(result.scraped.image, imageUrl);
  assert.equal(result.scraped.details, 'Photographer & creator. New posts every week.');
  assert.equal(result.scraped.country, 'Spain');
  assert.equal(result.scraped.url, profileUrl);
});

test('Fans Central leaves optional profile fields absent rather than using unrelated content', async () => {
  const result = await scraperFor('<header><p>About: Header content</p></header><main><h1>Creator</h1><img src="/recommendation.jpg"></main>')
    .scrapePerformer(profileUrl);
  assert.equal(result.scraped.name, 'Creator');
  assert.equal(result.scraped.details, null);
  assert.equal(result.scraped.country, null);
  assert.equal(result.scraped.image, null);
});

test('performer Scrape All discovers a saved FansCentral link and returns the requested fields for review', async () => {
  const scraper = scraperFor();
  let handler, response;
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const helpers = source.slice(
    source.indexOf('// Collects the performer\'s URLs'),
    source.indexOf('// GET /api/stash/performers/:id/images -')
  );
  const route = source.slice(
    source.indexOf('// Upper bound on GEVI performer pages scraped per Scrape All run'),
    source.indexOf('// POST /api/stash/performers/:id/scrape-stashbox -')
  );
  const context = vm.createContext({
    router: { post: (route, callback) => { handler = callback; } },
    asyncHandler: callback => callback,
    prisma: {
      stashPerformer: { findUnique: async () => ({ id: 'p1', name: 'Aaron', urls: JSON.stringify([profileUrl]) }) },
      stashStudio: { findMany: async () => [] }
    },
    getScraperRegistry: async () => ({ scrapers: [scraper] }),
    initializeStashSyncService: async () => {},
    stashSyncService: { getConfiguration: async () => ({ stashBoxes: [] }) },
    matchScrapedTagNames: async () => ({ matched: [], unmatched: [] }),
    geviScraper: { searchPerformer: async () => [] },
    console: { log() {}, debug() {}, warn(message, detail) { assert.fail(`${message} ${detail}`); } },
    sendSuccess: (res, data) => { response = data; },
    sendBadRequest: (res, error) => assert.fail(error),
    sendServerError: (res, error) => assert.fail(error)
  });
  vm.runInContext(helpers + route, context);
  await handler({ params: { id: 'p1' } }, {});
  assert.equal(response.sources.length, 1);
  const fansCentral = response.sources[0];
  assert.equal(fansCentral.name, 'Fans Central');
  assert.equal(fansCentral.id, 'custom-fans-central');
  assert.equal(fansCentral.resultCount, 1);
  assert.equal(fansCentral.usedFallback, false);
  assert.equal(fansCentral.results[0].name, profileName);
  assert.deepEqual(Array.from(fansCentral.results[0].images), [imageUrl]);
  assert.equal(fansCentral.results[0].details, 'Photographer & creator. New posts every week.');
  assert.equal(fansCentral.results[0].country, 'Spain');
  assert.equal(fansCentral.results[0]._sourceUrl, profileUrl);
});
