const test = require('node:test');
const assert = require('node:assert/strict');
const { HistoryVideoAiReviewService, eventsNearDate, youtubeVideoUrl, historicalDate, confirmReview } = require('../services/historyVideoAiReviewService');
const GeminiService = require('../services/GeminiService');

test('automatic review processing stays disabled outside production', async t => {
  const original = process.env.NODE_ENV;
  t.after(() => {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  });
  for (const environment of [undefined, 'development', 'test']) {
    if (environment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = environment;
    const service = new HistoryVideoAiReviewService({
      historyVideoAiReview: { updateMany: async () => assert.fail('must not reset queued reviews') }
    }, () => assert.fail('must not call Gemini'));
    service.processQueue = async () => assert.fail('must not process reviews');
    await service.start();
    service.kick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service.started, false);
    assert.equal(service.running, false);
  }
});

test('production startup recovers interrupted reviews and starts processing', async t => {
  const original = process.env.NODE_ENV;
  t.after(() => {
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  });
  process.env.NODE_ENV = 'production';
  const resets = [];
  const service = new HistoryVideoAiReviewService({
    historyVideoAiReview: { updateMany: async args => { resets.push(args); return { count: 1 }; } }
  });
  let processed = false;
  service.processQueue = async () => { service.wake = false; processed = true; };
  await service.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(resets, [{ where: { status: 'processing' }, data: { status: 'queued' } }]);
  assert.equal(service.started, true);
  assert.equal(processed, true);
});

test('selects overlapping historical events within inclusive 100-year bounds, including BCE', () => {
  const events = [
    { id: 1, startDate: '-200-05-01', endDate: null },
    { id: 2, startDate: '-201-05-01', endDate: '-200-05-02' },
    { id: 3, startDate: '0001-05-01', endDate: null },
    { id: 4, startDate: '0001-05-02', endDate: null },
    { id: 5, startDate: '-201-05-01', endDate: null }
  ];
  assert.deepEqual(eventsNearDate(events, '-100-05-01').map(event => event.id), [1, 2, 3]);
  assert.throws(() => historicalDate('2023-02-29'), /Invalid historical date/);
  assert.equal(youtubeVideoUrl('https://youtu.be/abcdefghijk?t=3'), 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(youtubeVideoUrl('https://youtube.com.example.org/watch?v=abcdefghijk'), null);
});

test('existing prompt templates receive nearby event details and accept uncertain zero confidence', () => {
  const gemini = Object.create(GeminiService.prototype);
  const prompt = gemini.buildVideoAssignmentPrompt('https://youtu.be/abcdefghijk', '', '', [
    { title: 'Event', startDate: '1900', category: 'History', details: 'Specific details' }
  ], [{ name: 'History' }], '{{EXISTING_EVENTS}} {{SHARED_EVENT_DECISION_GUIDANCE}}', 'Custom decision rules');
  assert.match(prompt, /Specific details/);
  assert.match(prompt, /Custom decision rules/);
  const result = gemini.parseVideoAssignmentResponse('{"action":"UNCERTAIN","confidence":0,"reasoning":"Unknown"}', [], []);
  assert.equal(result.success, true);
  assert.equal(result.confidence, 0);
});

test('analyzes the video twice with configured prompts and leaves the suggestion for confirmation', async () => {
  const review = { id: 1, videoId: 7, status: 'queued', video: { id: 7, title: 'Video', url: 'https://youtu.be/abcdefghijk', eventId: null, deleted: false } };
  const events = [
    { id: 11, title: 'Near', startDate: '1900', endDate: null, category: 'History' },
    { id: 12, title: 'Far', startDate: '1600', endDate: null, category: 'History' }
  ];
  const calls = [];
  let promptArguments;
  const prisma = {
    historyVideoAiReview: {
      findFirst: async () => review.status === 'queued' ? review : null,
      updateMany: async ({ data }) => { Object.assign(review, data); return { count: 1 }; },
      update: async ({ data }) => { Object.assign(review, data); }
    },
    historicalEvent: { findMany: async () => events },
    historyCategory: { findMany: async () => [{ id: 1, name: 'History' }] },
    settings: { findUnique: async () => ({ videoAiPromptTemplate: 'custom video prompt', sharedEventDecisionPromptTemplate: 'custom shared prompt' }) }
  };
  const gemini = {
    isAvailable: async () => true,
    ai: { getGenerativeModel: options => {
      assert.equal(options.model, 'gemini-3.8-flash');
      return { generateContent: async parts => {
      calls.push(parts);
      return { response: { text: () => calls.length === 1
        ? '{"earliestDate":"1900"}'
        : '{"action":"ASSIGN_TO_EXISTING","confidence":0.9,"reasoning":"match","existingEventTitle":"Near"}' } };
      } };
    } },
    buildVideoAssignmentPrompt: (...args) => { promptArguments = args; return 'rendered prompt'; },
    parseVideoAssignmentResponse: () => ({ success: true, action: 'ASSIGN_TO_EXISTING', existingEvent: { id: 11 }, reasoning: 'match' })
  };
  const service = new HistoryVideoAiReviewService(prisma, () => gemini);
  await service.processQueue();
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].fileData.fileUri, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(calls[1][1].fileData.fileUri, calls[0][1].fileData.fileUri);
  assert.deepEqual(promptArguments[3].map(event => event.id), [11]);
  assert.deepEqual(promptArguments.slice(5), ['custom video prompt', 'custom shared prompt']);
  assert.equal(review.status, 'ready');
  assert.equal(review.video.eventId, null);
  assert.equal(JSON.parse(review.suggestion).existingEvent.id, 11);
});

test('records an analysis failure without applying an assignment', async () => {
  const review = { id: 2, videoId: 8, status: 'queued', video: { url: 'https://youtu.be/abcdefghijk', eventId: null, deleted: false } };
  const prisma = { historyVideoAiReview: {
    findFirst: async () => review.status === 'queued' ? review : null,
    updateMany: async ({ data }) => { Object.assign(review, data); return { count: 1 }; },
    update: async ({ data }) => { Object.assign(review, data); }
  } };
  const service = new HistoryVideoAiReviewService(prisma, () => ({ isAvailable: async () => false }));
  await service.processQueue();
  assert.equal(review.status, 'failed');
  assert.match(review.error, /not configured/);
  assert.equal(review.video.eventId, null);
});

test('confirmation applies a new event once and does not overwrite a manually assigned video', async () => {
  let state = {
    review: { id: 1, videoId: 7, initialEventId: null, status: 'ready', suggestion: JSON.stringify({
      action: 'CREATE_NEW_EVENT',
      newEventSuggestion: { title: 'Battle', startDate: '1900', endDate: null, category: 'History', details: 'Details' }
    }) },
    video: { id: 7, eventId: null, deleted: false },
    events: []
  };
  const prisma = { $transaction: async callback => {
    const draft = structuredClone(state);
    const tx = {
      historyVideoAiReview: {
        updateMany: async ({ where, data }) => {
          if (draft.review.id !== where.id || draft.review.status !== where.status) return { count: 0 };
          Object.assign(draft.review, data);
          return { count: 1 };
        },
        findUnique: async () => ({ ...draft.review, video: draft.video }),
        update: async ({ data }) => Object.assign(draft.review, data)
      },
      historyCategory: { findUnique: async () => ({ name: 'History' }) },
      historicalEvent: { create: async ({ data }) => {
        const event = { id: 10, ...data };
        draft.events.push(event);
        return event;
      } },
      historyVideo: { updateMany: async ({ data }) => {
        if (draft.video.eventId !== null || draft.video.deleted) return { count: 0 };
        Object.assign(draft.video, data);
        return { count: 1 };
      } },
      user_event_reviews: { updateMany: async () => ({ count: 0 }) }
    };
    const result = await callback(tx);
    state = draft;
    return result;
  } };
  await confirmReview(prisma, 1);
  assert.equal(state.video.eventId, 10);
  assert.equal(state.video.assignedByAI, true);
  assert.equal(state.review.status, 'applied');
  await assert.rejects(confirmReview(prisma, 1), /no longer available/);
  assert.equal(state.events.length, 1);
  state.review.status = 'ready';
  state.video.eventId = 99;
  await assert.rejects(confirmReview(prisma, 1), /assignment changed/);
  assert.equal(state.video.eventId, 99);
  assert.equal(state.review.status, 'ready');
  assert.equal(state.events.length, 1);
});

test('confirmation can replace the original assignment when it has not changed', async () => {
  const video = { id: 7, eventId: 44, deleted: false };
  const review = {
    id: 1, videoId: 7, initialEventId: 44, status: 'ready',
    suggestion: JSON.stringify({ action: 'ASSIGN_TO_EXISTING', existingEvent: { id: 55 } })
  };
  const prisma = { $transaction: async callback => callback({
    historyVideoAiReview: {
      updateMany: async () => ({ count: 1 }),
      findUnique: async () => ({ ...review, video }),
      update: async () => ({})
    },
    historicalEvent: { findUnique: async () => ({ id: 55, title: 'Suggested' }) },
    historyVideo: { updateMany: async ({ where, data }) => {
      assert.equal(where.eventId, 44);
      Object.assign(video, data);
      return { count: 1 };
    } },
    user_event_reviews: { updateMany: async () => ({ count: 0 }) }
  }) };
  await confirmReview(prisma, 1);
  assert.equal(video.eventId, 55);
  assert.equal(video.assignedByAI, true);
});
