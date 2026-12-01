const test = require('node:test');
const assert = require('node:assert/strict');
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
