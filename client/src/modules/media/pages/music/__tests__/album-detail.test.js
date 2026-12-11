import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';

test('album detail renders the reset button', async () => {
  const result = await build({
    stdin: {
      contents: `import React from 'react'; import { renderToStaticMarkup } from 'react-dom/server';
        import AlbumDetail from './components/AlbumDetail.jsx';
        export const render = () => renderToStaticMarkup(React.createElement(AlbumDetail, {
          album: { ratingKey: 'album', title: 'Album' }, tracks: [], playlists: []
        }));`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url))
    },
    bundle: true, platform: 'node', format: 'cjs', write: false, jsx: 'automatic',
    loader: { '.css': 'empty', '.svg': 'dataurl', '.png': 'dataurl' }
  });
  const module = { exports: {} };
  const evaluate = new Function('require', 'module', 'exports', 'window', 'navigator', result.outputFiles[0].text);
  evaluate(createRequire(import.meta.url), module, module.exports,
    { location: { hostname: 'localhost' } }, { userAgent: 'test' });
  assert.match(module.exports.render(), /Reset to Plex/);
});
