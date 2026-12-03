const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const clientPath = path.resolve(__dirname, '..', '..', 'client');
const esbuild = require(require.resolve('esbuild', { paths: [clientPath] }));
const compiled = esbuild.transformSync(fs.readFileSync(path.join(clientPath, 'src', 'modules', 'media',
  'pages', 'custom-orders', 'components', 'modals', 'WebVideoFormModal.jsx'), 'utf8'), {
  loader: 'jsx', format: 'cjs'
}).code;

function modal(onImportPlaylist, editingItem = null) {
  const state = [];
  let cursor;
  let singleSubmissions = 0;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = value; }];
    }
  };
  const context = vm.createContext({
    module: { exports: {} },
    require: name => {
      if (name === 'react') return react;
      if (name.endsWith('/Button')) return 'button';
      throw new Error(`Unexpected dependency: ${name}`);
    }
  });
  vm.runInContext(compiled, context);
  return {
    singleSubmissions: () => singleSubmissions,
    render: () => {
      cursor = 0;
      return context.module.exports.default({
        show: true, editingItem, webVideoFormData: { title: 'Video', url: 'https://example.com', description: '' },
        setWebVideoFormData() {}, onClose() {}, onSubmit: () => { singleSubmissions++; }, onImportPlaylist
      });
    }
  };
}

function find(tree, predicate) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (predicate(tree)) return tree;
  for (const child of tree.children || []) {
    const found = find(child, predicate);
    if (found) return found;
  }
}
const byId = (tree, id) => find(tree, node => node.props.id === id);
const form = tree => find(tree, node => node.type === 'form');

test('playlist mode requires only the playlist URL, disables repeat submission and resets after success', async () => {
  let finish;
  let submittedUrl;
  const ui = modal(url => {
    submittedUrl = url;
    return new Promise(resolve => { finish = resolve; });
  });
  byId(ui.render(), 'webvideo-mode').props.onChange({ target: { value: 'playlist' } });
  let tree = ui.render();
  assert.equal(byId(tree, 'webvideo-title'), undefined);
  byId(tree, 'webvideo-playlist-url').props.onChange({ target: { value: ' https://youtube.com/playlist?list=PLaaaaaaaaaa ' } });
  const submitted = form(ui.render()).props.onSubmit({ preventDefault() {} });
  tree = ui.render();
  assert.equal(byId(tree, 'webvideo-playlist-url').props.disabled, true);
  assert.equal(find(tree, node => node.props.type === 'submit').props.disabled, true);
  assert.equal(submittedUrl, 'https://youtube.com/playlist?list=PLaaaaaaaaaa');
  assert.equal(ui.singleSubmissions(), 0);
  finish(true);
  await submitted;
  assert.ok(byId(ui.render(), 'webvideo-title'));
});

test('failed playlist imports keep the URL available to correct and retry; editing remains single-video only', async () => {
  const ui = modal(async () => false);
  byId(ui.render(), 'webvideo-mode').props.onChange({ target: { value: 'playlist' } });
  byId(ui.render(), 'webvideo-playlist-url').props.onChange({ target: { value: 'https://youtube.com/playlist?list=PLaaaaaaaaaa' } });
  await form(ui.render()).props.onSubmit({ preventDefault() {} });
  assert.equal(byId(ui.render(), 'webvideo-playlist-url').props.value, 'https://youtube.com/playlist?list=PLaaaaaaaaaa');
  assert.equal(byId(ui.render(), 'webvideo-playlist-url').props.disabled, false);
  const editing = modal(async () => { throw new Error('Should not import when editing'); }, { id: 1 });
  const tree = editing.render();
  assert.equal(byId(tree, 'webvideo-mode'), undefined);
  assert.ok(byId(tree, 'webvideo-title'));
  await form(tree).props.onSubmit({ preventDefault() {} });
  assert.equal(editing.singleSubmissions(), 1);
});
