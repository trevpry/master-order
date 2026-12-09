const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const BookOrbitService = require('../services/BookOrbitService');
const BookService = require('../services/BookService');
const BookIntegrationService = require('../services/BookIntegrationService');
const createBulkOperationsRoutes = require('../routes/customOrders/bulkOperations');
const createBookOrbitRouter = require('../routes/bookOrbit');

let server;
let url;
const previousKey = process.env.BOOKORBIT_API_KEY;
let rejectRequests = false;
let expectedKey = 'test-key';
const books = [
  { id: 1, title: 'The Book', authors: [{ name: 'Jane Doe' }], isbn13: '9781234567890',
    publisher: 'Publisher', publishedYear: 2020, description: 'Description', pageCount: 123,
    genres: ['History'], coverSource: 'extracted', folderPath: '/private/path' },
  { id: 2, title: 'The Book', authors: [{ name: 'Jane Doe' }], isbn13: '9781111111111' }
];
const pagedBooks = [
  { id: 1000, title: 'Paged', authors: [{ name: 'Jane Doe' }], isbn13: '9781111111111' },
  ...Array.from({ length: 199 }, (_, i) => ({ id: i + 1001, title: `Paged ${i}`, authors: [] })),
  { id: 1200, title: 'Paged', authors: [{ name: 'Jane Doe' }], isbn13: '9781234567890', publisher: 'Later page' }
];
const subtitleBooks = [
  { id: 1301, title: 'Valdor: Birth of the Imperium', authors: [{ name: 'Chris Wraight' }], publisher: 'Black Library' }
];

before(async () => {
  process.env.BOOKORBIT_API_KEY = 'test-key';
  server = http.createServer((req, res) => {
    if (req.headers['x-api-key'] !== expectedKey || rejectRequests) {
      res.writeHead(401).end();
      return;
    }
    const path = new URL(req.url, 'http://localhost');
    if (path.pathname === '/api/v1/books/query' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const query = JSON.parse(body);
        const { page, size } = query.pagination;
        const results = query.q === 'missing' ? [] : query.q === 'Paged' ? pagedBooks :
          query.q === 'Valdor' ? subtitleBooks : books;
        const items = results.slice(page * size, (page + 1) * size).map(book => ({
          id: book.id, title: book.title, authors: book.authors.map(author => author.name)
        }));
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ items, total: results.length, page, size }));
      });
    } else if (path.pathname === '/api/v1/books/1/cover') {
      res.writeHead(200, { 'content-type': 'image/jpeg' }).end('cover');
    } else {
      const book = [...books, ...pagedBooks, ...subtitleBooks].find(item => path.pathname === `/api/v1/books/${item.id}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(book));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  if (previousKey === undefined) delete process.env.BOOKORBIT_API_KEY;
  else process.env.BOOKORBIT_API_KEY = previousKey;
});

const prisma = {
  settings: { findUnique: async () => ({ bookOrbitUrl: url }) }
};

test('matches by title, author and ISBN and preserves bibliographic metadata without private paths', async () => {
  const service = new BookOrbitService(prisma);
  const result = await service.lookup({ title: 'the book', author: 'JANE DOE', isbn: '978-1-234567-89-0' });
  assert.equal(result.coverUrl, '/api/bookorbit/covers/1');
  assert.equal(result.publisher, 'Publisher');
  assert.equal(result.pageCount, 123);
  assert.deepEqual(JSON.parse(result.bookOrbitMetadata).genres, ['History']);
  assert.equal(JSON.parse(result.bookOrbitMetadata).folderPath, undefined);
  const cover = await service.cover(1);
  let contents = '';
  for await (const chunk of cover.data) contents += chunk;
  assert.equal(contents, 'cover');
});

test('no match falls back, while ambiguity and authentication failures are explicit', async () => {
  const service = new BookOrbitService(prisma);
  assert.equal(await service.lookup({ title: 'missing' }), null);
  assert.equal(await service.lookup({ title: 'The Book', author: 'Other Author' }), null);
  assert.equal(await service.lookup({ title: 'The Book', author: 'Jane Doe', isbn: '9999999999999' }), null);
  await assert.rejects(service.lookup({ title: 'The Book', author: 'Jane Doe' }), /Multiple BookOrbit books/);
  rejectRequests = true;
  try {
    await assert.rejects(service.lookup({ title: 'The Book' }), /HTTP 401/);
  } finally {
    rejectRequests = false;
  }
});

test('finds an ISBN match beyond the first page of BookOrbit results', async () => {
  const service = new BookOrbitService(prisma);
  const result = await service.lookup({ title: 'Paged', author: 'Jane Doe', isbn: '9781234567890' });
  assert.equal(result.publisher, 'Later page');
  assert.equal(JSON.parse(result.bookOrbitMetadata).id, 1200);
});

test('finds BookOrbit titles with colon subtitles without matching different authors or subtitles', async () => {
  const service = new BookOrbitService(prisma);
  assert.equal((await service.lookup({ title: 'Valdor', author: 'Chris Wraight' })).publisher, 'Black Library');
  assert.equal((await service.lookup({ title: 'Valdor: Birth of the Imperium', author: 'Chris Wraight' })).publisher, 'Black Library');
  assert.equal(await service.lookup({ title: 'Valdor', author: 'Another Author' }), null);
  assert.equal(await service.lookup({ title: 'Valdor: Another Story', author: 'Chris Wraight' }), null);
  subtitleBooks.push({ id: 1302, title: 'Valdor: Another Story', authors: [{ name: 'Chris Wraight' }] });
  try {
    await assert.rejects(service.lookup({ title: 'Valdor', author: 'Chris Wraight' }), /Multiple BookOrbit books/);
    subtitleBooks.push({ id: 1303, title: 'Valdor', authors: [{ name: 'Chris Wraight' }] });
    assert.equal(JSON.parse((await service.lookup({ title: 'Valdor', author: 'Chris Wraight' })).bookOrbitMetadata).id, 1303);
  } finally {
    subtitleBooks.splice(1);
  }
});

test('saved BookOrbit keys authenticate metadata and covers, refresh immediately, and can be cleared', async () => {
  const settings = { bookOrbitUrl: url, bookOrbitApiKey: 'saved-key' };
  const service = new BookOrbitService({ settings: { findUnique: async () => settings } });
  try {
    expectedKey = 'saved-key';
    const result = await service.lookup({ title: 'The Book', isbn: '9781234567890' });
    assert.equal(result.publisher, 'Publisher');
    settings.bookOrbitApiKey = 'rotated-key';
    expectedKey = 'rotated-key';
    const cover = await service.cover(1);
    let contents = '';
    for await (const chunk of cover.data) contents += chunk;
    assert.equal(contents, 'cover');
    settings.bookOrbitApiKey = null;
    expectedKey = 'test-key';
    assert.equal((await service.lookup({ title: 'The Book', isbn: '9781234567890' })).publisher, 'Publisher');
    delete process.env.BOOKORBIT_API_KEY;
    await assert.rejects(service.cover(1), { statusCode: 503 });
    await assert.rejects(service.lookup({ title: 'The Book' }), /API key is missing/);
  } finally {
    expectedKey = 'test-key';
    process.env.BOOKORBIT_API_KEY = 'test-key';
  }
});

test('book creation and existing-book refresh use BookOrbit only when requested', async () => {
  let stored;
  const db = {
    ...prisma,
    book: {
      findUnique: async () => null,
      findFirst: async () => stored || null,
      create: async ({ data }) => (stored = { id: 42, ...data }),
      update: async ({ data }) => (stored = { ...stored, ...data })
    }
  };
  const service = new BookService(db);
  const created = await service.createBook({ title: 'The Book', author: 'Jane Doe', isbn: '9781234567890' }, { enrichFromBookOrbit: true });
  assert.equal(created.publisher, 'Publisher');
  assert.equal(created.coverUrl, '/api/bookorbit/covers/1');
  stored.localArtworkPath = 'old.jpg';
  stored.publisher = 'Old';
  const refreshed = await service.createBook({ title: 'The Book', author: 'Jane Doe', isbn: '9781234567890' }, { enrichFromBookOrbit: true });
  assert.equal(refreshed.publisher, 'Publisher');
  assert.equal(refreshed.localArtworkPath, null);
});

test('custom-order and History Plus additions persist BookOrbit data and report failures', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bookorbit-test-'));
  const database = path.join(directory, 'test.db');
  const databaseUrl = `file:${database}`;
  let db;
  let appServer;
  try {
    execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
      path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
    ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
    db = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
    await db.settings.create({ data: { id: 1, bookOrbitUrl: url } });
    const order = await db.customOrder.create({ data: { name: 'Order', isActive: false } });
    const event = await db.historicalEvent.create({ data: { title: 'Event', startDate: '1900', category: 'History' } });
    const app = express();
    const settingsModule = { exports: {} };
    const settingsDependencies = {
      '../prismaClient': db, '../stashService': {}, './stash/shared': {},
      '../databaseUtils': { clearSettingsCache() {} }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'routes', 'settings.js'), 'utf8'), {
      module: settingsModule, console, URL,
      require: name => Object.hasOwn(settingsDependencies, name) ? settingsDependencies[name] : require(name)
    });
    const requests = [];
    let chaptarrFailure = false;
    const bookService = new BookService(db);
    bookService.chaptarr.ensureMonitored = async (book, orderName) => {
      requests.push({ book, orderName });
      if (chaptarrFailure) throw Object.assign(new Error('Chaptarr request failed'), { statusCode: 502 });
    };
    app.use(express.json());
    app.use('/api/settings', settingsModule.exports);
    app.use('/api/bookorbit', createBookOrbitRouter(db));
    app.use(createBulkOperationsRoutes(db, { bookService }));
    app.use(require('../middleware/errorHandler'));
    appServer = await new Promise(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const endpoint = `http://127.0.0.1:${appServer.address().port}/${order.id}/items`;
    const settingsUrl = `http://127.0.0.1:${appServer.address().port}/api/settings`;
    const saveSettings = settings => fetch(settingsUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings)
    });
    assert.equal((await saveSettings({ bookOrbitApiKey: ' test-key ', chaptarrApiKey: ' saved-chaptarr-key ' })).status, 200);
    let saved = await (await fetch(settingsUrl)).json();
    assert.equal(saved.bookOrbitApiKey, 'test-key');
    assert.equal(saved.chaptarrApiKey, 'saved-chaptarr-key');
    assert.equal((await saveSettings({ chaptarrApiKey: 'rotated-chaptarr-key' })).status, 200);
    saved = await db.settings.findUnique({ where: { id: 1 } });
    assert.equal(saved.bookOrbitApiKey, 'test-key');
    assert.equal(saved.chaptarrApiKey, 'rotated-chaptarr-key');
    for (const field of ['bookOrbitApiKey', 'chaptarrApiKey']) {
      for (const value of [42, {}, 'bad\nkey']) {
        assert.equal((await saveSettings({ [field]: value })).status, 400);
      }
    }
    assert.equal((await saveSettings({ bookOrbitApiKey: ' ', chaptarrApiKey: null })).status, 200);
    saved = await (await fetch(settingsUrl)).json();
    assert.equal(saved.bookOrbitApiKey, null);
    assert.equal(saved.chaptarrApiKey, null);
    assert.equal((await saveSettings({ bookOrbitApiKey: 'test-key', chaptarrApiKey: 'saved-chaptarr-key' })).status, 200);
    const add = body => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const response = await add({ mediaType: 'book', title: 'The Book', bookTitle: 'The Book', bookAuthor: 'Jane Doe', bookIsbn: '9781234567890' });
    assert.equal(response.status, 201);
    const orderItem = await db.customOrderItem.findFirst({ where: { customOrderId: order.id }, include: { book: true } });
    assert.equal(orderItem.book.publisher, 'Publisher');
    assert.equal(orderItem.book.coverUrl, '/api/bookorbit/covers/1');
    assert.equal(requests.length, 0);
    const requested = await add({ mediaType: 'book', title: 'missing', bookTitle: 'missing', bookAuthor: 'Unknown' });
    assert.equal(requested.status, 201);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].orderName, order.name);
    assert.equal(requests[0].book.title, 'missing');
    const requestedItem = await requested.json();
    const otherOrder = await db.customOrder.create({ data: { name: 'Other Order', isActive: false } });
    const linked = await fetch(`http://127.0.0.1:${appServer.address().port}/${otherOrder.id}/items`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaType: 'book', title: 'missing', bookTitle: 'missing', bookAuthor: 'Unknown', bookId: requestedItem.bookId })
    });
    assert.equal(linked.status, 201);
    assert.equal(requests[1].orderName, 'Other Order');
    assert.equal(requests[1].book.id, requestedItem.bookId);
    chaptarrFailure = true;
    const blocked = await add({ mediaType: 'book', title: 'Blocked', bookTitle: 'Blocked', bookAuthor: 'Unknown' });
    assert.equal(blocked.status, 502);
    chaptarrFailure = false;
    const appUrl = `http://127.0.0.1:${appServer.address().port}`;
    const image = await fetch(`${appUrl}${orderItem.book.coverUrl}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/jpeg');
    assert.equal(await image.text(), 'cover');
    assert.equal((await fetch(`${appUrl}/api/bookorbit/covers/0`)).status, 400);
    const history = new BookIntegrationService(db);
    await db.book.update({ where: { id: orderItem.bookId }, data: { publisher: 'Old' } });
    const link = await history.linkBookToEvent(orderItem.bookId, event.id);
    assert.equal(link.book.publisher, 'Publisher');
    const missing = await history.createHistoryPlusBook({ title: 'missing', author: 'Unknown' }, event.id);
    assert.equal(missing.title, 'missing');
    assert.equal(missing.bookOrbitMetadata, null);
    rejectRequests = true;
    chaptarrFailure = true;
    const manual = await add({ mediaType: 'book', title: 'Manual Book', bookTitle: 'Manual Book',
      bookAuthor: 'Manual Author', bookYear: 2020, bookPageCount: 123, manualBook: true });
    assert.equal(manual.status, 201);
    const manualItem = await db.customOrderItem.findUnique({ where: { id: (await manual.json()).id }, include: { book: true } });
    assert.equal(manualItem.book.title, 'Manual Book');
    assert.equal(manualItem.book.author, 'Manual Author');
    assert.equal(manualItem.book.publishYear, 2020);
    assert.equal(manualItem.book.pageCount, 123);
    assert.equal(manualItem.book.bookOrbitMetadata, null);
    const requestCount = requests.length;
    const reused = await fetch(`http://127.0.0.1:${appServer.address().port}/${otherOrder.id}/items`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mediaType: 'book', title: 'Manual Book', bookTitle: 'Manual Book', bookAuthor: 'Manual Author', manualBook: true })
    });
    assert.equal(reused.status, 201);
    assert.equal((await reused.json()).bookId, manualItem.bookId);
    assert.equal(requests.length, requestCount);
    const invalidManual = await add({ mediaType: 'book', title: 'Invalid', bookTitle: 'Invalid',
      bookAuthor: 'Author', manualBook: 'true' });
    assert.equal(invalidManual.status, 400);
    assert.match((await invalidManual.json()).error, /manualBook/);
    const failed = await add({ mediaType: 'book', title: 'Another', bookTitle: 'Another', bookAuthor: 'Unknown' });
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /BookOrbit request failed/);
    assert.equal(await db.customOrderItem.count({ where: { customOrderId: order.id } }), 3);
  } finally {
    rejectRequests = false;
    if (appServer) await new Promise(resolve => appServer.close(resolve));
    if (db) await db.$disconnect();
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      const file = database + suffix;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    fs.rmdirSync(directory);
  }
});
