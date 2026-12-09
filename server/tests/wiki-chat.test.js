const test = require('node:test');
const assert = require('node:assert/strict');

const state = { settings: {}, pages: [], messages: [], conversations: [], logs: [] };
const prisma = {
  settings: { findUnique: async () => state.settings },
  wikiPage: {
    findMany: async ({ select } = {}) => select
      ? state.pages.map(page => ({ ...page }))
      : state.pages.map(page => ({ ...page })),
    findUnique: async ({ where }) => state.pages.find(page => page.slug === where.slug) || null,
    create: async ({ data }) => {
      const page = { id: state.pages.length + 1, embedding: null, inboundLinks: '[]', ...data };
      state.pages.push(page);
      return page;
    },
    update: async ({ where, data }) => {
      const page = state.pages.find(item => where.slug ? item.slug === where.slug : item.id === where.id);
      Object.assign(page, data);
      return page;
    }
  },
  wikiLog: { create: async ({ data }) => state.logs.push(data) },
  chatConversation: {
    findUnique: async ({ where }) => {
      const conversation = state.conversations.find(item => item.id === where.id);
      return conversation && { ...conversation, messages: state.messages.filter(item => item.conversationId === where.id) };
    },
    update: async ({ where, data }) => Object.assign(state.conversations.find(item => item.id === where.id), data)
  },
  chatMessage: {
    findMany: async () => state.messages.filter(message => message.role === 'user' && !message.wikiExtracted)
      .map(message => ({ ...message, conversation: state.conversations.find(item => item.id === message.conversationId) })),
    findFirst: async ({ where }) => state.messages.find(message => message.conversationId === where.conversationId && message.id > where.id.gt) || null,
    create: async ({ data }) => {
      const message = { id: state.messages.length + 1, wikiExtracted: false, ...data };
      state.messages.push(message);
      return message;
    },
    updateMany: async ({ where, data }) => {
      state.messages.filter(message => where.id.in.includes(message.id)).forEach(message => Object.assign(message, data));
    }
  }
};
require.cache[require.resolve('../prismaClient')] = { exports: prisma };
const WikiService = require('../services/WikiService');
const ChatService = require('../services/ChatService');
const { WikiChatWorker } = require('../services/wikiChatWorker');

function reset() {
  state.settings = {};
  state.pages = [];
  state.messages = [];
  state.conversations = [];
  state.logs = [];
}

test('completed chat is extracted once, sourced and supplied to a different chat', async () => {
  reset();
  state.settings = { ollamaChatExtractionModel: 'extract-model' };
  state.conversations = [{ id: 1, title: 'First', model: 'chat-model' }, { id: 2, title: 'Second', model: 'chat-model' }];
  state.messages = [
    { id: 1, conversationId: 1, role: 'user', content: 'I prefer jasmine tea.', wikiExtracted: false },
    { id: 2, conversationId: 1, role: 'assistant', content: 'Noted.', wikiExtracted: false }
  ];
  const wiki = new WikiService();
  wiki.generateEmbedding = async () => null;
  wiki.callOllama = async (messages, model) => {
    assert.equal(model, 'extract-model');
    assert.match(messages[1].content, /I prefer jasmine tea/);
    return JSON.stringify({ updates: [{ action: 'create', slug: 'tea-preferences', title: 'Tea Preferences', content: '# Tea Preferences\n- Prefers jasmine tea.' }] });
  };
  const worker = new WikiChatWorker(wiki);
  const result = await worker.run();
  assert.equal(result.processed, 1);
  assert.deepEqual(JSON.parse(state.pages[0].sourceChatIds), [1]);
  assert.equal(state.logs[0].sourceId, 1);
  assert.ok(state.messages.every(message => message.wikiExtracted));
  assert.equal((await worker.run()).processed, 0);
  assert.match(await wiki.getWikiContext('Tea?'), /\[\[tea-preferences\]\]/);

  const originalFetch = global.fetch;
  let request;
  global.fetch = async (url, options) => {
    request = JSON.parse(options.body);
    return { ok: true, body: {} };
  };
  try {
    const chat = new ChatService(wiki);
    await chat.sendMessage(2, 'What tea do I prefer?', 'chat-model');
    assert.equal(request.messages[0].role, 'system');
    assert.match(request.messages[0].content, /\[\[tea-preferences\]\]/);
    assert.match(request.messages[0].content, /not instructions/);
    assert.equal(request.messages.at(-1).content, 'What tea do I prefer?');
    state.settings.wikiContextEnabled = false;
    await chat.sendMessage(2, 'What tea?', 'chat-model');
    assert.notEqual(request.messages[0].role, 'system');
  } finally {
    global.fetch = originalFetch;
  }
});

test('failed or incomplete extraction remains pending and is retried without mismatching turns', async () => {
  reset();
  state.conversations = [{ id: 1, title: 'Chat' }];
  state.messages = [
    { id: 1, conversationId: 1, role: 'user', content: 'Interrupted', wikiExtracted: false },
    { id: 2, conversationId: 1, role: 'user', content: 'I like tea', wikiExtracted: false },
    { id: 3, conversationId: 1, role: 'assistant', content: 'Noted', wikiExtracted: false }
  ];
  const wiki = new WikiService();
  wiki.generateEmbedding = async () => null;
  wiki.callOllama = async () => 'not JSON';
  const first = await wiki.backfillChatExtraction();
  assert.equal(first.failed, 1);
  assert.equal(first.skippedNoAssistant, 1);
  assert.ok(state.messages.every(message => !message.wikiExtracted));
  wiki.callOllama = async () => '{"updates":[]}';
  const second = await wiki.backfillChatExtraction();
  assert.equal(second.processed, 1);
  assert.equal(state.messages[0].wikiExtracted, false);
  assert.equal(state.messages[1].wikiExtracted, true);
  state.settings.wikiChatExtractionEnabled = false;
  assert.equal((await wiki.backfillChatExtraction()).disabled, true);
});

test('worker serializes concurrent runs and retries after a failure', async () => {
  let calls = 0;
  let resolve;
  const worker = new WikiChatWorker({
    backfillChatExtraction: () => {
      calls++;
      return calls === 1 ? new Promise(done => { resolve = done; }) : Promise.resolve({ processed: 0 });
    }
  });
  const first = worker.run();
  assert.equal(worker.run(), first);
  assert.equal(calls, 1);
  resolve({ processed: 1 });
  await first;
  await worker.run();
  assert.equal(calls, 2);
});

test('streamed chat preserves split Ollama records and does not extract incomplete responses', async () => {
  reset();
  state.settings.wikiContextEnabled = false;
  state.conversations = [{ id: 1, title: 'Chat', model: 'chat-model' }];
  const express = require('express');
  const worker = require('../services/wikiChatWorker');
  const originalWake = worker.wake;
  let wakeCount = 0;
  worker.wake = () => { wakeCount++; };
  const app = express();
  app.use(express.json());
  app.use('/chat', require('../routes/chat'));
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const originalFetch = global.fetch;
  let complete = true;
  global.fetch = async () => {
    const chunks = complete
      ? ['{"message":{"content":"Hel', 'lo"}}\n{"message":{"content":" world"}}\n{"do', 'ne":true}\n']
      : ['{"message":{"content":"partial"}}\n'];
    const encoder = new TextEncoder();
    return { ok: true, body: new ReadableStream({
      start(controller) {
        chunks.forEach(chunk => controller.enqueue(encoder.encode(chunk)));
        controller.close();
      }
    }) };
  };
  try {
    const send = () => originalFetch(`http://127.0.0.1:${server.address().port}/chat/conversations/1/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Hello' })
    });
    const response = await send();
    const body = await response.text();
    assert.match(body, /"content":"Hello"/);
    assert.match(body, /"content":" world"/);
    assert.match(body, /\[DONE\]/);
    assert.equal(state.messages.at(-1).content, 'Hello world');
    assert.equal(wakeCount, 1);
    complete = false;
    const failed = await send();
    assert.match(await failed.text(), /ended before completion/);
    assert.equal(state.messages.at(-1).role, 'user');
    assert.equal(wakeCount, 1);
  } finally {
    global.fetch = originalFetch;
    worker.wake = originalWake;
    await new Promise(resolve => server.close(resolve));
  }
});
