const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PrismaClient } = require('@prisma/client');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'master-order-wiki-lint-'));
const database = path.join(directory, 'lint.db');
const prisma = new PrismaClient({ datasources: { db: { url: `file:${database}` } } });
require.cache[require.resolve('../prismaClient')] = { exports: prisma };
const WikiService = require('../services/WikiService');
const service = new WikiService();

test.before(async () => {
  await prisma.$executeRawUnsafe(`CREATE TABLE "WikiPage" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "slug" TEXT NOT NULL UNIQUE,
    "title" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "type" TEXT NOT NULL DEFAULT 'concept',
    "category" TEXT NOT NULL DEFAULT 'general',
    "inboundLinks" TEXT NOT NULL DEFAULT '[]',
    "outboundLinks" TEXT NOT NULL DEFAULT '[]',
    "sourceNoteIds" TEXT NOT NULL DEFAULT '[]',
    "sourceChatIds" TEXT NOT NULL DEFAULT '[]',
    "embedding" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
  )`);
  await prisma.$executeRawUnsafe(`CREATE TABLE "WikiLog" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "action" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "sourceType" TEXT NOT NULL DEFAULT 'note',
    "sourceId" INTEGER,
    "affectedPages" TEXT NOT NULL DEFAULT '[]',
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`);
});

test.beforeEach(async () => {
  await prisma.wikiPage.deleteMany();
  await prisma.wikiLog.deleteMany();
});

test.after(async () => {
  await prisma.$disconnect();
  fs.rmSync(database, { force: true });
  fs.rmdirSync(directory);
});

test('lint repairs malformed and stale metadata from content, preserving text, sources and dates', async () => {
  const updatedAt = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  await prisma.wikiPage.createMany({ data: [
    { slug: 'index', title: 'Index', type: 'index', content: '# Index\n[[tea]] [[missing]] [[tea]]', outboundLinks: 'not JSON', updatedAt },
    { slug: 'tea', title: 'Tea', content: '# Tea\nUseful facts about tea.', inboundLinks: '{"invalid":"shape"}', outboundLinks: '["removed"]', sourceChatIds: '[42]', updatedAt },
    { slug: 'self', title: 'Self', content: '# Self\n[[self]]', inboundLinks: '["self"]', updatedAt },
    { slug: 'empty', title: 'Empty', content: '', updatedAt }
  ] });
  const before = await prisma.wikiPage.findMany({ orderBy: { slug: 'asc' } });
  const result = await service.lintWiki({ autoFix: true });
  assert.equal(result.totalPages, 4);
  assert.deepEqual(result.fixes, { outboundRebuilt: 3, inboundRebuilt: 2 });
  assert.deepEqual(result.issues.filter(issue => issue.type === 'broken-link').map(issue => issue.detail), [
    'Links to non-existent page: [[missing]]'
  ]);
  assert.ok(!result.issues.some(issue => issue.type === 'orphan' && issue.page === 'tea'));
  assert.ok(!result.issues.some(issue => issue.type === 'orphan' && issue.page === 'index'));
  assert.ok(result.issues.some(issue => issue.type === 'orphan' && issue.page === 'self'));
  assert.ok(result.issues.some(issue => issue.type === 'empty' && issue.page === 'empty'));
  assert.equal(result.issues.filter(issue => issue.type === 'stale').length, 4);
  const after = await prisma.wikiPage.findMany({ orderBy: { slug: 'asc' } });
  for (let i = 0; i < before.length; i++) {
    assert.equal(after[i].content, before[i].content);
    assert.equal(after[i].sourceChatIds, before[i].sourceChatIds);
    assert.deepEqual(after[i].updatedAt, before[i].updatedAt);
  }
  const tea = after.find(page => page.slug === 'tea');
  assert.deepEqual(JSON.parse(tea.inboundLinks), ['index']);
  assert.deepEqual(JSON.parse(tea.outboundLinks), []);
  const repeated = await service.lintWiki();
  assert.deepEqual(repeated.fixes, { outboundRebuilt: 0, inboundRebuilt: 0 });
  assert.deepEqual(repeated.issues, result.issues);
  assert.equal(await prisma.wikiLog.count({ where: { action: 'lint' } }), 2);
});

test('read-only lint reports broken content links even when metadata omits them and does not change pages', async () => {
  await prisma.wikiPage.create({ data: {
    slug: 'page', title: 'Page', content: '# Page\n[[missing]]', inboundLinks: 'null'
  } });
  const before = await prisma.wikiPage.findMany();
  const result = await service.lintWiki({ autoFix: false });
  assert.deepEqual(result.fixes, { outboundRebuilt: 0, inboundRebuilt: 0 });
  assert.equal(result.issues.filter(issue => issue.type === 'link-metadata').length, 2);
  assert.ok(result.issues.some(issue => issue.type === 'broken-link'));
  assert.deepEqual(await prisma.wikiPage.findMany(), before);
});

test('lint handles an empty wiki', async () => {
  assert.deepEqual(await service.lintWiki(), {
    totalPages: 0, issues: [], fixes: { outboundRebuilt: 0, inboundRebuilt: 0 }
  });
});

test('lint API honors fix=0 and fix=1 and returns explicit failures', async () => {
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/wiki', require('../routes/wiki'));
  app.use((error, req, res, next) => {
    res.status(500).json({ success: false, error: error.message });
  });
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const originalLint = WikiService.prototype.lintWiki;
  try {
    await prisma.wikiPage.createMany({ data: [
      { slug: 'index', title: 'Index', type: 'index', content: '# Index\n[[page]]' },
      { slug: 'page', title: 'Page', content: '# Page\nUseful information.' }
    ] });
    const url = `http://127.0.0.1:${server.address().port}/api/wiki/lint`;
    const preview = await (await fetch(`${url}?fix=0`, { method: 'POST' })).json();
    assert.equal(preview.success, true);
    assert.equal(preview.data.fixes.inboundRebuilt, 0);
    const fixed = await (await fetch(`${url}?fix=1`, { method: 'POST' })).json();
    assert.equal(fixed.success, true);
    assert.deepEqual(fixed.data.fixes, { outboundRebuilt: 1, inboundRebuilt: 1 });
    assert.deepEqual(fixed.data.issues, []);
    assert.equal((await prisma.wikiPage.findUnique({ where: { slug: 'page' } })).inboundLinks, '["index"]');
    WikiService.prototype.lintWiki = async () => { throw new Error('Wiki database unavailable'); };
    const failed = await fetch(`${url}?fix=1`, { method: 'POST' });
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).error, 'Wiki database unavailable');
  } finally {
    WikiService.prototype.lintWiki = originalLint;
    await new Promise(resolve => server.close(resolve));
  }
});
