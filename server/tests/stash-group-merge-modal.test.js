const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const clientRequire = createRequire(path.join(__dirname, '..', '..', 'client', 'package.json'));
const { transformSync } = clientRequire('esbuild');
const source = fs.readFileSync(path.join(
  __dirname, '..', '..', 'client', 'src', 'modules', 'media', 'pages', 'stash', 'components', 'MergeGroupModal.jsx'
), 'utf8');
const compiled = transformSync(source, { loader: 'jsx', format: 'cjs', jsx: 'automatic' }).code;

function modal({ failMerge = false } = {}) {
  const states = [];
  let hook = 0;
  const requests = [];
  const merged = [];
  const module = { exports: {} };
  const jsx = (type, props) => ({ type, props });
  const context = vm.createContext({
    module, exports: module.exports,
    require: name => {
      if (name === 'react') {
        return {
          useState: initial => {
            const index = hook++;
            if (!(index in states)) states[index] = initial;
            return [states[index], value => {
              states[index] = typeof value === 'function' ? value(states[index]) : value;
            }];
          }
        };
      }
      if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx };
      if (name.endsWith('/config')) return { apiBaseUrl: '' };
      throw new Error(`Unexpected dependency ${name}`);
    },
    URLSearchParams,
    window: { confirm: () => true },
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (options?.method === 'POST') {
        const primaryId = JSON.parse(options.body).primaryGroupId;
        return {
          ok: !failMerge,
          json: async () => failMerge
            ? { success: false, error: 'Stash is unavailable' }
            : { success: true, data: { group: { id: primaryId } } }
        };
      }
      return { ok: true, json: async () => ({ success: true, data: { groups: [{ id: '200', name: 'Other Movie' }] } }) };
    }
  });
  vm.runInContext(compiled, context);
  const render = () => {
    hook = 0;
    return module.exports.default({
      group: { id: '100', name: 'Current Movie' }, onClose() {}, onMerged: group => merged.push(group)
    });
  };
  const nodes = node => {
    if (!node || typeof node !== 'object') return [];
    if (Array.isArray(node)) return node.flatMap(nodes);
    return [node, ...nodes(node.props?.children)];
  };
  const find = predicate => {
    const node = nodes(render()).find(predicate);
    assert.ok(node, 'Expected dialog control not found');
    return node;
  };
  const addMovie = async () => {
    find(node => node.type === 'input').props.onChange({ target: { value: 'Other' } });
    await find(node => node.type === 'form').props.onSubmit({ preventDefault() {} });
    find(node => node.type === 'button' && Array.isArray(node.props.children) && node.props.children[0] === 'Add: ')
      .props.onClick();
  };
  const submit = () => find(node => node.type === 'button' && node.props.children === 'Merge 2 Movies').props.onClick();
  return { requests, merged, find, addMovie, submit };
}

test('movie detail merge lets the selected movie keep its string ID and redirects via onMerged', async () => {
  const state = modal();
  await state.addMovie();
  state.find(node => node.type === 'select').props.onChange({ target: { value: '200' } });
  await state.submit();
  const request = state.requests.find(item => item.options?.method === 'POST');
  assert.deepEqual(JSON.parse(request.options.body), { primaryGroupId: '200', mergeGroupIds: ['100'] });
  assert.equal(state.merged[0].id, '200');
});

test('movie detail merge retains the current movie by default and shows server failures without claiming success', async () => {
  const state = modal({ failMerge: true });
  await state.addMovie();
  await state.submit();
  const request = state.requests.find(item => item.options?.method === 'POST');
  assert.deepEqual(JSON.parse(request.options.body), { primaryGroupId: '100', mergeGroupIds: ['200'] });
  assert.equal(state.merged.length, 0);
  assert.equal(state.find(node => node.props?.role === 'alert').props.children, 'Stash is unavailable');
});
