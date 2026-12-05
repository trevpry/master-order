const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const createStatsAndUtilsRoutes = require('../routes/customOrders/statsAndUtils');

let directory;
let db;
let server;
let baseUrl;

before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-order-report-'));
  const databaseUrl = `file:${path.join(directory, 'test.db')}`;
  execFileSync(process.execPath, [
    require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
    path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
  ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
  db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
  const app = express();
  app.use('/api/custom-orders', createStatsAndUtilsRoutes(db));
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

test('report includes nested completed items, active and paused sessions, video links and the first unwatched item', async () => {
  const order = await db.customOrder.create({ data: { name: 'My / Order', description: 'A mixed media order' } });
  const sub = await db.customOrder.create({ data: { name: 'Part Two' } });
  const book = await db.book.create({ data: {
    title: 'The Book', author: 'A Writer', isbn: '9781234567890', pageCount: 300,
    bookOrbitMetadata: '{"subtitle":"A story"}',
    chapters: { create: { title: 'Chapter One', chapterNumber: 1, pageStart: 1, pageEnd: 20 } }
  }, include: { chapters: true } });
  const video = await db.customOrderItem.create({ data: {
    customOrderId: order.id, mediaType: 'webvideo', title: 'Watched video',
    webUrl: 'https://www.youtube.com/watch?v=abcdefghijk', webDescription: 'A useful video',
    isWatched: true, sortOrder: 1
  } });
  const reading = await db.customOrderItem.create({ data: {
    customOrderId: order.id, mediaType: 'book', title: book.title, bookId: book.id, sortOrder: 2
  } });
  await db.customOrderItem.create({ data: {
    customOrderId: order.id, mediaType: 'suborder', title: sub.name,
    referencedCustomOrderId: sub.id, sortOrder: 3
  } });
  const chapter = await db.customOrderItem.create({ data: {
    customOrderId: sub.id, mediaType: 'chapter', title: 'Chapter One',
    bookId: book.id, chapterId: book.chapters[0].id, sortOrder: 1
  } });
  await db.customOrderItem.create({ data: {
    customOrderId: sub.id, mediaType: 'comic', title: 'Read Comic', comicSeries: 'Comic Series',
    comicIssue: '5', isWatched: true, sortOrder: 2
  } });
  const startTime = new Date('2026-01-02T03:04:05.000Z');
  await db.watchLog.createMany({ data: [
    { mediaType: 'webvideo', activityType: 'watch', title: 'Watched video',
      customOrderItemId: video.id, startTime, endTime: startTime, isCompleted: true },
    { mediaType: 'book', activityType: 'read', title: 'The Book', customOrderItemId: reading.id,
      bookId: book.id, startTime, endTime: null, currentPage: 42, isCompleted: false },
    { mediaType: 'chapter', activityType: 'read', title: 'Chapter One', bookId: book.id,
      chapterId: book.chapters[0].id, startTime, endTime: startTime, isPaused: true, isCompleted: false },
    { mediaType: 'book', activityType: 'read', title: 'Old session', customOrderItemId: reading.id,
      bookId: book.id, startTime, endTime: startTime, isPaused: false, isCompleted: false },
    { mediaType: 'chapter', activityType: 'read', title: 'Unrelated linked session',
      customOrderItemId: chapter.id, bookId: book.id, startTime, endTime: startTime, isPaused: false }
  ] });

  const response = await fetch(`${baseUrl}/${order.id}/report.txt`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/plain/);
  assert.match(response.headers.get('content-disposition'), /attachment; filename="My-Order-report.txt"/);
  const text = await response.text();
  const completed = text.split('READ / WATCHED (2)')[1].split('CURRENTLY READING (2)')[0];
  const current = text.split('CURRENTLY READING (2)')[1].split('NEXT UP')[0];
  const next = text.split('NEXT UP')[1];
  assert.match(text, /CUSTOM ORDER REPORT: My \/ Order/);
  assert.match(text, /Description: A mixed media order/);
  assert.match(completed, /Item - Web Url: https:\/\/www\.youtube\.com\/watch\?v=abcdefghijk/);
  assert.match(completed, /Item - Web Description: A useful video/);
  assert.match(completed, /Activity history 1 - End Time: 2026-01-02T03:04:05.000Z/);
  assert.match(completed, /Order: My \/ Order > Part Two \(#3\)/);
  assert.match(completed, /Item - Comic Issue: 5/);
  assert.ok(completed.indexOf('Watched video') < completed.indexOf('Read Comic'));
  assert.match(current, /Reading session: Active/);
  assert.match(current, /Reading session: Paused/);
  assert.match(current, /Session - Current Page: 42/);
  assert.match(current, /Book - Author: A Writer/);
  assert.match(current, /Book - Book Orbit Metadata: \{"subtitle":"A story"\}/);
  assert.match(current, /Chapter - Page End: 20/);
  assert.doesNotMatch(current, /Old session|Unrelated linked session/);
  assert.match(next, /#2 The Book/);
  assert.doesNotMatch(next, /Chapter One/);
});

test('empty orders, invalid IDs and cyclic suborders are reported explicitly without mutations', async () => {
  const order = await db.customOrder.create({ data: { name: 'Empty' } });
  const empty = await fetch(`${baseUrl}/${order.id}/report.txt`);
  const text = await empty.text();
  assert.match(text, /READ \/ WATCHED \(0\)\n-+\nNone/);
  assert.match(text, /CURRENTLY READING \(0\)\n-+\nNone/);
  assert.match(text, /NEXT UP\n-+\nNone/);
  assert.equal((await fetch(`${baseUrl}/bad/report.txt`)).status, 400);
  assert.equal((await fetch(`${baseUrl}/2147483647/report.txt`)).status, 404);
  const cycle = await db.customOrderItem.create({ data: {
    customOrderId: order.id, mediaType: 'suborder', title: 'Cycle',
    referencedCustomOrderId: order.id, sortOrder: 1
  } });
  const failed = await fetch(`${baseUrl}/${order.id}/report.txt`);
  assert.equal(failed.status, 409);
  assert.match((await failed.json()).error, /circular/);
  assert.equal((await db.customOrderItem.findUnique({ where: { id: cycle.id } })).isWatched, false);
});

test('next up follows nested order position and ignores completed sub-order entries', async () => {
  const root = await db.customOrder.create({ data: { name: 'Root' } });
  const done = await db.customOrder.create({ data: { name: 'Completed sub-order' } });
  const next = await db.customOrder.create({ data: { name: 'Next sub-order' } });
  await db.customOrderItem.createMany({ data: [
    { customOrderId: root.id, mediaType: 'suborder', title: done.name, referencedCustomOrderId: done.id, isWatched: true, sortOrder: 1 },
    { customOrderId: root.id, mediaType: 'suborder', title: next.name, referencedCustomOrderId: next.id, sortOrder: 2 },
    { customOrderId: root.id, mediaType: 'webvideo', title: 'After sub-order', sortOrder: 3 },
    { customOrderId: done.id, mediaType: 'book', title: 'Not eligible', sortOrder: 1 },
    { customOrderId: next.id, mediaType: 'webvideo', title: 'Nested next', webUrl: 'https://example.com/video', sortOrder: 1 }
  ] });
  const response = await fetch(`${baseUrl}/${root.id}/report.txt`);
  assert.equal(response.status, 200);
  const nextSection = (await response.text()).split('NEXT UP')[1];
  assert.match(nextSection, /#1 Nested next/);
  assert.match(nextSection, /Order: Root > Next sub-order \(#2\)/);
  assert.match(nextSection, /https:\/\/example.com\/video/);
  assert.doesNotMatch(nextSection, /Not eligible|After sub-order/);
});
