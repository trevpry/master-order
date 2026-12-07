const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');
const express = require('express');
const createRouter = require('../../routes/loreCompanions');
const { LoreCompanionService, validateUniverse, preserveHistory, emptyUniverse } = require('../loreCompanionService');
const seed = require('../../data/warcraftLoreCompanion.json');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lore-companion-test-'));
const database = path.join(directory, 'test.db');
const databaseUrl = `file:${database}`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const service = new LoreCompanionService(prisma);
let server;
let baseUrl;

before(async () => {
  const root = path.resolve(__dirname, '..', '..');
  execFileSync(process.execPath, [path.join(root, 'node_modules', 'prisma', 'build', 'index.js'),
    'db', 'push', '--schema', path.join(root, 'prisma', 'schema.sqlite.prisma'), '--skip-generate'], {
    cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe'
  });
  const app = express();
  app.use(express.json());
  app.use('/api/lore-companions', createRouter(prisma));
  app.use((error, req, res, next) => res.status(error.statusCode || 500).json({ error: error.message }));
  server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}/api/lore-companions`;
});

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await prisma.$disconnect();
  for (const filename of ['test.db', 'test.db-journal', 'test.db-wal', 'test.db-shm']) {
    fs.rmSync(path.join(directory, filename), { force: true });
  }
  fs.rmdirSync(directory);
});

async function request(endpoint, body, method = body === undefined ? 'GET' : 'POST') {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method, headers: { 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  return { status: response.status, body: await response.json() };
}

function updatedData(previous, title = 'New completed work') {
  const data = structuredClone(previous);
  const milestone = data.meta.activeMilestone + 1;
  data.meta.activeMilestone = milestone;
  data.meta.nextTitle = 'Next unread work';
  data.stories.push({
    id: `work-${milestone}`, milestone, shortTitle: title, fullTitle: title, format: 'Novel',
    era: 'Known era', accentColor: 'amber', badgeText: 'Completed', characters: [],
    setting: 'Known setting', summary: 'Facts from the completed work.', bookConnection: 'Established context only.'
  });
  if (data.characters.length) data.characters[0].snapshots.push({
    milestone, history: 'New facts.', currentState: 'New known state.', currentLocation: 'Known location.'
  });
  return data;
}

test('library seeds Warcraft once and creation/export/preview/import persists through a new database client', async () => {
  const library = await request('');
  assert.equal(library.status, 200);
  assert.equal(library.body.data[0].universeData.stories.length, 5);
  assert.equal(library.body.data[0].universeData.characters.length, 11);
  const created = await request('', { name: 'A new universe', nextTitle: 'First work' });
  assert.equal(created.status, 201);
  const companion = created.body.data;
  assert.equal(companion.universeData.meta.activeMilestone, 0);
  const exported = await request(`/${companion.id}/export`, { completedWork: 'First work', nextTitle: 'Next unread work', notes: 'Track the clans.' });
  assert.equal(exported.status, 200);
  assert.ok(exported.body.data.prompt.includes(JSON.stringify(exported.body.data.response, null, 2)));
  assert.ok(exported.body.data.prompt.includes('Track the clans.'));
  const envelope = { ...exported.body.data.response, UNIVERSE_DATA: updatedData(companion.universeData, 'First work') };
  const preview = await request(`/${companion.id}/import/preview`, envelope);
  assert.equal(preview.status, 200);
  assert.equal((await service.get(companion.id)).revision, 1);
  const imported = await request(`/${companion.id}/import`, envelope);
  assert.equal(imported.status, 200);
  assert.equal(imported.body.data.revision, 2);
  const reconnected = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  try {
    const stored = await new LoreCompanionService(reconnected).get(companion.id);
    assert.deepEqual(stored.universeData, envelope.UNIVERSE_DATA);
  } finally { await reconnected.$disconnect(); }
  await service.save('warcraft-template', { revision: 1, name: 'My Warcraft' });
  assert.equal((await service.list()).find(item => item.id === 'warcraft-template').name, 'My Warcraft');
});

test('invalid imports and altered history leave saved data untouched; stale and foreign envelopes are rejected', async () => {
  const companion = await service.create({ name: 'History protection', universeData: seed });
  const updated = updatedData(seed);
  const envelope = { companionId: companion.id, revision: companion.revision, UNIVERSE_DATA: updated };
  const changed = structuredClone(envelope);
  changed.UNIVERSE_DATA.characters[0].snapshots[0].history = 'Rewritten history';
  assert.equal((await request(`/${companion.id}/import/preview`, changed)).status, 400);
  assert.equal((await request(`/${companion.id}/import`, changed)).status, 400);
  const malformed = structuredClone(envelope);
  malformed.UNIVERSE_DATA.stories.push(null);
  assert.equal((await request(`/${companion.id}/import/preview`, malformed)).status, 400);
  const other = { ...envelope, companionId: 'another-companion' };
  assert.equal((await request(`/${companion.id}/import`, other)).status, 400);
  assert.deepEqual((await service.get(companion.id)).universeData, seed);
  assert.equal((await request(`/${companion.id}/import`, envelope)).status, 200);
  assert.equal((await request(`/${companion.id}/import`, envelope)).status, 409);
  assert.equal((await request(`/${companion.id}`, { revision: 1, name: 'Stale change' }, 'PUT')).status, 409);
  const saved = await service.get(companion.id);
  assert.deepEqual(saved.universeData.stories.slice(0, 5), seed.stories);
  assert.deepEqual(saved.universeData.characters[0].snapshots[0], seed.characters[0].snapshots[0]);
  const concurrent = await service.create({ name: 'Concurrent updates' });
  const attempts = await Promise.allSettled([
    service.save(concurrent.id, { revision: 1, name: 'First update' }),
    service.save(concurrent.id, { revision: 1, name: 'Second update' })
  ]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(attempts.find(result => result.status === 'rejected').reason.statusCode, 409);
  assert.equal((await service.get(concurrent.id)).revision, 2);
});

test('linked order export includes sorted nested completion and read progress without unread plot metadata or status mutations', async () => {
  const parent = await prisma.customOrder.create({ data: { name: 'Parent' } });
  const child = await prisma.customOrder.create({ data: { name: 'Child', parentOrderId: parent.id } });
  const book = await prisma.book.create({ data: { title: 'Reading book' } });
  await prisma.bookCompletion.create({ data: { bookId: book.id, percentRead: 35 } });
  await prisma.customOrderItem.create({ data: { customOrderId: child.id, mediaType: 'book', title: 'Reading book', bookId: book.id } });
  await prisma.customOrderItem.create({ data: { customOrderId: parent.id, mediaType: 'movie', title: 'Unread movie', sortOrder: 2, tvdbOverview: 'UNREAD_PLOT_SECRET', webUrl: 'https://private.example/video' } });
  await prisma.customOrderItem.create({ data: { customOrderId: parent.id, mediaType: 'suborder', title: 'Child', sortOrder: 1, referencedCustomOrderId: child.id } });
  await prisma.customOrderItem.create({ data: { customOrderId: parent.id, mediaType: 'comic', title: 'Completed comic', sortOrder: 0, isWatched: true, comicPercentRead: 100 } });
  const companion = await service.create({ name: 'Linked', customOrderId: parent.id });
  const beforeItems = await prisma.customOrderItem.findMany({ where: { customOrderId: parent.id } });
  const exported = await service.exportPrompt(companion.id, { completedWork: 'Completed comic', nextTitle: 'Unread movie' });
  assert.deepEqual(exported.customOrder.items.map(item => item.title), ['Completed comic', 'Child', 'Unread movie']);
  assert.equal(exported.customOrder.items[0].completed, true);
  assert.equal(exported.customOrder.items[1].subOrder.items[0].percentRead, 35);
  assert.equal(exported.customOrder.items[2].completed, false);
  assert.ok(!exported.prompt.includes('UNREAD_PLOT_SECRET'));
  assert.ok(!exported.prompt.includes('private.example'));
  await service.importUpdate(companion.id, { companionId: companion.id, revision: 1, UNIVERSE_DATA: updatedData(companion.universeData) });
  assert.deepEqual(await prisma.customOrderItem.findMany({ where: { customOrderId: parent.id } }), beforeItems);
  await prisma.customOrderItem.create({ data: { customOrderId: child.id, mediaType: 'suborder', title: 'Cycle', referencedCustomOrderId: parent.id } });
  await assert.rejects(service.orderContext(parent.id), /circular/);
});

test('schema validation rejects duplicate milestones, out-of-bound snapshots and timeline links while protecting historical optional sections', () => {
  const duplicate = structuredClone(seed);
  duplicate.stories[1].milestone = 1;
  assert.throws(() => validateUniverse(duplicate), /unique positive/);
  const snapshot = structuredClone(seed);
  snapshot.characters[0].snapshots[0].milestone = 100;
  assert.throws(() => validateUniverse(snapshot), /completed story milestone/);
  const timeline = structuredClone(seed);
  timeline.timelineNodes[0].connections = ['missing'];
  assert.throws(() => validateUniverse(timeline), /existing timeline/);
  const changed = updatedData(seed);
  changed.timelineNodes[0].summary = 'Changed earlier node';
  assert.throws(() => preserveHistory(seed, changed), /historical timelineNodes/);
  const backdated = updatedData(seed);
  backdated.relationships.push({ id: 'new', milestone: 1, from: 'A', to: 'B', description: 'Backdated' });
  assert.throws(() => preserveHistory(seed, backdated), /after milestone/);
  assert.deepEqual(validateUniverse(emptyUniverse('Empty')), emptyUniverse('Empty'));
});
