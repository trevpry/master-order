const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const createItemManagementRoutes = require('../routes/customOrders/itemManagement');
const CustomOrderItemPositionService = require('../services/CustomOrderItemPositionService');

let directory;
let db;
let server;
let baseUrl;

before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-order-position-'));
  const databaseUrl = `file:${path.join(directory, 'test.db')}`;
  execFileSync(process.execPath, [
    require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
    path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
  ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
  db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const app = express();
  app.use(express.json());
  app.use('/api/custom-orders', createItemManagementRoutes(db, {}));
  app.use(require('../middleware/errorHandler'));
  server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}/api/custom-orders`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  if (db) await db.$disconnect();
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = path.join(directory, 'test.db') + suffix;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.rmdirSync(directory);
});

const items = orderId => db.customOrderItem.findMany({
  where: { customOrderId: orderId }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }]
});
const move = (orderId, itemId, position) => fetch(`${baseUrl}/${orderId}/items/${itemId}/position`, {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ position })
});

async function fixture() {
  const order = await db.customOrder.create({ data: { name: 'Position test' } });
  await db.customOrderItem.createMany({ data: [10, 20, 20, 45].map((sortOrder, index) => ({
    customOrderId: order.id, mediaType: index === 1 ? 'movie' : 'webvideo',
    title: `Item ${index + 1}`, sortOrder, isWatched: index === 1
  })) });
  return { order, original: await items(order.id) };
}

test('moving to a middle position, top and bottom persists a complete deterministic order', async () => {
  const { order, original } = await fixture();
  const other = await fixture();
  const [a, b, c, d] = original.map(item => item.id);
  for (const [itemId, position, expected] of [
    [d, 2, [a, d, b, c]], [c, 1, [c, a, d, b]], [c, 4, [a, d, b, c]]
  ]) {
    const response = await move(order.id, itemId, position);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data, { position, itemCount: 4 });
    const saved = await items(order.id);
    assert.deepEqual(saved.map(item => item.id), expected);
    assert.deepEqual(saved.map(item => item.sortOrder), [1, 2, 3, 4]);
    for (const item of saved) {
      const previous = original.find(entry => entry.id === item.id);
      assert.equal(item.title, previous.title);
      assert.equal(item.isWatched, previous.isWatched);
    }
  }
  assert.deepEqual(await items(other.order.id), other.original);
});

test('invalid positions, missing orders and cross-order item IDs cannot change any positions', async () => {
  const { order, original } = await fixture();
  const other = await fixture();
  for (const position of [undefined, null, '', '2', 0, -1, 1.5, 5]) {
    assert.equal((await move(order.id, original[0].id, position)).status, 400);
  }
  assert.equal((await move('bad', original[0].id, 1)).status, 400);
  assert.equal((await move(order.id, 'bad', 1)).status, 400);
  assert.equal((await move(2147483647, original[0].id, 1)).status, 404);
  assert.equal((await move(order.id, other.original[0].id, 1)).status, 404);
  assert.deepEqual(await items(order.id), original);
  assert.deepEqual(await items(other.order.id), other.original);
});

test('a failed write rolls back earlier item updates instead of saving a partial reorder', async () => {
  const { order, original } = await fixture();
  let writes = 0;
  const failingDb = {
    $transaction: (callback, options) => db.$transaction(tx => callback({
      customOrder: tx.customOrder,
      customOrderItem: {
        update: args => {
          if (++writes === 2) throw new Error('Simulated write failure');
          return tx.customOrderItem.update(args);
        }
      }
    }), options)
  };
  await assert.rejects(new CustomOrderItemPositionService(failingDb).move(order.id, original[3].id, 1),
    /Simulated write failure/);
  assert.equal(writes, 2);
  assert.deepEqual(await items(order.id), original);
});

test('manual position submission and top/bottom buttons use the requested position and refresh after moves', () => {
  const clientPath = path.resolve(__dirname, '..', '..', 'client');
  const esbuild = require(require.resolve('esbuild', { paths: [clientPath] }));
  const compiled = esbuild.transformSync(fs.readFileSync(path.join(clientPath, 'src', 'modules', 'media',
    'pages', 'custom-orders', 'components', 'ItemPositionControls.jsx'), 'utf8'), {
    loader: 'jsx', format: 'cjs'
  }).code;
  const state = [];
  const effects = [];
  const dependencies = [];
  const moves = [];
  let cursor;
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
    useState: initial => {
      const index = cursor++;
      if (!(index in state)) state[index] = initial;
      return [state[index], value => { state[index] = value; }];
    },
    useEffect: (callback, deps) => {
      const index = cursor++;
      if (!dependencies[index] || deps.some((value, i) => value !== dependencies[index][i])) {
        dependencies[index] = deps;
        effects.push(callback);
      }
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
  let props = { itemId: 7, position: 3, total: 4, disabled: false, onMove: position => moves.push(position) };
  const render = (updates = {}) => {
    props = { ...props, ...updates };
    cursor = 0;
    context.module.exports.default(props);
    for (const effect of effects.splice(0)) effect();
    cursor = 0;
    return context.module.exports.default(props);
  };
  const input = tree => tree.children.find(node => node?.type === 'input');
  const button = (tree, title) => tree.children.find(node => node?.type === 'button' && node.children.includes(title));
  input(render()).props.onChange({ target: { value: '2' } });
  render().props.onSubmit({ preventDefault() {} });
  button(render(), 'Move to Top').props.onClick();
  button(render(), 'Move to Bottom').props.onClick();
  assert.deepEqual(moves, [2, 1, 4]);
  const atTop = render({ position: 1 });
  assert.equal(input(atTop).props.value, '1');
  assert.equal(button(atTop, 'Move to Top').props.disabled, true);
  const atBottom = render({ position: 4 });
  assert.equal(input(atBottom).props.value, '4');
  assert.equal(button(atBottom, 'Move to Bottom').props.disabled, true);
  const busy = render({ disabled: true });
  assert.equal(busy.children.filter(node => ['input', 'button'].includes(node?.type))
    .every(node => node.props.disabled), true);
});
