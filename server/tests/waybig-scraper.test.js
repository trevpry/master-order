const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const cheerio = require('cheerio');
const WaybigScraper = require('../services/scrapers/WaybigScraper');

const profileUrl = 'https://www.waybig.com/pornstars/aaron-allen-13170.html';

function profile(fields, social = '') {
  const rows = Object.entries(fields).map(([label, value]) =>
    `<li><span class="sub-label">${label}:</span> <span class="desc">${value}</span></li>`
  ).join('');
  return `<main><h1>Aaron Allen</h1><div class="model-block">
    <div class="model-avatar"><img src="/media/misc/model13170.jpg"></div>
    <div class="model-info">
      <div class="model-desc"><div class="expand-inner">A biography.</div></div>
      <ul class="model-list">${rows}</ul><ul class="model-list -social">${social}</ul>
    </div>
  </div></main>`;
}

function scraperFor(html) {
  const scraper = new WaybigScraper();
  scraper.fetchHtml = async () => cheerio.load(html);
  return scraper;
}

test('scrapes performer metadata, converts measurements, and keeps links separate', async () => {
  const scraper = scraperFor(profile({
    'a.k.a.': 'Fin Pardick, Another Name',
    Height: "6'",
    Hair: 'Brown',
    Eyes: 'Green',
    Ethnicity: 'White',
    'Penis Size': '7"',
    Circumcision: 'Cut'
  }, `<li><a href="https://x.com/AaronAllen69">X</a></li>
      <li><a href="https://onlyfans.com/aaronallen69?ref=123">OnlyFans</a></li>`));
  const { success, source, scraped } = await scraper.scrapePerformer(profileUrl);

  assert.equal(success, true);
  assert.equal(source, 'WAYBIG');
  assert.equal(scraped.name, 'Aaron Allen');
  assert.equal(scraped.image, 'https://www.waybig.com/media/misc/model13170.jpg');
  assert.equal(scraped.details, 'A biography.');
  assert.deepEqual(scraped.aliases, ['Fin Pardick', 'Another Name']);
  assert.equal(scraped.height, 183);
  assert.equal(scraped.penis_length, 17.78);
  assert.equal(scraped.hair_color, 'Brown');
  assert.equal(scraped.eye_color, 'Green');
  assert.equal(scraped.ethnicity, 'White');
  assert.equal(scraped.circumcised, 'CUT');
  assert.equal(scraped.url, profileUrl);
  assert.equal(scraped.twitter, 'https://x.com/AaronAllen69');
  assert.deepEqual(scraped.urls, ['https://x.com/AaronAllen69', 'https://onlyfans.com/aaronallen69']);
});

test('handles feet and inches, decimal and metric measurements, and missing fields', async () => {
  const scraper = scraperFor(profile({
    Height: '5&#39;10"',
    Weight: '180 lbs',
    'Penis Size': '7.5"',
    Circumcision: 'Uncut'
  }));
  let { scraped } = await scraper.scrapePerformer(profileUrl);
  assert.equal(scraped.height, 178);
  assert.equal(scraped.weight, 82);
  assert.equal(scraped.penis_length, 19.05);
  assert.equal(scraped.circumcised, 'UNCUT');

  ({ scraped } = await scraperFor(profile({ Height: '180 cm', 'Penis Size': '20 cm' })).scrapePerformer(profileUrl));
  assert.equal(scraped.height, 180);
  assert.equal(scraped.penis_length, 20);
  assert.equal(scraped.weight, null);
  assert.equal(scraped.eye_color, null);
  assert.equal(scraped.urls, undefined);
});

test('rejects invalid URLs, missing profiles, and malformed measurements', async () => {
  const scraper = scraperFor(profile({ Height: '5&#39;12"' }));
  assert.equal(scraper.canHandle(profileUrl), true);
  assert.equal(scraper.canHandle('https://www.waybig.com/video/example.html'), false);
  assert.equal(scraper.canHandle('https://waybig.com.example.com/pornstars/example.html'), false);
  await assert.rejects(scraper.scrapePerformer('https://www.waybig.com/video/example.html'), /performer profile URL/);
  await assert.rejects(scraper.scrapePerformer(profileUrl), /invalid height/);
  await assert.rejects(scraperFor('<main><h1>Not a profile</h1></main>').scrapePerformer(profileUrl), /profile was not found/);
});

test('searches Waybig models and extracts only distinct search result profiles', async () => {
  const scraper = scraperFor(`<aside><a href="/pornstars/unrelated-42.html">Unrelated</a></aside>
    <section class="pornstar-results-shell"><div class="pornstar-results-grid">
      <div class="item-name"><a href="/pornstars/aaron-allen-13170.html">Aaron Allen</a></div>
      <div class="item-name"><a href="${profileUrl}">Aaron Allen</a></div>
      <div class="item-name"><a href="https://other.example/pornstars/fake.html">Invalid</a></div>
      <div class="item-name"><a href="/pornstars/other-2.html">Other</a></div>
    </div></section>`);
  const fetchHtml = scraper.fetchHtml;
  scraper.fetchHtml = async url => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/searchgate.php');
    assert.equal(parsed.searchParams.get('type'), 'models');
    assert.equal(parsed.searchParams.get('q'), "Aaron & O'Neil");
    return fetchHtml(url);
  };
  assert.deepEqual(await scraper.searchPerformers(" Aaron & O'Neil "), [
    { name: 'Aaron Allen', url: profileUrl },
    { name: 'Other', url: 'https://www.waybig.com/pornstars/other-2.html' }
  ]);
  assert.deepEqual(await scraperFor('<section class="pornstar-results-shell">No results</section>').searchPerformers('Nobody'), []);
  await assert.rejects(scraperFor('<main>Unexpected page</main>').searchPerformers('Aaron'), /search results were not found/);
  await assert.rejects(scraper.searchPerformers(' '), /requires a name/);
});

async function scrapeAllWithWaybig(performer, searchResults) {
  const scraper = new WaybigScraper();
  const requests = [];
  scraper.fetchHtml = async url => {
    const parsed = new URL(url);
    if (parsed.pathname === '/searchgate.php') {
      const query = parsed.searchParams.get('q');
      requests.push(query);
      const rows = (searchResults[query] || []).map(({ name, url }) =>
        `<div class="item-name"><a href="${url}">${name}</a></div>`
      ).join('');
      return cheerio.load(`<section class="pornstar-results-shell"><div class="pornstar-results-grid">${rows}</div></section>`);
    }
    return cheerio.load(profile({ Height: "6'", 'Penis Size': '7"' }));
  };
  let handler;
  let response;
  const source = readFileSync(path.join(__dirname, '..', 'routes', 'stash.js'), 'utf8');
  const helpers = source.slice(source.indexOf('// Collects the performer\'s URLs'), source.indexOf('// GET /api/stash/performers/:id/images -'));
  const route = source.slice(source.indexOf('// Upper bound on GEVI performer pages scraped per Scrape All run'), source.indexOf('// POST /api/stash/performers/:id/scrape-stashbox -'));
  const context = vm.createContext({
    router: { post: (route, callback) => { handler = callback; } },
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
  vm.runInContext(helpers + route, context);
  await handler({ params: { id: 'p1' } }, {});
  return { response, requests };
}

test('Scrape All searches name and aliases without a saved URL and offers distinct candidates', async () => {
  const otherUrl = 'https://www.waybig.com/pornstars/other-2.html';
  const { response, requests } = await scrapeAllWithWaybig(
    { id: 'p1', name: 'Aaron Allen', alias: 'Fin Pardick' },
    {
      'Aaron Allen': [{ name: 'Aaron Allen', url: profileUrl }],
      'Fin Pardick': [{ name: 'Aaron Allen', url: profileUrl }, { name: 'Other', url: otherUrl }]
    }
  );
  assert.deepEqual(requests, ['Aaron Allen', 'Fin Pardick']);
  const source = response.sources[0];
  assert.equal(response.sources.length, 1);
  assert.equal(source.id, 'custom-waybig');
  assert.equal(source.usedFallback, true);
  assert.equal(source.resultCount, 2);
  assert.deepEqual(Array.from(source.results, result => result._sourceUrl), [profileUrl, otherUrl]);
  assert.equal(source.results[0].height, 183);
  assert.equal(source.results[0].penis_length, 17.78);
});

test('Scrape All puts the saved profile first, deduplicates results and limits profile fetches', async () => {
  const hits = Array.from({ length: 15 }, (_, i) => ({
    name: `Match ${i}`,
    url: `https://www.waybig.com/pornstars/match-${i}.html`
  }));
  hits.push({ name: 'Aaron Allen', url: profileUrl });
  const { response } = await scrapeAllWithWaybig(
    { id: 'p1', name: 'Aaron', urls: JSON.stringify([profileUrl]) },
    { Aaron: hits }
  );
  assert.equal(response.sources.length, 1);
  assert.equal(response.sources[0].usedFallback, false);
  assert.equal(response.sources[0].results[0]._sourceUrl, profileUrl);
  assert.equal(response.sources[0].resultCount, 10);
  assert.equal(new Set(response.sources[0].results.map(result => result._sourceUrl)).size, 10);
});

test('Scrape All does not offer a Waybig source when search has no matches', async () => {
  const { response, requests } = await scrapeAllWithWaybig({ id: 'p1', name: 'Nobody' }, {});
  assert.deepEqual(requests, ['Nobody']);
  assert.equal(response.sources.length, 0);
});
