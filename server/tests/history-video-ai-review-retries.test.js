const test = require('node:test');
const assert = require('node:assert/strict');
const { HistoryVideoAiReviewService } = require('../services/historyVideoAiReviewService');

function apiError(status) {
  return Object.assign(new Error(`Gemini ${status}`), { status });
}

test('spaces requests and retries transient failures with bounded exponential backoff', async () => {
  const delays = [];
  const service = new HistoryVideoAiReviewService(null, undefined, async ms => delays.push(ms));
  const parts = [{ text: 'request' }];
  const result = {};
  let attempts = 0;
  const model = { generateContent: async input => {
    assert.equal(input, parts);
    attempts++;
    if (attempts === 1) throw apiError(503);
    if (attempts === 2) throw apiError(429);
    return result;
  } };

  assert.equal(await service.requestGemini(model, parts), result);
  assert.equal(attempts, 3);
  assert.ok(delays[0] >= 2000 && delays[0] < 3000);
  assert.ok(delays[1] >= 4000 && delays[1] < 5000);
  await service.requestGemini(model, parts);
  assert.equal(delays[2], 2000);
});

test('surfaces the final error after four retries and does not retry other errors', async () => {
  const delays = [];
  const service = new HistoryVideoAiReviewService(null, undefined, async ms => delays.push(ms));
  const unavailable = apiError(503);
  let attempts = 0;
  await assert.rejects(service.requestGemini({ generateContent: async () => {
    attempts++;
    throw unavailable;
  } }, []), error => error === unavailable);
  assert.equal(attempts, 5);
  assert.equal(delays.length, 4);
  for (let i = 0; i < delays.length; i++) {
    assert.ok(delays[i] >= 2000 * 2 ** i && delays[i] < 2000 * 2 ** i + 1000);
  }

  const invalid = apiError(400);
  attempts = 0;
  await assert.rejects(service.requestGemini({ generateContent: async () => {
    attempts++;
    throw invalid;
  } }, []), error => error === invalid);
  assert.equal(attempts, 1);
  assert.equal(delays.at(-1), 2000);
  assert.equal(delays.length, 5);
});

test('queue retries both requests and spaces requests across videos', async () => {
  const reviews = [1, 2].map(id => ({
    id, videoId: id, status: 'queued',
    video: { url: 'https://youtu.be/abcdefghijk', deleted: false }
  }));
  const prisma = {
    historyVideoAiReview: {
      findFirst: async () => reviews.find(review => review.status === 'queued'),
      updateMany: async ({ where, data }) => {
        Object.assign(reviews.find(review => review.id === where.id), data);
        return { count: 1 };
      },
      update: async ({ where, data }) => Object.assign(reviews.find(review => review.id === where.id), data)
    },
    historicalEvent: { findMany: async () => [] },
    historyCategory: { findMany: async () => [] },
    settings: { findUnique: async () => null }
  };
  let attempts = 0;
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async () => {
      attempts++;
      if (attempts === 1 || attempts === 3) throw apiError(503);
      const text = attempts === 2 || attempts === 5
        ? '{"earliestDate":"1900"}'
        : '{"action":"UNCERTAIN","confidence":0,"reasoning":"Unknown"}';
      return { response: { text: () => text } };
    } }) },
    buildVideoAssignmentPrompt: () => 'prompt',
    parseVideoAssignmentResponse: () => ({ success: true, action: 'UNCERTAIN' })
  };
  const delays = [];
  const service = new HistoryVideoAiReviewService(prisma, () => gemini, async ms => delays.push(ms));

  await service.processQueue();
  assert.deepEqual(reviews.map(review => review.status), ['ready', 'ready']);
  assert.equal(attempts, 6);
  assert.equal(delays.length, 5);
  assert.ok(delays[0] >= 2000 && delays[0] < 3000);
  assert.equal(delays[1], 2000);
  assert.ok(delays[2] >= 2000 && delays[2] < 3000);
  assert.deepEqual(delays.slice(3), [2000, 2000]);
});

test('queue records an exhausted 503 and continues to the next review', async () => {
  const reviews = [
    { id: 1, videoId: 1, status: 'queued', video: { url: 'https://youtu.be/abcdefghijk', deleted: false } },
    { id: 2, videoId: 2, status: 'queued', video: { deleted: true } }
  ];
  const prisma = { historyVideoAiReview: {
    findFirst: async () => reviews.find(review => review.status === 'queued'),
    updateMany: async ({ where, data }) => {
      Object.assign(reviews.find(review => review.id === where.id), data);
      return { count: 1 };
    },
    update: async ({ where, data }) => Object.assign(reviews.find(review => review.id === where.id), data)
  } };
  let attempts = 0;
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async () => {
      attempts++;
      throw apiError(503);
    } }) }
  };
  const service = new HistoryVideoAiReviewService(prisma, () => gemini, async () => {});

  await service.processQueue();
  assert.equal(attempts, 5);
  assert.equal(reviews[0].status, 'failed');
  assert.equal(reviews[0].error, 'Gemini 503');
  assert.equal(reviews[1].status, 'dismissed');
});
