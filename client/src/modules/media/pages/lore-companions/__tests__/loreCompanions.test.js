import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { milestoneView } from '../milestoneView.js';

const seed = JSON.parse(fs.readFileSync(new URL('../../../../../../../server/data/warcraftLoreCompanion.json', import.meta.url), 'utf8'));

test('earlier milestone resolves latest known snapshots and hides every future section entry', () => {
  const data = structuredClone(seed);
  data.characters[0].snapshots.push({ milestone: 5, history: 'NEW_HISTORY', currentState: 'NEW_STATE', currentLocation: 'NEW_LOCATION' });
  data.relationships = [{ id: 'future', milestone: 5, from: 'A', to: 'B', description: 'Future' }];
  data.philosophies = [{ id: 'future', milestone: 5, title: 'Future', summary: 'Future' }];
  data.bridgeGuides = [{ id: 'future', milestone: 5, title: 'Future', summary: 'Future' }];
  const historical = milestoneView(data, 4);
  assert.equal(historical.visibleStories.length, 4);
  assert.equal(historical.characters.find(character => character.id === 'draka').snapshot.milestone, 4);
  assert.ok(!historical.characters.some(character => character.id === 'fenris'));
  assert.equal(historical.current, false);
  assert.equal(historical.nextTitle, 'Blood and Thunder');
  assert.equal(historical.timeline.length, 4);
  assert.deepEqual(historical.relationships, []);
  assert.deepEqual(historical.philosophies, []);
  assert.deepEqual(historical.guides, []);
  const latest = milestoneView(data, 5);
  assert.equal(latest.characters.find(character => character.id === 'draka').snapshot.history, 'NEW_HISTORY');
  assert.equal(latest.nextTitle, 'Rise of the Horde');
});

test('viewer renders imported lore as text, and handles an empty companion', async () => {
  const result = await build({
    stdin: {
      contents: `import React from 'react'; import {renderToStaticMarkup} from 'react-dom/server';
        import Viewer from './CompanionViewer.jsx';
        export const render = data => renderToStaticMarkup(React.createElement(Viewer, {data}));`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url))
    },
    bundle: true, platform: 'node', format: 'cjs', write: false, jsx: 'automatic'
  });
  const module = { exports: {} };
  const evaluate = new Function('require', 'module', 'exports', result.outputFiles[0].text);
  evaluate(createRequire(import.meta.url), module, module.exports);
  const { render } = module.exports;
  const data = structuredClone(seed);
  data.stories[4].summary = '<script>alert("not executable")</script>';
  const html = render(data);
  assert.ok(html.includes('Blood and Thunder'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
  const empty = render({ meta: { universeName: 'New', brandTitle: 'New', brandSubtitle: 'Companion', nextTitle: '', activeMilestone: 0 }, stories: [], characters: [] });
  assert.ok(empty.includes('No completed lore yet.'));
});
