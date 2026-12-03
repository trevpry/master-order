const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const { YouTubePlaylists } = require('../services/youtubePlaylists');
const CustomOrderYouTubePlaylistService = require('../services/CustomOrderYouTubePlaylistService');
const createBulkOperationsRoutes = require('../routes/customOrders/bulkOperations');

const playlistUrl = 'https://www.youtube.com/playlist?list=PLaaaaaaaaaa';
const continuation = { continuationItemRenderer: { continuationEndpoint: { continuationCommand: { token: 'NEXT' } } } };
const video = (id, title, isPlayable = true) => ({
  playlistVideoRenderer: { videoId: id, title: { simpleText: title }, isPlayable }
});
const firstPage = items => ({
  ok: true, text: async () => `<script>var ytInitialData = ${JSON.stringify({ contents: { items } })};</script>`
});
const nextPage = items => ({ ok: true, json: async () => ({ onResponseReceivedActions: [{ items }] }) });
let directory;
let db;

before(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'custom-order-playlist-'));
  const databaseUrl = `file:${path.join(directory, 'test.db')}`;
  execFileSync(process.execPath, [
    require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
    path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
  ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
  db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
});

after(async () => {
  if (db) await db.$disconnect();
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = path.join(directory, 'test.db') + suffix;
    if (fs.existsSync(file)) fs.unlinkSync(file);
  }
  fs.rmdirSync(directory);
});

test('playlist API preserves every entry in sequence, including repeats and videos already in the order', async () => {
  const order = await db.customOrder.create({ data: { name: 'Playlist Order' } });
  await db.customOrderItem.createMany({ data: [
    { customOrderId: order.id, mediaType: 'webvideo', title: 'Existing', webUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', sortOrder: 2 },
    { customOrderId: order.id, mediaType: 'book', title: 'Other media', sortOrder: 10 }
  ] });
  const calls = [];
  const youtube = new YouTubePlaylists({ fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return options.method === 'POST'
      ? nextPage([video('ccccccccccc', 'Third'), video('bbbbbbbbbbb', 'Repeated')])
      : firstPage([video('aaaaaaaaaaa', 'First'), video('bbbbbbbbbbb', 'Second'),
        video('ddddddddddd', 'Private video', false), continuation]);
  } });
  const app = express();
  app.use(express.json());
  app.use('/api/custom-orders', createBulkOperationsRoutes(db, {
    youtubePlaylistService: new CustomOrderYouTubePlaylistService(db, youtube)
  }));
  app.use(require('../middleware/errorHandler'));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/custom-orders/${order.id}/youtube-playlist`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ playlistUrl })
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { addedCount: 4, unavailableCount: 1 });
    const items = await db.customOrderItem.findMany({ where: { customOrderId: order.id }, orderBy: { sortOrder: 'asc' } });
    assert.deepEqual(items.map(item => item.title), ['Existing', 'Other media', 'First', 'Second', 'Third', 'Repeated']);
    assert.deepEqual(items.slice(2).map(item => [item.mediaType, item.webTitle, item.webUrl, item.sortOrder]), [
      ['webvideo', 'First', 'https://www.youtube.com/watch?v=aaaaaaaaaaa', 11],
      ['webvideo', 'Second', 'https://www.youtube.com/watch?v=bbbbbbbbbbb', 12],
      ['webvideo', 'Third', 'https://www.youtube.com/watch?v=ccccccccccc', 13],
      ['webvideo', 'Repeated', 'https://www.youtube.com/watch?v=bbbbbbbbbbb', 14]
    ]);
    assert.equal(JSON.parse(calls[1].options.body).continuation, 'NEXT');
    const repeated = await new CustomOrderYouTubePlaylistService(db, youtube).importPlaylist(order.id,
      'https://youtu.be/aaaaaaaaaaa?list=PLaaaaaaaaaa');
    assert.deepEqual(repeated, { addedCount: 4, unavailableCount: 1 });
    const allItems = await db.customOrderItem.findMany({ where: { customOrderId: order.id }, orderBy: { sortOrder: 'asc' } });
    assert.equal(allItems.length, 10);
    assert.deepEqual(allItems.slice(6).map(item => [item.webUrl, item.sortOrder]), [
      ['https://www.youtube.com/watch?v=aaaaaaaaaaa', 15],
      ['https://www.youtube.com/watch?v=bbbbbbbbbbb', 16],
      ['https://www.youtube.com/watch?v=ccccccccccc', 17],
      ['https://www.youtube.com/watch?v=bbbbbbbbbbb', 18]
    ]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('invalid inputs, private playlists and failed continuation reads never add a partial playlist', async () => {
  const order = await db.customOrder.create({ data: { name: 'Invalid Playlist Order' } });
  let requests = 0;
  const service = new CustomOrderYouTubePlaylistService(db, { getPlaylistVideos: async () => {
    requests++;
    return [];
  } });
  for (const url of ['not a URL', 'https://example.com/playlist?list=PLaaaaaaaaaa',
    'https://youtube.com/playlist?list=bad!', 'file:///playlist?list=PLaaaaaaaaaa']) {
    await assert.rejects(service.importPlaylist(order.id, url), { statusCode: 400 });
  }
  await assert.rejects(service.importPlaylist(0, playlistUrl), { statusCode: 400 });
  await assert.rejects(service.importPlaylist(999999, playlistUrl), { statusCode: 404 });
  assert.equal(requests, 0);
  await assert.rejects(service.importPlaylist(order.id, playlistUrl), { statusCode: 422 });
  const youtube = new YouTubePlaylists({ fetchImpl: async (_url, options) =>
    options.method === 'POST' ? { ok: false, status: 503 } : firstPage([video('aaaaaaaaaaa', 'First'), continuation])
  });
  await assert.rejects(new CustomOrderYouTubePlaylistService(db, youtube).importPlaylist(order.id, playlistUrl),
    { statusCode: 502 });
  assert.equal(await db.customOrderItem.count({ where: { customOrderId: order.id } }), 0);
});

test('unreadable continuation data and the pagination safety limit fail rather than truncating a full playlist', async () => {
  const malformed = new YouTubePlaylists({ fetchImpl: async (_url, options) =>
    options.method === 'POST' ? { ok: true, json: async () => ({}) } : firstPage([continuation])
  });
  await assert.rejects(malformed.getPlaylistVideos('PLaaaaaaaaaa'), /invalid playlist continuation/);
  let pages = 0;
  const endless = new YouTubePlaylists({ fetchImpl: async (_url, options) => {
    pages++;
    return options.method === 'POST' ? nextPage([continuation]) : firstPage([continuation]);
  } });
  await assert.rejects(endless.getPlaylistVideos('PLaaaaaaaaaa'), /pagination limit/);
  assert.equal(pages, 200);
});
