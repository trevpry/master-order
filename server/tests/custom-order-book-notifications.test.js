const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const clientPath = path.resolve(__dirname, '..', '..', 'client');
const esbuild = require(require.resolve('esbuild', { paths: [clientPath] }));
const compiled = esbuild.transformSync(fs.readFileSync(path.join(clientPath,
  'src', 'modules', 'media', 'pages', 'custom-orders', 'index.jsx'), 'utf8'), {
  loader: 'jsx', format: 'cjs'
}).code;

async function page(status, error, fetchImpl) {
  const state = [];
  const notifications = [];
  const requests = [];
  let cursor = 0;
  let mounted = false;
  let effect;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
    },
    useEffect: callback => {
      if (!mounted) effect = callback;
    }
  };
  const context = vm.createContext({
    module: { exports: {} }, URLSearchParams, URL,
    window: { location: new URL('http://local/custom-orders'), history: { pushState() {} } },
    console: { log() {}, error() {} },
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (fetchImpl) return fetchImpl(url, options);
      return {
        ok: options?.method === 'POST' ? status < 400 : true,
        status: options?.method === 'POST' ? status : 200,
        json: async () => options?.method === 'POST' ? { error } : []
      };
    },
    require: name => {
      if (name === 'react') return react;
      if (name === 'react-router-dom') return { Link: 'Link' };
      if (name === 'react-hot-toast') return {
        __esModule: true, default: {
          error: (message, options) => notifications.push({ message, options }),
          success: (message, options) => notifications.push({ message, options })
        },
        Toaster: 'Toaster'
      };
      if (name === '../../../../config') return { apiBaseUrl: 'http://local' };
      if (name.startsWith('./utils/') || name.endsWith('.css')) return {};
      if (name === './components/JellyfinCollectionField') return { NEW_COLLECTION: 'new' };
      if (name.startsWith('./components/') || name === '../../../../shared/components/Button') return path.basename(name);
      throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  vm.runInContext(compiled, context);
  const render = () => {
    cursor = 0;
    const tree = context.module.exports.default();
    if (!mounted) {
      mounted = true;
      effect();
    }
    return tree;
  };
  render();
  await new Promise(resolve => setImmediate(resolve));
  return { render, notifications, requests };
}

function find(tree, type) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (tree.type === type) return tree;
  for (const child of tree.children || []) {
    const result = find(child, type);
    if (result) return result;
  }
}

test('a book missing from both services raises a visible notification without reporting success', async () => {
  const message = 'No Chaptarr match for "Unavailable Book"';
  const ui = await page(422, message);
  const tree = ui.render();
  assert.ok(find(tree, 'Toaster'));
  const result = await find(tree, 'DetailedBookFormModal').props.onAddMediaToOrder(59, {
    type: 'book', title: 'Unavailable Book', bookTitle: 'Unavailable Book', bookAuthor: 'Author'
  });
  assert.equal(result, false);
  assert.equal(ui.notifications.length, 1);
  assert.equal(ui.notifications[0].message, `Book not added: ${message}`);
  assert.equal(ui.notifications[0].options.position, 'top-right');
  assert.equal(find(ui.render(), 'MessageDisplay').props.message, `Error: ${message}`);
  assert.equal(ui.requests.filter(request => !request.options).length, 1);
});

test('successful additions and duplicate books do not raise a book-not-added notification', async () => {
  for (const status of [201, 409]) {
    const ui = await page(status, 'Already in custom order');
    const result = await find(ui.render(), 'DetailedBookFormModal').props.onAddMediaToOrder(59, {
      type: 'book', title: 'Book', bookTitle: 'Book', bookAuthor: 'Author'
    });

    assert.equal(result, status === 201);
    assert.equal(ui.notifications.length, 0);
  }
});

test('playlist imports send the URL to the selected order, report counts, and keep the form open on errors', async () => {
  for (const success of [true, false]) {
    const ui = await page(200, '', async (url, options) => ({
      ok: !options || success,
      json: async () => options
        ? success ? { addedCount: 3, unavailableCount: 2 } : { error: 'Playlist is private' }
        : url.endsWith('/59') ? { id: 59, name: 'Order', items: [] } : []
    }));
    await find(ui.render(), 'OrderListView').props.onViewOrder(59);
    find(ui.render(), 'OrderHeader').props.setShowWebVideoForm(true);
    const result = await find(ui.render(), 'WebVideoFormModal').props.onImportPlaylist('https://youtube.com/playlist?list=PLaaaaaaaaaa');
    assert.equal(result, success);
    const request = ui.requests.find(request => request.options?.method === 'POST');
    assert.equal(request.url, 'http://local/api/custom-orders/59/youtube-playlist');
    assert.equal(JSON.parse(request.options.body).playlistUrl, 'https://youtube.com/playlist?list=PLaaaaaaaaaa');
    assert.equal(find(ui.render(), 'WebVideoFormModal').props.show, !success);
    assert.equal(ui.notifications.length, 1);
    assert.equal(ui.notifications[0].message, success
      ? 'Added 3 playlist videos; 2 unavailable.' : 'Playlist is private');
  }
});
