const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const express = require('express');
const HistoryPlusService = require('../services/historyPlusService');
const GeminiService = require('../services/GeminiService');
const errorHandler = require('../middleware/errorHandler');

test('PUT YouTube AI import assigns or creates events like Import JSON', async t => {
  let db;
  const reset = () => {
    db = {
      videos: [
        { id: 1, url: 'https://youtu.be/abcdefghijk?t=5', eventId: null, deleted: false, assignedByAI: false },
        { id: 2, url: 'https://www.youtube.com/watch?v=Assigned___', eventId: 10, deleted: false, assignedByAI: false },
        { id: 3, url: 'https://www.youtube.com/watch?v=DeletedVid1', eventId: null, deleted: true, assignedByAI: false }
      ],
      events: [
        { id: 10, title: 'Viking Age', hidden: false },
        { id: 11, title: 'Hidden Event', hidden: true },
        { id: 12, title: 'Duplicate', hidden: false },
        { id: 13, title: 'Duplicate', hidden: false }
      ],
      categories: [{ id: 1, name: 'Medieval History' }],
      reviews: [{ eventId: 10, reviewed: true, reviewedAt: new Date() }],
      aiReviews: [{ videoId: 1, status: 'ready' }]
    };
  };
  reset();
  const prisma = {
    historyVideo: {
      findMany: async ({ where }) => db.videos.filter(video => video.deleted === where.deleted && video.url.includes(where.url.contains)),
      updateMany: async ({ where, data }) => {
        const matches = db.videos.filter(video => video.id === where.id && video.eventId === where.eventId && video.deleted === where.deleted);
        matches.forEach(video => Object.assign(video, data));
        return { count: matches.length };
      },
      findUnique: async ({ where }) => {
        const video = db.videos.find(item => item.id === where.id);
        return { ...video, event: db.events.find(event => event.id === video.eventId) || null };
      }
    },
    historicalEvent: {
      findMany: async ({ where, take }) => db.events
        .filter(event => event.title === where.title && event.hidden === where.hidden).slice(0, take),
      create: async ({ data }) => {
        const event = { id: Math.max(...db.events.map(item => item.id)) + 1, hidden: false, ...data };
        db.events.push(event);
        return event;
      }
    },
    historyCategory: {
      findUnique: async ({ where }) => db.categories.find(category => category.name === where.name) || null,
      create: async ({ data }) => {
        const category = { id: db.categories.length + 1, ...data };
        db.categories.push(category);
        return category;
      }
    },
    user_event_reviews: { updateMany: async ({ where, data }) => {
      const matches = db.reviews.filter(review => review.eventId === where.eventId && review.reviewed === where.reviewed);
      matches.forEach(review => Object.assign(review, data));
      return { count: matches.length };
    } },
    historyVideoAiReview: { updateMany: async ({ where, data }) => {
      const matches = db.aiReviews.filter(review => review.videoId === where.videoId && where.status.in.includes(review.status));
      matches.forEach(review => Object.assign(review, data));
      return { count: matches.length };
    } },
    async $transaction(callback) {
      const snapshot = structuredClone(db);
      try {
        return await callback(this);
      } catch (error) {
        db = snapshot;
        throw error;
      }
    }
  };
  const service = Object.create(HistoryPlusService.prototype);
  service.prisma = prisma;

  const originalLoad = Module._load;
  let router;
  try {
    Module._load = function(request, ...args) {
      if (request === '../services/historyPlusService') return class { constructor() { return service; } };
      if (request === '../services/GeminiService') return class { constructor() { return Object.create(GeminiService.prototype); } };
      if (request === '@prisma/client') return { PrismaClient: class {} };
      return originalLoad.call(this, request, ...args);
    };
    delete require.cache[require.resolve('../routes/historyPlus')];
    router = require('../routes/historyPlus');
  } finally {
    Module._load = originalLoad;
  }
  const app = express();
  app.use(express.json());
  app.use('/api/history-plus', router);
  app.use(errorHandler);
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const originalConsoleError = console.error;
  console.error = () => {};
  t.after(() => { console.error = originalConsoleError; });
  const put = (youtubeId, body, contentType = 'application/json') => fetch(
    `http://127.0.0.1:${server.address().port}/api/history-plus/videos/youtube/${youtubeId}/ai-import`,
    { method: 'PUT', headers: { 'Content-Type': contentType }, body: typeof body === 'string' ? body : JSON.stringify(body) }
  );

  await t.test('assigns the matching visible event and resets its review status', async () => {
    reset();
    const response = await put('abcdefghijk', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Viking Age' });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.event.id, 10);
    assert.equal(body.data.video.eventId, 10);
    assert.equal(db.videos[0].assignedByAI, true);
    assert.equal(db.reviews[0].reviewed, false);
    assert.equal(db.aiReviews[0].status, 'dismissed');
  });

  await t.test('creates a category and event from wrapped raw text with unescaped detail quotes', async () => {
    reset();
    const response = await put('abcdefghijk', `{"suggestion":{"action":"CREATE_NEW_EVENT","newEventSuggestion":{
      "title":"Irish Viking Dynasty","startDate":"0795","endDate":"1014","category":"Irish History",
      "details":"The "Uí Ímair" dynasty"},"newCategorySuggestion":{"description":"Ireland"}}}`, 'text/plain');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.data.categoryCreated, true);
    assert.deepEqual(db.categories.at(-1), { id: 2, name: 'Irish History', description: 'Ireland', color: '#3B82F6' });
    assert.equal(db.events.at(-1).details, "The 'Uí Ímair' dynasty");
    assert.equal(db.videos[0].eventId, db.events.at(-1).id);
  });

  await t.test('rejects invalid input and unavailable targets without partial changes', async () => {
    const cases = [
      ['bad-id', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Viking Age' }, 400],
      ['abcdefghijk', { action: 'UNCERTAIN' }, 422],
      ['abcdefghijk', { action: 'CREATE_NEW_EVENT', newEventSuggestion: { title: 'X', startDate: '1000', endDate: '0900', category: 'New' } }, 400],
      ['abcdefghijk', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Hidden Event' }, 404],
      ['abcdefghijk', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Duplicate' }, 409],
      ['Assigned___', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Viking Age' }, 409],
      ['DeletedVid1', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Viking Age' }, 404],
      ['xxxxxxxxxxx', { action: 'ASSIGN_TO_EXISTING', existingEventTitle: 'Viking Age' }, 404]
    ];
    for (const [youtubeId, payload, status] of cases) {
      reset();
      const before = structuredClone(db);
      const response = await put(youtubeId, payload);
      assert.equal(response.status, status, `${youtubeId} ${JSON.stringify(payload)}`);
      assert.deepEqual(db, before);
    }
  });

  await t.test('rolls back a new category and event if assignment races with another update', async () => {
    reset();
    const updateMany = prisma.historyVideo.updateMany;
    prisma.historyVideo.updateMany = async () => ({ count: 0 });
    const before = structuredClone(db);
    try {
      const response = await put('abcdefghijk', {
        action: 'CREATE_NEW_EVENT',
        newEventSuggestion: { title: 'New Event', startDate: '1000', category: 'New Category' }
      });
      assert.equal(response.status, 409);
      assert.deepEqual(db, before);
    } finally {
      prisma.historyVideo.updateMany = updateMany;
    }
  });
});
