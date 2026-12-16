const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const cheerio = require('cheerio');
const UncutTwinksScraper = require('../services/scrapers/UncutTwinksScraper');
const ScraperRegistry = require('../services/scrapers/ScraperRegistry');

const config = path.join(__dirname, '..', 'services', 'scrapers', 'configs', 'UncutTwinks.yml');
const profileUrl = 'https://uncuttwinks.com/models/Aaron.html';
const sceneUrl = 'https://uncuttwinks.com/trailers/example.html';

function profile(fields, biography = '') {
  const rows = Object.entries(fields).map(([label, value]) =>
    `<li><span>${label}: </span> ${value}</li>`
  ).join('');
  return `<div class="modelArea"><div class="modelBio">
    <img class="model_bio_thumb" src0_1x="/content//contentthumbs/00/51/51-set-1x.jpg">
    <h3>Aaron</h3>${biography ? `<p>${biography}</p>` : ''}
    <div class="modelDetails clearr"><ul>${rows}</ul></div>
  </div></div>`;
}

function scraperFor(html) {
  const scraper = new UncutTwinksScraper(config);
  scraper.fetchHtml = async () => cheerio.load(html);
  return scraper;
}

test('scrapes profile metadata and converts measurements to metric', async () => {
  const scraper = scraperFor(profile({
    Height: '5 Ft 10 in',
    'Cock Size': '8.5 in Uncut',
    Position: 'TOP',
    City: 'Los Angeles',
    Weight: '160 Lbs'
  }, 'A profile biography.'));
  const { success, source, scraped } = await scraper.scrapePerformer(profileUrl);
  assert.equal(success, true);
  assert.equal(source, 'UncutTwinks');
  assert.equal(scraped.name, 'Aaron');
  assert.equal(scraped.url, profileUrl);
  assert.equal(scraped.image, 'https://uncuttwinks.com/content/contentthumbs/00/51/51-set-1x.jpg');
  assert.equal(scraped.height, 178);
  assert.equal(scraped.weight, 73);
  assert.equal(scraped.penis_length, 21.59);
  assert.equal(scraped.circumcised, 'UNCUT');
  assert.equal(scraped.details, 'A profile biography.\n\nPosition: TOP\n\nCity: Los Angeles');
});

test('handles different units, absent fields and other profile information', async () => {
  const { scraped } = await scraperFor(profile({
    Height: '5ft 7in',
    'Cock Size': '11 inches Cut',
    Weight: '135 Lbs.',
    City: 'Sao Paulo',
    'Eye Color': 'Blue'
  })).scrapePerformer(profileUrl);
  assert.equal(scraped.height, 170);
  assert.equal(scraped.weight, 61);
  assert.equal(scraped.penis_length, 27.94);
  assert.equal(scraped.circumcised, 'CUT');
  assert.equal(scraped.details, 'City: Sao Paulo\n\nEye Color: Blue');

  const metric = (await scraperFor(profile({ Height: '180 cm', Weight: '70 kg', 'Cock Size': '20 cm' })).scrapePerformer(profileUrl)).scraped;
  assert.equal(metric.height, 180);
  assert.equal(metric.weight, 70);
  assert.equal(metric.penis_length, 20);

  const missing = (await scraperFor(profile({})).scrapePerformer(profileUrl)).scraped;
  assert.equal(missing.details, null);
  assert.equal(missing.height, null);
  assert.equal(missing.weight, null);
  assert.equal(missing.penis_length, null);
  assert.equal(missing.circumcised, null);
});

test('rejects invalid measurements and non-profile URLs', async () => {
  const scraper = scraperFor(profile({ Height: '5 ft 12 in' }));
  assert.equal(scraper.canHandlePerformer(profileUrl), true);
  assert.equal(scraper.canHandlePerformer(sceneUrl), false);
  assert.equal(scraper.canHandlePerformer('https://uncuttwinks.com/models/models.html'), false);
  assert.equal(scraper.canHandlePerformer('https://uncuttwinks.com.example.com/models/Aaron.html'), false);
  await assert.rejects(scraper.scrapePerformer(sceneUrl), /performer profile URL/);
  await assert.rejects(scraper.scrapePerformer(profileUrl), /invalid height/);
  await assert.rejects(scraperFor('<main>Not a profile</main>').scrapePerformer(profileUrl), /profile was not found/);
});

test('registry keeps one scraper with scene and performer support, including after reload', () => {
  const registry = new ScraperRegistry();
  for (let i = 0; i < 2; i++) {
    const matches = registry.scrapers.filter(scraper => scraper.siteName === 'UncutTwinks');
    assert.equal(matches.length, 1);
    assert.ok(matches[0] instanceof UncutTwinksScraper);
    assert.equal(matches[0].canHandle(sceneUrl), true);
    assert.equal(matches[0].canHandlePerformer(profileUrl), true);
    assert.ok(matches[0].config.sceneByFragment);
    registry.reloadYamlScrapers();
  }
});

test('performer matching ignores scene URLs and finds a saved profile', async () => {
  const scraper = scraperFor(profile({ City: 'Los Angeles' }));
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const helpers = source.slice(source.indexOf("// Collects the performer's URLs"), source.indexOf('// GET /api/stash/performers/:id/images -'));
  const context = vm.createContext({
    getScraperRegistry: async () => ({ scrapers: [scraper] }),
    prisma: { stashStudio: { findMany: async () => [] } },
    console
  });
  const find = vm.runInContext(`${helpers}\nfindPerformerYamlScrapers`, context);
  assert.equal((await find('p1', [sceneUrl])).length, 0);
  const matches = await find('p1', [sceneUrl, profileUrl]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].matchedUrl, profileUrl);
});

test('individual and Scrape All routes use the saved performer profile rather than a scene URL', async () => {
  const scraper = scraperFor(profile({ Height: '5 Ft 10 in', City: 'Los Angeles' }));
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const helpers = source.slice(source.indexOf("// Collects the performer's URLs"), source.indexOf('// GET /api/stash/performers/:id/images -'));
  const routes = source.slice(source.indexOf('// POST /api/stash/performers/:id/scrape-yaml -'), source.indexOf('// POST /api/stash/performers/:id/scrape-stashbox -'));
  const handlers = {};
  const performer = { id: 'p1', name: 'Aaron', urls: JSON.stringify([sceneUrl, profileUrl]) };
  let response;
  const context = vm.createContext({
    router: { post: (route, callback) => { handlers[route] = callback; } },
    asyncHandler: callback => callback,
    prisma: {
      stashPerformer: { findUnique: async () => performer },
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
  vm.runInContext(helpers + routes, context);

  await handlers['/performers/:id/scrape-yaml']({ params: { id: 'p1' }, body: { scraperName: 'UncutTwinks' } }, {});
  assert.equal(response.sourceUrl, profileUrl);
  assert.equal(response.scraped.height, 178);
  await handlers['/performers/:id/scrape-all']({ params: { id: 'p1' } }, {});
  assert.equal(response.sources.length, 1);
  assert.equal(response.sources[0].results[0]._sourceUrl, profileUrl);
  assert.equal(response.sources[0].results[0].details, 'City: Los Angeles');
});
