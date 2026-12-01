const test = require('node:test');
const assert = require('node:assert/strict');
const { HistoryVideoAiReviewService, historicalDate, eventsNearDate } = require('../services/historyVideoAiReviewService');
const GeminiService = require('../services/GeminiService');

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

for (const { returnedDate, expectedDate } of [
  { returnedDate: '1920-10', expectedDate: '1920-10' },
  { returnedDate: '12-31-950', expectedDate: '0950-12-31' },
  { returnedDate: '31-12-950', expectedDate: '0950-12-31' },
  { returnedDate: '950-12-31', expectedDate: '950-12-31' },
  { returnedDate: '2-29--001', expectedDate: '-0001-02-29' }
]) test(`queue accepts Gemini date ${returnedDate} and stores ${expectedDate}`, async () => {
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
    historicalEvent: { findMany: async () => [
      { id: 1, startDate: '0850-12-30' },
      { id: 2, startDate: '0850-12-31' },
      { id: 3, startDate: '1050-12-31' },
      { id: 4, startDate: '1051-01-01' }
    ] },
    historyCategory: { findMany: async () => [] },
    settings: { findUnique: async () => null }
  };
  let calls = 0;
  let promptEvents;
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async () => {
      calls++;
      const text = calls === 1 ? JSON.stringify({ earliestDate: returnedDate })
        : '{"action":"UNCERTAIN","confidence":0,"reasoning":"Unknown"}';
      return { response: { text: () => text } };
    } }) },
    buildVideoAssignmentPrompt: (url, title, description, events) => { promptEvents = events; return 'prompt'; },
    parseVideoAssignmentResponse: () => ({ success: true, action: 'UNCERTAIN' })
  };
  const service = new HistoryVideoAiReviewService(prisma, () => gemini, async () => {});

  await service.processQueue();
  assert.equal(calls, 2);
  assert.equal(review.status, 'ready');
  assert.equal(review.earliestDate, expectedDate);
  if (returnedDate === '12-31-950') {
    assert.deepEqual(promptEvents.map(event => event.id), [2, 3]);
  }
});

for (const { returnedDate, error } of [
  { returnedDate: '02-30-950', error: /Invalid historical date/ },
  { returnedDate: '02-03-950', error: /Ambiguous historical date/ }
]) test(`invalid or ambiguous Gemini date ${returnedDate} fails`, async () => {
  const review = {
    id: 1, videoId: 1, status: 'queued',
    video: { url: 'https://youtu.be/xacRtUDzJDQ', deleted: false }
  };
  const prisma = { historyVideoAiReview: {
    findFirst: async () => review.status === 'queued' ? review : null,
    updateMany: async ({ data }) => { Object.assign(review, data); return { count: 1 }; },
    update: async ({ data }) => Object.assign(review, data)
  } };
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async () => ({
      response: { text: () => JSON.stringify({ earliestDate: returnedDate }) }
    }) }) }
  };
  const service = new HistoryVideoAiReviewService(prisma, () => gemini, async () => {});

  await service.processQueue();
  assert.equal(review.status, 'failed');
  assert.match(review.error, error);
});

test('existing year-last event dates do not interrupt the video date search', () => {
  const events = [
    { id: 1, startDate: '01-01-900', endDate: '12-31-950' },
    { id: 2, startDate: '01-01-1200', endDate: null }
  ];
  assert.deepEqual(eventsNearDate(events, '950').map(event => event.id), [1]);
});

test('date requests use each attached video without a concrete example date', async () => {
  const reviews = [
    { id: 1, videoId: 1, status: 'queued', video: { url: 'https://youtu.be/NVPPRFdGPi0', title: 'The Maya', deleted: false } },
    { id: 2, videoId: 2, status: 'queued', video: { url: 'https://youtu.be/xacRtUDzJDQ', title: 'Vikings in Ireland', deleted: false } }
  ];
  const prisma = { historyVideoAiReview: {
    findFirst: async () => reviews.find(review => review.status === 'queued'),
    updateMany: async ({ where, data }) => {
      Object.assign(reviews.find(review => review.id === where.id), data);
      return { count: 1 };
    },
    update: async ({ where, data }) => Object.assign(reviews.find(review => review.id === where.id), data)
  } };
  const requests = [];
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async parts => {
      requests.push(parts);
      return { response: { text: () => '{"earliestDate":null,"reasoning":"Cannot access video"}' } };
    } }) }
  };
  await new HistoryVideoAiReviewService(prisma, () => gemini, async () => {}).processQueue();

  assert.equal(requests.length, 2);
  for (let i = 0; i < requests.length; i++) {
    const [prompt, video] = requests[i];
    assert.ok(prompt.text.includes(reviews[i].video.title));
    assert.ok(prompt.text.includes(video.fileData.fileUri));
    assert.equal(video.fileData.fileUri, reviews[i].video.url.replace('https://youtu.be/', 'https://www.youtube.com/watch?v='));
    assert.doesNotMatch(prompt.text, /\d{3,}/);
    assert.match(prompt.text, /Do not invent a month or day/);
    assert.match(prompt.text, /cannot access the video/);
    assert.equal(reviews[i].status, 'failed');
  }
});

for (const { startDate, endDate, status, error } of [
  { startDate: '01-01-900', endDate: '12-31-950', status: 'ready' },
  { startDate: '01-01-960', endDate: '12-31-950', status: 'failed', error: /ending before it starts/ },
  { startDate: '02-30-900', endDate: '12-31-950', status: 'failed', error: /Invalid historical date/ }
]) test(`proposed event dates ${startDate} to ${endDate} are normalized and validated`, async () => {
  const review = {
    id: 1, videoId: 1, status: 'queued',
    video: { url: 'https://youtu.be/NVPPRFdGPi0', deleted: false }
  };
  const prisma = {
    historyVideoAiReview: {
      findFirst: async () => review.status === 'queued' ? review : null,
      updateMany: async ({ data }) => { Object.assign(review, data); return { count: 1 }; },
      update: async ({ data }) => Object.assign(review, data)
    },
    historicalEvent: { findMany: async () => [] },
    historyCategory: { findMany: async () => [{ id: 1, name: 'History' }] },
    settings: { findUnique: async () => null }
  };
  let calls = 0;
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: () => ({ generateContent: async () => {
      calls++;
      const result = calls === 1 ? { earliestDate: '900' } : {
        action: 'CREATE_NEW_EVENT', confidence: 0.8, reasoning: 'Supported by the video',
        newEventSuggestion: { title: 'Historical event', startDate, endDate, category: 'History', details: 'Video subject' }
      };
      return { response: { text: () => JSON.stringify(result) } };
    } }) },
    buildVideoAssignmentPrompt: () => 'prompt',
    parseVideoAssignmentResponse: GeminiService.prototype.parseVideoAssignmentResponse
  };
  await new HistoryVideoAiReviewService(prisma, () => gemini, async () => {}).processQueue();

  assert.equal(review.status, status);
  if (error) {
    assert.match(review.error, error);
  } else {
    const suggestion = JSON.parse(review.suggestion);
    assert.equal(suggestion.newEventSuggestion.startDate, '0900-01-01');
    assert.equal(suggestion.newEventSuggestion.endDate, '0950-12-31');
  }
});
