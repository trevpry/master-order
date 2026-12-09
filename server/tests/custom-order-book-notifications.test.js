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
const compiledItemUtils = esbuild.transformSync(fs.readFileSync(path.join(clientPath,
  'src', 'modules', 'media', 'pages', 'custom-orders', 'utils', 'itemUtils.js'), 'utf8'), {
  loader: 'js', format: 'cjs'
}).code;
const itemUtilsModule = { exports: {} };
vm.runInNewContext(compiledItemUtils, {
  module: itemUtilsModule, require: () => ({ apiBaseUrl: 'http://local' })
});

async function page(status, error, fetchImpl, browser = {}) {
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
    module: { exports: {} }, URLSearchParams, URL: browser.URL || URL,
    document: browser.document,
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
      if (name === './utils/itemUtils') return itemUtilsModule.exports;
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

function findAll(tree, predicate) {
  if (!tree || typeof tree !== 'object') return [];
  return [
    ...(predicate(tree) ? [tree] : []),
    ...(tree.children || []).flatMap(child => findAll(child, predicate))
  ];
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

test('manual book button sends the explicit bypass flag through the custom-order request', async () => {
  const modalSource = fs.readFileSync(path.join(clientPath, 'src', 'modules', 'media', 'pages',
    'custom-orders', 'components', 'modals', 'DetailedBookFormModal.jsx'), 'utf8');
  const modal = esbuild.transformSync(modalSource, { loader: 'jsx', format: 'cjs' }).code;
  const context = vm.createContext({
    module: { exports: {} },
    require: name => {
      if (name === 'react') return { createElement: (type, props, ...children) => ({
        type, props: props || {}, children: children.flat(Infinity)
      }) };
      if (name.endsWith('/Button')) return 'button';
      if (name === '../BookSearchResults') return 'BookSearchResults';
      throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  vm.runInContext(modal, context);
  const ui = await page(201, '');
  const parent = find(ui.render(), 'DetailedBookFormModal').props;
  const tree = context.module.exports.default({
    ...parent, show: true, viewingOrderItems: { id: 59 },
    bookFormData: { title: 'Valdor', author: 'Chris Wraight', year: '2020', isbn: '', pageCount: '' }
  });
  const button = findAll(tree, node => node.type === 'button' && node.children.includes('Create Book Manually'))[0];
  assert.ok(button);
  await button.props.onClick();
  const request = ui.requests.find(entry => entry.options?.method === 'POST');
  const body = JSON.parse(request.options.body);
  assert.equal(body.manualBook, true);
  assert.equal(body.bookTitle, 'Valdor');
  assert.equal(body.bookAuthor, 'Chris Wraight');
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

test('position controls and drag-and-drop use full-order positions when watched items are hidden', async () => {
  let order = { id: 59, name: 'Order', items: [
    { id: 1, title: 'First', mediaType: 'webvideo', sortOrder: 1 },
    { id: 2, title: 'Hidden watched', mediaType: 'webvideo', sortOrder: 2, isWatched: true },
    { id: 3, title: 'Last', mediaType: 'suborder', sortOrder: 3 }
  ] };
  const ui = await page(200, '', async (url, options) => {
    if (options?.method === 'PUT') {
      const itemId = Number(url.split('/').at(-2));
      const { position } = JSON.parse(options.body);
      const next = [...order.items];
      const [moved] = next.splice(next.findIndex(item => item.id === itemId), 1);
      next.splice(position - 1, 0, moved);
      order = { ...order, items: next.map((item, index) => ({ ...item, sortOrder: index + 1 })) };
    }
    return { ok: true, json: async () => url.endsWith('/59') ? order : [] };
  });
  await find(ui.render(), 'OrderListView').props.onViewOrder(59);
  find(ui.render(), 'FilterToggle').props.onChange({ target: { checked: false } });
  let controls = findAll(ui.render(), node => node.type === 'ItemPositionControls');
  assert.deepEqual(controls.map(node => node.props.position), [1, 3]);
  assert.equal(controls[1].props.total, 3);
  await controls[1].props.onMove(2);
  let request = ui.requests.find(request => request.options?.method === 'PUT');
  assert.equal(request.url, 'http://local/api/custom-orders/59/items/3/position');
  assert.equal(JSON.parse(request.options.body).position, 2);
  controls = findAll(ui.render(), node => node.type === 'ItemPositionControls');
  assert.deepEqual(controls.map(node => node.props.position), [1, 2]);

  const cards = () => findAll(ui.render(), node => node.props.className?.startsWith('item-card '));
  cards()[0].props.onDragStart({ dataTransfer: { setData() {} }, target: {} });
  await cards()[1].props.onDrop({ preventDefault() {} });
  request = ui.requests.filter(request => request.options?.method === 'PUT').at(-1);
  assert.equal(request.url, 'http://local/api/custom-orders/59/items/1/position');
  assert.equal(JSON.parse(request.options.body).position, 2);
  assert.deepEqual(order.items.map(item => item.id), [3, 1, 2]);
});

test('position controls disable during saves and failed moves notify without changing the displayed order', async () => {
  const order = { id: 59, name: 'Order', items: [
    { id: 1, title: 'First', mediaType: 'webvideo' },
    { id: 2, title: 'Last', mediaType: 'webvideo' }
  ] };
  let finish;
  const ui = await page(200, '', async (url, options) => {
    if (options?.method === 'PUT') return new Promise(resolve => { finish = resolve; });
    return { ok: true, json: async () => url.endsWith('/59') ? order : [] };
  });
  await find(ui.render(), 'OrderListView').props.onViewOrder(59);
  const pending = find(ui.render(), 'ItemPositionControls').props.onMove(2);
  const controls = findAll(ui.render(), node => node.type === 'ItemPositionControls');
  assert.equal(controls.every(node => node.props.disabled), true);
  finish({ ok: false, json: async () => ({ error: 'Could not save position' }) });
  assert.equal(await pending, false);
  assert.equal(find(ui.render(), 'ItemPositionControls').props.position, 1);
  assert.equal(find(ui.render(), 'ItemPositionControls').props.disabled, false);
  assert.equal(ui.notifications.at(-1).message, 'Could not save position');
});

test('report export downloads a text file and displays failures', async () => {
  const downloads = [];
  const blobs = [];
  const revoked = [];
  let success = true;
  const browser = {
    URL: class extends URL {
      static createObjectURL(blob) { blobs.push(blob); return 'blob:report'; }
      static revokeObjectURL(url) { revoked.push(url); }
    },
    document: {
      body: { appendChild() {}, removeChild() {} },
      createElement: () => {
        const element = { click: () => downloads.push({ href: element.href, name: element.download }) };
        return element;
      }
    }
  };
  const reportBlob = { content: 'report data' };
  const ui = await page(200, '', async url => {
    if (url.endsWith('/report.txt')) return {
      ok: success, blob: async () => reportBlob, json: async () => ({ error: 'Unable to load report' })
    };
    return { ok: true, json: async () => url.endsWith('/59') ? { id: 59, name: 'My Order', items: [] } : [] };
  }, browser);
  await find(ui.render(), 'OrderListView').props.onViewOrder(59);
  await find(ui.render(), 'OrderHeader').props.onExportReport();
  assert.deepEqual(downloads, [{ href: 'blob:report', name: 'My-Order-report.txt' }]);
  assert.equal(blobs[0], reportBlob);
  assert.deepEqual(revoked, ['blob:report']);
  assert.equal(ui.requests.at(-1).url, 'http://local/api/custom-orders/59/report.txt');
  success = false;
  await find(ui.render(), 'OrderHeader').props.onExportReport();
  assert.equal(downloads.length, 1);
  assert.equal(ui.notifications.at(-1).message, 'Could not export report: Unable to load report');
});

test('order header exposes the report download action and disables it while exporting', () => {
  const header = esbuild.transformSync(fs.readFileSync(path.join(clientPath, 'src', 'modules', 'media',
    'pages', 'custom-orders', 'components', 'OrderHeader.jsx'), 'utf8'), { loader: 'jsx', format: 'cjs' }).code;
  const react = { createElement: (type, props, ...children) => ({
    type, props: props || {}, children: children.flat(Infinity)
  }) };
  const context = vm.createContext({
    module: { exports: {} },
    require: name => {
      if (name === 'react') return react;
      if (name === 'react-router-dom') return { useNavigate: () => () => {} };
      if (name.endsWith('/Button')) return 'button';
      if (name === './OrderCollectionLink') return 'OrderCollectionLink';
      if (name === '../utils/itemUtils') return {
        getTotalItemsWithSubOrders: () => 0, getUnwatchedItemsWithSubOrders: () => 0
      };
      throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  vm.runInContext(header, context);
  let clicked = 0;
  const render = exportingReport => context.module.exports.default({
    viewingOrderItems: { id: 59, name: 'Order', items: [] },
    exportingReport, onExportReport: () => clicked++
  });
  const button = findAll(render(false), node => node.type === 'button' && node.children.includes('Export Report (.txt)'))[0];
  assert.ok(button);
  button.props.onClick();
  assert.equal(clicked, 1);
  const busy = findAll(render(true), node => node.type === 'button' && node.children.includes('Exporting...'))[0];
  assert.equal(busy.props.disabled, true);
});
