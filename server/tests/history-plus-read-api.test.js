const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');
const HistoryPlusService = require('../services/historyPlusService');
const GeminiService = require('../services/GeminiService');

test('History Plus read APIs return the latest YouTube video and nearby events', async t => {
  const service = Object.create(HistoryPlusService.prototype);
  let videos = [];
  let events = [];
  let failDatabase = false;
  const videoQueries = [];
  service.prisma = {
    historyVideo: { findMany: async query => {
      if (failDatabase) throw new Error('Database unavailable');
      videoQueries.push(query);
      assert.deepEqual(query.where, { deleted: false });
      assert.deepEqual(query.orderBy, [{ createdAt: 'desc' }, { id: 'desc' }]);
      return videos.filter(video => !video.deleted)
        .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
        .slice(query.skip, query.skip + query.take);
    } },
    historicalEvent: { findMany: async () => {
      if (failDatabase) throw new Error('Database unavailable');
      return events;
    } }
  };
  const originalLoad = Module._load;
  let router;
  try {
    Module._load = function(request, ...args) {
      if (request === '../services/historyPlusService') return class { constructor() { return service; } };
      if (request === '../services/GeminiService') return class { constructor() { return Object.create(GeminiService.prototype); } };
      if (request === '@prisma/client') return { PrismaClient: class {} };
      return originalLoad.call(this, request, ...args);
    };
    router = require('../routes/historyPlus');
  } finally {
    Module._load = originalLoad;
  }
  const app = express();
  app.use('/api/history-plus', router);
  app.use((error, req, res, next) => res.status(500).json({ error: error.message }));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/history-plus`;

  await t.test('latest is ordered by addition time then ID, not publication time', async () => {
    const createdAt = new Date('2026-01-02T03:04:05Z');
    videos = [
      { id: 1, url: 'https://youtu.be/abcdefghijk', createdAt, publishedAt: new Date('2026-01-01') },
      { id: 2, url: 'https://www.youtube.com/watch?v=NVPPRFdGPi0', createdAt, publishedAt: new Date('2000-01-01') },
      { id: 3, url: 'https://youtube.com/watch?v=xacRtUDzJDQ', createdAt, deleted: true },
      { id: 4, url: 'https://youtube.com.example.org/watch?v=abcdefghijk', createdAt },
      { id: 5, url: 'https://youtube.com/@channel', createdAt }
    ];
    const response = await fetch(`${base}/videos/latest-youtube`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.success, true);
    assert.equal(body.data.id, 2);
    assert.equal(body.data.url, videos[1].url);
    assert.equal(body.data.createdAt, createdAt.toISOString());
  });

  await t.test('latest searches beyond a batch of non-YouTube videos and returns 404 when absent', async () => {
    videos = Array.from({ length: 101 }, (_, id) => ({
      id: id + 2, url: 'https://example.org/video', createdAt: new Date('2026-01-02')
    }));
    videos.push({ id: 1, url: 'https://youtu.be/abcdefghijk', createdAt: new Date('2026-01-01') });
    videoQueries.length = 0;
    let response = await fetch(`${base}/videos/latest-youtube`);
    assert.equal((await response.json()).data.id, 1);
    assert.deepEqual(videoQueries.map(query => query.skip), [0, 100]);
    videos = [];
    response = await fetch(`${base}/videos/latest-youtube`);
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'No YouTube videos found' });
  });

  await t.test('window includes boundaries and overlapping spans, including hidden events', async () => {
    events = [
      { id: 1, startDate: '0850-01-01', endDate: null },
      { id: 2, startDate: '1050-12-31', endDate: null },
      { id: 3, startDate: '0800', endDate: '0900', hidden: true, details: 'Overlapping event' },
      { id: 4, startDate: '0849-12-31', endDate: null },
      { id: 5, startDate: '1051-01-01', endDate: null }
    ];
    const response = await fetch(`${base}/events/near-year?year=950`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.data, events.slice(0, 3));
    assert.equal(body.success, true);
  });

  await t.test('BCE window crosses directly from 1 BCE to 1 CE and empty results are valid', async () => {
    events = [
      { id: 1, startDate: '-200' },
      { id: 2, startDate: '0001-12-31' },
      { id: 3, startDate: '0002' },
      { id: 4, startDate: '-201' }
    ];
    const response = await fetch(`${base}/events/near-year?year=-100`);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).data.map(event => event.id), [1, 2]);
    events = [];
    assert.deepEqual(await (await fetch(`${base}/events/near-year?year=950`)).json(), { success: true, data: [] });
  });

  await t.test('invalid or missing years return 400, not the dynamic event route', async () => {
    for (const query of ['', '?year=', '?year=0', '?year=950.5', '?year=950AD', '?year=1e3',
      '?year=950&year=951', '?year[]=950', '?year[toString]=950', '?year=100000001']) {
      const response = await fetch(`${base}/events/near-year${query}`);
      assert.equal(response.status, 400, query);
      assert.match((await response.json()).error, /year must be/);
    }
  });

  await t.test('invalid stored dates surface errors instead of incomplete event results', async () => {
    events = [{ id: 1, startDate: 'unknown' }];
    const response = await fetch(`${base}/events/near-year?year=950`);
    assert.equal(response.status, 500);
    assert.match((await response.json()).error, /Invalid historical date/);
  });

  await t.test('database failures propagate rather than returning empty success responses', async () => {
    failDatabase = true;
    for (const path of ['/videos/latest-youtube', '/events/near-year?year=950']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 500);
      assert.deepEqual(await response.json(), { error: 'Database unavailable' });
    }
  });
});
