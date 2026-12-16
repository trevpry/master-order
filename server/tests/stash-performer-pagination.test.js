const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const clientRequire = createRequire(path.join(__dirname, '..', '..', 'client', 'package.json'));
const { transformSync } = clientRequire('esbuild');
const source = path.join(__dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'Stash.jsx');

function createPage(search) {
  const states = [];
  const performerRequests = [];
  let hook = 0, dirty = true, tree;
  let params = new URLSearchParams(search);
  const setSearchParams = next => {
    params = new URLSearchParams(next);
    dirty = true;
  };
  const changed = (a, b) => !a || a.length !== b.length || b.some((value, index) => !Object.is(value, a[index]));
  const react = {
    useState(initial) {
      const index = hook++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [states[index], value => {
        const next = typeof value === 'function' ? value(states[index]) : value;
        if (!Object.is(states[index], next)) {
          states[index] = next;
          dirty = true;
        }
      }];
    },
    useRef(initial) {
      const index = hook++;
      if (!(index in states)) states[index] = { current: initial };
      return states[index];
    },
    useCallback(callback, deps) {
      const index = hook++;
      if (!states[index] || changed(states[index].deps, deps)) states[index] = { deps, callback };
      return states[index].callback;
    },
    useEffect(callback, deps) {
      const index = hook++;
      if (!states[index] || changed(states[index].deps, deps)) {
        const previous = states[index];
        states[index] = { deps, callback, previous, pending: true };
      }
    }
  };
  const jsx = (type, props) => ({ type, props });
  const module = { exports: {} };
  const compiled = transformSync(readFileSync(source, 'utf8'), { loader: 'jsx', format: 'cjs', jsx: 'automatic' }).code;
  vm.runInNewContext(compiled, {
    module, exports: module.exports, URLSearchParams,
    console: { log() {}, error(...args) { throw new Error(args.join(' ')); } },
    localStorage: { getItem: () => 'upnext', setItem() {} },
    fetch: async url => {
      if (url.includes('/status')) return { json: async () => ({ configured: true, connected: true }) };
      if (url.includes('/performers?')) {
        return new Promise(resolve => performerRequests.push({
          params: new URL(url, 'http://localhost').searchParams,
          resolve(page, total = 100) {
            resolve({ json: async () => ({
              success: true, data: [{ id: `page-${page}` }],
              pagination: { page, perPage: 20, total, totalPages: Math.ceil(total / 20) }
            }) });
          }
        }));
      }
      return { json: async () => ({ success: true, data: [], pagination: { page: 1, total: 0, totalPages: 1 } }) };
    },
    require(name) {
      if (name === 'react') return react;
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
      if (name === 'react-router-dom') return { useSearchParams: () => [params, setSearchParams] };
      if (name.endsWith('StashContentRenderers')) return () => ({});
      if (name.endsWith('StashLibraryTab')) return 'StashLibraryTab';
      if (name.endsWith('config')) return { apiBaseUrl: '' };
      return () => null;
    }
  });
  const nodes = node => !node || typeof node !== 'object' ? []
    : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props?.children)];
  async function settle() {
    for (let i = 0; i < 30; i++) {
      if (dirty) {
        dirty = false;
        hook = 0;
        tree = module.exports.default();
        for (const effect of states.filter(state => state?.pending)) {
          effect.pending = false;
          effect.previous?.cleanup?.();
          effect.cleanup = effect.callback();
        }
      }
      await new Promise(resolve => setImmediate(resolve));
      if (!dirty) return;
    }
    throw new Error('React effects did not settle');
  }
  return {
    settle,
    performerRequests,
    get params() { return params; },
    get library() {
      const library = nodes(tree).find(node => node.type === 'StashLibraryTab');
      assert.ok(library, 'Expected library tab');
      return library.props;
    },
    navigate(search) {
      params = new URLSearchParams(search);
      dirty = true;
    }
  };
}

test('restores a performer URL, pages next and previous, and resets only for filter changes', async () => {
  const page = createPage('tab=performers&page=3');
  await page.settle();
  const initial = page.performerRequests.find(request => request.params.get('page') === '3');
  assert.ok(initial, 'Loads the requested page directly');
  initial.resolve(3);
  await page.settle();
  assert.equal(page.library.currentPage.performers, 3);
  assert.equal(page.library.data.performers[0].id, 'page-3');

  page.library.goToNextPage('performers');
  await page.settle();
  assert.equal(page.params.get('page'), '4');
  page.performerRequests.at(-1).resolve(4);
  await page.settle();
  assert.equal(page.library.currentPage.performers, 4);

  page.library.goToPreviousPage('performers');
  await page.settle();
  assert.equal(page.params.get('page'), '3');
  page.performerRequests.at(-1).resolve(3);
  await page.settle();
  assert.equal(page.library.currentPage.performers, 3);

  page.library.setSearchQuery('Aaron');
  await page.settle();
  assert.equal(page.params.get('page'), '1');
  const filtered = page.performerRequests.at(-1);
  assert.equal(filtered.params.get('search'), 'Aaron');
  assert.equal(filtered.params.get('page'), '1');
  filtered.resolve(1);
  await page.settle();
  assert.equal(page.library.currentPage.performers, 1);

  page.navigate('tab=performers&page=2');
  await page.settle();
  assert.equal(page.performerRequests.at(-1).params.get('page'), '2');
  page.performerRequests.at(-1).resolve(2);
  await page.settle();
  assert.equal(page.library.currentPage.performers, 2);

  page.library.setSearchStartsWith(true);
  await page.settle();
  assert.equal(page.params.get('page'), '1');
  assert.equal(page.performerRequests.at(-1).params.get('startsWith'), 'true');
  page.performerRequests.at(-1).resolve(1);
  await page.settle();
  page.library.setLibraryTab('images');
  await page.settle();
  assert.equal(page.library.libraryTab, 'images');
  assert.equal(page.params.has('tab'), false);
  assert.equal(page.params.has('page'), false);
});

test('preloads and older performer requests cannot overwrite the selected page', async () => {
  const page = createPage('tab=performers&page=2');
  await page.settle();
  const preloads = page.performerRequests.filter(request => request.params.get('page') === '1');
  const older = page.performerRequests.find(request => request.params.get('page') === '2');
  assert.ok(preloads.length > 0);
  assert.ok(older);
  page.navigate('tab=performers&page=4');
  await page.settle();
  const newest = page.performerRequests.at(-1);
  newest.resolve(4);
  await page.settle();
  older.resolve(2);
  preloads.forEach(request => request.resolve(1));
  await page.settle();
  assert.equal(page.library.currentPage.performers, 4);
  assert.equal(page.library.pagination.performers.total, 100);
  assert.equal(page.library.data.performers[0].id, 'page-4');
});
