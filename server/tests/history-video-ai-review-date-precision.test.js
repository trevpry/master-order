const test = require('node:test');
const assert = require('node:assert/strict');
const { HistoryVideoAiReviewService, historicalDate, eventsNearDate } = require('../services/historyVideoAiReviewService');

test('year-month dates use the first or last day of the month', () => {
  assert.deepEqual(historicalDate('1920-10'), { year: 1920, month: 10, day: 1 });
  assert.deepEqual(historicalDate('1920-10', true), { year: 1920, month: 10, day: 31 });
  assert.equal(historicalDate('1900-02', true).day, 28);
  assert.equal(historicalDate('2000-02', true).day, 29);
  assert.deepEqual(historicalDate('-1-02', true), { year: -1, month: 2, day: 29 });
  for (const date of ['1920-00', '1920-13', '1920-2', '1920-02-30']) {
    assert.throws(() => historicalDate(date, true), /Invalid historical date/);
  }
});

test('year-month event window includes the entire month at each boundary', () => {
  const dates = ['1820-09-30', '1820-10-01', '2020-10-31', '2020-11-01'];
  const events = dates.map((date, id) => ({ id, startDate: date, endDate: null }));
  assert.deepEqual(eventsNearDate(events, '1920-10').map(event => event.id), [1, 2]);
});

test('queue accepts a year-month Gemini response and retains its precision', async () => {
  const review = {
    id: 1, videoId: 1, status: 'queued',
    video: { url: 'https://youtu.be/n1fh0Q8_KPc', deleted: false }
  };
  const prisma = {
    historyVideoAiReview: {
      findFirst: async () => review.status === 'queued' ? review : null,
      updateMany: async ({ data }) => { Object.assign(review, data); return { count: 1 }; },
      update: async ({ data }) => Object.assign(review, data)
    },
    historicalEvent: { findMany: async () => [] },
    historyCategory: { findMany: async () => [] },
    settings: { findUnique: async () => null }
  };
  let calls = 0;
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async () => {
      calls++;
      const text = calls === 1 ? '{"earliestDate":"1920-10"}'
        : '{"action":"UNCERTAIN","confidence":0,"reasoning":"Unknown"}';
      return { response: { text: () => text } };
    } }) },
    buildVideoAssignmentPrompt: () => 'prompt',
    parseVideoAssignmentResponse: () => ({ success: true, action: 'UNCERTAIN' })
  };
  const service = new HistoryVideoAiReviewService(prisma, () => gemini, async () => {});

  await service.processQueue();
  assert.equal(calls, 2);
  assert.equal(review.status, 'ready');
  assert.equal(review.earliestDate, '1920-10');
});
