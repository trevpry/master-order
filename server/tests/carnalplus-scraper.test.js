const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const cheerio = require('cheerio');
const CarnalPlusScraper = require('../services/scrapers/CarnalPlusScraper');
const ScraperRegistry = require('../services/scrapers/ScraperRegistry');

const profileUrl = 'https://carnalplus.com/models/jonas.html';

function scraperFor(description, image = '<picture data-iesrc="/portrait.jpg"><img alt="Model Card Jonas" src="/thumbnail.jpg"></picture>') {
  const scraper = new CarnalPlusScraper();
  scraper.fetchHtml = async () => cheerio.load(`<div class="modelProfile">
    <div class="control_thumb_model">${image}</div>
    <h1 class="modelbio-title">jonas</h1>
    <div id="showmore-desc"><p>${description}</p></div>
  </div>`);
  return scraper;
}

test('scrapes profile information and converts imperial measurements to metric', async () => {
  const { success, source, scraped } = await scraperFor(
    'A biography.<br><br><span>Stats</span><br>Age - 26<br>Height - 5&#39; 9&quot;<br>Race - Latin<br>Dick size - 8&quot;<br>Gay'
  ).scrapePerformer(profileUrl);
  assert.equal(success, true);
  assert.equal(source, 'CarnalPlus');
  assert.equal(scraped.name, 'Jonas');
  assert.equal(scraped.url, profileUrl);
  assert.equal(scraped.image, 'https://carnalplus.com/portrait.jpg');
  assert.equal(scraped.height, 175);
  assert.equal(scraped.penis_length, 20.32);
  assert.equal(scraped.ethnicity, 'Latin');
  assert.equal(scraped.details, 'A biography.\nStats\nAge - 26\nHeight - 5\' 9"\nRace - Latin\nDick size - 8"\nGay');
});

test('handles additional measurements, different field labels, and missing values', async () => {
  const { scraped } = await scraperFor(
    'Height: 6&#39;6&quot;<br>Weight: 225 lbs<br>Cock: 10&#8221; Uncut<br>Hair: Brown<br>Eyes: Blue<br>Alias: Jay, J'
  ).scrapePerformer(profileUrl);
  assert.equal(scraped.height, 198);
  assert.equal(scraped.weight, 102);
  assert.equal(scraped.penis_length, 25.4);
  assert.equal(scraped.circumcised, 'UNCUT');
  assert.equal(scraped.hair_color, 'Brown');
  assert.equal(scraped.eye_color, 'Blue');
  assert.deepEqual(scraped.aliases, ['Jay', 'J']);

  const metric = (await scraperFor('Height: 180 cm<br>Weight: 70 kg<br>Penis size: 20 cm').scrapePerformer(profileUrl)).scraped;
  assert.equal(metric.height, 180);
  assert.equal(metric.weight, 70);
  assert.equal(metric.penis_length, 20);
  const missing = (await scraperFor('Height: N/A', '').scrapePerformer(profileUrl)).scraped;
  assert.equal(missing.height, null);
  assert.equal(missing.weight, null);
  assert.equal(missing.penis_length, null);
  assert.equal(missing.image, null);
});

test('rejects invalid URLs, missing profiles, and malformed measurements', async () => {
  const scraper = scraperFor('Height - 5&#39; 12&quot;');
  assert.equal(scraper.canHandlePerformer(profileUrl), true);
  for (const url of ['https://carnalplus.com/videos/example.html', 'https://carnalplus.com.example.com/models/jonas.html']) {
    assert.equal(scraper.canHandlePerformer(url), false);
    await assert.rejects(scraper.scrapePerformer(url), /performer profile URL/);
  }
  await assert.rejects(scraper.scrapePerformer(profileUrl), /invalid height/);
  scraper.fetchHtml = async () => cheerio.load('<h1>Not a profile</h1>');
  await assert.rejects(scraper.scrapePerformer(profileUrl), /profile was not found/);
});

test('registers the performer scraper once and preserves it when YAML scrapers reload', () => {
  const registry = new ScraperRegistry();
  for (let i = 0; i < 2; i++) {
    const matches = registry.scrapers.filter(scraper => scraper.siteName === 'CarnalPlus');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].canHandlePerformer(profileUrl), true);
    assert.equal(matches[0].canHandle('https://carnalplus.com/videos/example.html'), false);
    registry.reloadYamlScrapers();
  }
});

test('performer matching uses the saved profile rather than a scene URL', async () => {
  const scraper = scraperFor('Height - 5&#39; 9&quot;');
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const helpers = source.slice(source.indexOf("// Collects the performer's URLs"), source.indexOf('// GET /api/stash/performers/:id/images -'));
  const context = vm.createContext({
    getScraperRegistry: async () => ({ scrapers: [scraper] }),
    prisma: { stashStudio: { findMany: async () => [] } },
    console
  });
  const find = vm.runInContext(`${helpers}\nfindPerformerYamlScrapers`, context);
  const sceneUrl = 'https://carnalplus.com/videos/example.html';
  assert.equal((await find('p1', [sceneUrl])).length, 0);
  const matches = await find('p1', [sceneUrl, profileUrl]);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].matchedUrl, profileUrl);
});

test('individual scraping and Scrape All use the saved performer profile', async () => {
  const scraper = scraperFor('Height - 5&#39; 9&quot;<br>Dick size - 8&quot;');
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const helpers = source.slice(source.indexOf("// Collects the performer's URLs"), source.indexOf('// GET /api/stash/performers/:id/images -'));
  const routes = source.slice(source.indexOf('// POST /api/stash/performers/:id/scrape-yaml -'), source.indexOf('// POST /api/stash/performers/:id/scrape-stashbox -'));
  const handlers = {};
  const performer = { id: 'p1', name: 'Jonas', urls: JSON.stringify(['https://carnalplus.com/videos/example.html', profileUrl]) };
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

  await handlers['/performers/:id/scrape-yaml']({ params: { id: 'p1' }, body: { scraperName: 'CarnalPlus' } }, {});
  assert.equal(response.sourceUrl, profileUrl);
  assert.equal(response.scraped.height, 175);
  await handlers['/performers/:id/scrape-all']({ params: { id: 'p1' } }, {});
  assert.equal(response.sources.length, 1);
  assert.equal(response.sources[0].results[0]._sourceUrl, profileUrl);
  assert.equal(response.sources[0].results[0].penis_length, 20.32);
});
