const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ChaptarrService = require('../services/ChaptarrService');

let server;
let baseUrl;
let state;
const previousKey = process.env.CHAPTARR_API_KEY;
const root = {
  path: '/ebooks', isEffectiveDefaultEbook: true,
  ebook: { qualityProfileId: 3, metadataProfileId: 4, tags: [8] }
};
const remote = {
  title: 'Missing Book', foreignBookId: 'hc:100', mediaType: 'ebook',
  author: { authorName: 'An Author', foreignAuthorId: 'hc:200' },
  editions: [{ isbn13: '9781234567890' }]
};
const existingAuthor = {
  id: 20, authorName: 'An Author', foreignAuthorId: 'hc:200',
  ebookQualityProfileId: 3, ebookMetadataProfileId: 4, ebookRootFolderPath: '/ebooks',
  monitored: false, ebookMonitored: false, ebookTags: [7], audiobookTags: [9],
  ebookMonitorNewItems: 'new'
};
const book = { title: 'Missing Book', author: 'An Author', isbn: '9781234567890' };

before(async () => {
  process.env.CHAPTARR_API_KEY = 'test-chaptarr-key';
  server = http.createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : undefined;
    const url = new URL(req.url, 'http://localhost');
    state.requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), body });
    if (state.disconnect) {
      req.socket.destroy();
      return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.headers['x-api-key'] !== (state.apiKey || 'test-chaptarr-key') || state.fail) {
      res.writeHead(401).end('{}');
      return;
    }
    let result;
    if (url.pathname === '/chaptarr/api/v1/book/lookup') result = state.lookupByTerm?.[url.searchParams.get('term')] ?? state.lookup;
    else if (url.pathname === '/chaptarr/api/v1/book' && req.method === 'GET') {
      if (!url.searchParams.has('authorId')) {
        res.writeHead(500).end('{}');
        return;
      }
      result = state.library;
    } else if (url.pathname === '/chaptarr/api/v1/book/paged') {
      const offset = Number(url.searchParams.get('offset'));
      const pageSize = Number(url.searchParams.get('pageSize'));
      result = state.pages?.[offset] || {
        records: state.library.slice(offset, offset + pageSize),
        totalCount: state.library.length, offset, pageSize
      };
    }
    else if (url.pathname === '/chaptarr/api/v1/book/30' && req.method === 'GET') {
      result = state.bookDetail || [...state.library, ...state.lookup].find(item => item.id === 30);
    } else if (url.pathname === '/chaptarr/api/v1/author' && req.method === 'GET') result = state.authors;
    else if (url.pathname === '/chaptarr/api/v1/author/20') {
      if (req.method === 'PUT') {
        state.authors = [body];
        res.statusCode = 202;
      }
      result = state.authors[0];
    } else if (url.pathname === '/chaptarr/api/v1/rootfolder') result = state.roots;
    else if (url.pathname === '/chaptarr/api/v1/tag') {
      if (req.method === 'POST') {
        result = { id: 10, label: body.label.toLowerCase() };
        state.tags.push(result);
      } else result = state.tags;
    } else if (url.pathname === '/chaptarr/api/v1/book' || url.pathname === '/chaptarr/api/v1/book/30') {
      if (state.pending) {
        res.statusCode = 202;
        result = { pendingId: 99 };
      } else {
        result = { ...body, id: 30, authorId: 20 };
        state.lookup = [result];
        state.library = [result];
        state.authors = [{ ...body.author, id: 20 }];
        if (state.dropTag) state.authors[0].ebookTags = [];
        res.statusCode = req.method === 'POST' ? 201 : 202;
      }
    } else {
      res.writeHead(404).end('{}');
      return;
    }
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/chaptarr`;
});

beforeEach(() => {
  state = { requests: [], lookup: [structuredClone(remote)], library: [], authors: [], roots: [root], tags: [] };
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  if (previousKey === undefined) delete process.env.CHAPTARR_API_KEY;
  else process.env.CHAPTARR_API_KEY = previousKey;
});

function service(settings = { chaptarrUrl: baseUrl, bookOrbitUrl: 'http://bookorbit' }) {
  return new ChaptarrService({ settings: { findUnique: async () => settings } });
}

test('adds a monitored ebook with default root profiles and the order tag', async () => {
  await service().ensureMonitored(book, 'Parent Custom Order');
  assert.equal(state.requests[0].path, '/chaptarr/api/v1/author');
  const lookup = state.requests.find(request => request.path.endsWith('/book/lookup'));
  assert.deepEqual(lookup.query, { term: 'isbn:9781234567890', mediaType: 'ebook' });
  const added = state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body;
  assert.equal(added.monitored, true);
  assert.equal(added.ebookMonitored, true);
  assert.equal(added.addOptions.monitorBook, true);
  assert.equal(added.author.ebookQualityProfileId, 3);
  assert.equal(added.author.ebookMetadataProfileId, 4);
  assert.equal(added.author.ebookRootFolderPath, '/ebooks');
  assert.deepEqual(added.author.ebookTags, [8, 10]);
  assert.equal(added.author.addOptions.ebookMonitor, 'none');
  assert.deepEqual(state.tags, [{ id: 10, label: 'parent custom order' }]);
});

test('ISBN identifies War Crimes despite Chaptarr using the full franchise title', async () => {
  state.lookup = [{
    ...remote, title: 'World of Warcraft: War Crimes',
    author: { authorName: 'Christie Golden', foreignAuthorId: 'hc:200' },
    editions: [{ isbn13: '9781451684483' }]
  }];
  await service().ensureMonitored({ title: 'War crimes', author: 'Christie Golden', isbn: '9781451684483' }, 'Warcraft');
  const added = state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body;
  assert.equal(added.title, 'World of Warcraft: War Crimes');
  assert.equal(added.monitored, true);
  assert.deepEqual(added.author.ebookTags, [8, 10]);
  assert.equal(state.requests.filter(request => request.path.endsWith('/book/lookup')).length, 1);
});

test('matches a main title and colon subtitle in either direction, including existing books and edition titles', async () => {
  state.authors = [structuredClone(existingAuthor)];
  state.library = [{ ...remote, id: 30, authorId: 20, title: 'Valdor: Birth of the Imperium', editions: [] }];
  state.tags = [{ id: 10, label: 'order' }];
  await service().ensureMonitored({ title: 'Valdor', author: book.author }, 'Order');
  assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup') || request.method === 'POST'), false);
  assert.equal(state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/book/30')).body.monitored, true);

  for (const [title, candidate] of [
    ['Valdor: Birth of the Imperium', { ...remote, title: 'Valdor', editions: [] }],
    ['Valdor', { ...remote, title: 'Different work', editions: [{ title: 'Valdor: Birth of the Imperium' }] }]
  ]) {
    state.requests = [];
    state.library = [];
    state.lookup = [candidate];
    await service().ensureMonitored({ title, author: book.author }, 'Order');
    assert.equal(state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body.title, candidate.title);
  }
  state.requests = [];
  state.library = [];
  state.lookup = [{ ...remote, title: 'Valdor: Birth of the Imperium', editions: [] }];
  await service().ensureMonitored({ title: 'Valdor' }, 'Order');
  assert.equal(state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body.title,
    'Valdor: Birth of the Imperium');
});

test('subtitle matches reject different authors and ambiguous books, and exact titles take priority', async () => {
  const first = { ...remote, title: 'Valdor: Birth of the Imperium', editions: [] };
  for (const candidates of [
    [first, { ...first, title: 'Valdor: Another Story', foreignBookId: 'other' }],
    [{ ...first, author: { ...first.author, authorName: 'Someone Else' } }]
  ]) {
    state.requests = [];
    state.lookup = candidates;
    await assert.rejects(service().ensureMonitored({ title: 'Valdor', author: book.author }, 'Order'), { statusCode: 422 });
    assert.equal(state.requests.some(request => request.method !== 'GET'), false);
  }
  state.requests = [];
  state.lookup = [first, { ...first, title: 'Valdor' }];
  await service().ensureMonitored({ title: 'Valdor' }, 'Order');
  assert.equal(state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body.title, 'Valdor');
});

test('a full colon title retries the main title when the provider search returns no result', async () => {
  state.lookupByTerm = {
    'Valdor: Birth of the Imperium': [],
    Valdor: [{ ...remote, title: 'Valdor', editions: [] }]
  };
  await service().ensureMonitored({ title: 'Valdor: Birth of the Imperium', author: book.author }, 'Order');
  assert.deepEqual(state.requests.filter(request => request.path.endsWith('/book/lookup')).map(request => request.query.term),
    ['Valdor: Birth of the Imperium', 'Valdor']);
  assert.equal(state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body.title, 'Valdor');
});

test('an ISBN10 match outranks a same-title local book with a different ISBN13', async () => {
  state.authors = [structuredClone(existingAuthor)];
  state.lookup = [
    { ...remote, id: 30, authorId: 20, editions: [{ isbn13: '9781111111111' }] },
    { ...remote, title: 'Franchise: Missing Book', editions: [{ isbn13: '9781234567890', isbn10: '123456789X' }] }
  ];
  await service().ensureMonitored({ ...book, isbn: '1-234567-89-X' }, 'Order');
  const added = state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body;
  assert.equal(added.title, 'Franchise: Missing Book');
});

test('empty ISBN lookup falls back to title search with author-checked franchise and edition titles', async () => {
  const canonical = { ...remote, title: 'World of Warcraft: War Crimes', editions: [] };
  const decoys = [
    { ...canonical, title: 'World of Warcraft: War Crimes and Punishment' },
    { ...canonical, author: { ...remote.author, authorName: 'Someone Else' } }
  ];
  for (const candidate of [canonical, { ...canonical, title: 'Provider Work Title', editions: [{ title: 'War Crimes' }] }]) {
    state.requests = [];
    state.library = [];
    state.lookupByTerm = { 'isbn:9781234567890': [], 'War crimes': [candidate, ...decoys] };
    await service().ensureMonitored({ ...book, title: 'War crimes' }, 'Order');
    assert.deepEqual(state.requests.filter(request => request.path.endsWith('/book/lookup')).map(request => request.query.term),
      ['isbn:9781234567890', 'War crimes']);
    const added = state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body;
    assert.equal(added.title, candidate.title);
  }
});

test('title fallback still rejects ambiguous franchise titles and unverified authors before writes', async () => {
  const canonical = { ...remote, title: 'World of Warcraft: War Crimes', editions: [] };
  for (const [lookup, author] of [
    [[canonical, { ...canonical, foreignBookId: 'hc:101' }], book.author],
    [[canonical], 'Other Author'],
    [[canonical], undefined]
  ]) {
    state.requests = [];
    state.lookupByTerm = { 'isbn:9781234567890': [], 'War crimes': lookup };
    await assert.rejects(service().ensureMonitored({ ...book, title: 'War crimes', author }, 'Order'), { statusCode: 422 });
    assert.equal(state.requests.some(request => request.method !== 'GET'), false);
  }
});

test('existing books are monitored and tagged without duplication or losing author tags', async () => {
  state.authors = [structuredClone(existingAuthor)];
  state.lookup = [{ ...remote, id: 30, authorId: 20, monitored: false }];
  state.tags = [{ id: 10, label: 'parent custom order' }];
  await service().ensureMonitored(book, 'Parent Custom Order');
  await service().ensureMonitored(book, 'Parent Custom Order');
  assert.equal(state.requests.filter(request => request.method === 'POST').length, 0);
  const author = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/author/20')).body;
  assert.deepEqual(author.ebookTags, [7, 10]);
  assert.deepEqual(author.audiobookTags, [9]);
  assert.equal(author.ebookMonitorNewItems, 'new');
  assert.equal(author.ebookMonitored, true);
  const updated = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/book/30')).body;
  assert.equal(updated.monitored, true);
});

test('War Crimes already in the local library is updated even when metadata searches return no results', async () => {
  state.lookup = [];
  state.authors = [{ ...existingAuthor, authorName: 'Christie Golden' }];
  state.library = [{
    id: 30, title: 'World of Warcraft: War Crimes', authorId: 20,
    mediaType: 'ebook', monitored: false, editions: []
  }];
  state.bookDetail = { ...state.library[0], anyEditionOk: false, overview: 'Stored description' };
  state.tags = [{ id: 10, label: 'warcraft' }];
  await service().ensureMonitored({ title: 'War crimes', author: 'Christie Golden', isbn: '9781451684483' }, 'Warcraft');
  const libraryRequest = state.requests.find(request => request.path.endsWith('/book'));
  assert.deepEqual(libraryRequest.query, { authorId: '20', monitored: 'false' });
  assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup')), false);
  assert.equal(state.requests.some(request => request.method === 'POST'), false);
  const updated = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/book/30')).body;
  assert.equal(updated.monitored, true);
  assert.equal(updated.anyEditionOk, false);
  assert.equal(updated.overview, 'Stored description');
  const author = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/author/20')).body;
  assert.deepEqual(author.ebookTags, [7, 10]);
  assert.deepEqual(author.audiobookTags, [9]);
});

test('an existing audiobook is monitored and tagged in its own media scope without creating an ebook', async () => {
  state.lookup = [];
  state.authors = [{
    ...existingAuthor, audiobookQualityProfileId: 5, audiobookMetadataProfileId: 6,
    audiobookRootFolderPath: '/audiobooks', audiobookMonitored: false
  }];
  state.library = [{
    ...remote, id: 30, authorId: 20, mediaType: 'audiobook',
    author: state.authors[0], monitored: false, ebookMonitored: false
  }];
  state.tags = [{ id: 10, label: 'order' }];
  await service().ensureMonitored(book, 'Order');
  assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup') || request.method === 'POST'), false);
  const bookUpdate = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/book/30'));
  assert.equal(bookUpdate.query.mediaType, 'audiobook');
  assert.equal(bookUpdate.body.audiobookMonitored, true);
  assert.equal(bookUpdate.body.ebookMonitored, false);
  const authorUpdate = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/author/20'));
  assert.equal(authorUpdate.query.mediaType, 'audiobook');
  assert.deepEqual(authorUpdate.body.audiobookTags, [9, 10]);
  assert.deepEqual(authorUpdate.body.ebookTags, [7]);
  assert.equal(authorUpdate.body.ebookMonitored, false);
});

test('ambiguous or invalid local library results never trigger metadata additions or writes', async () => {
  state.authors = [structuredClone(existingAuthor)];
  for (const library of [
    [{ ...remote, id: 30 }, { ...remote, id: 31 }],
    { records: [] }
  ]) {
    state.library = library;
    state.requests = [];
    await assert.rejects(service().ensureMonitored(book, 'Order'));
    assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup') || request.method !== 'GET'), false);
  }
});

test('a provider lookup resolving to an existing local ID updates that book despite different library metadata', async () => {
  state.authors = [structuredClone(existingAuthor)];
  state.library = [{
    ...remote, id: 30, authorId: 20, title: 'Different catalog title', editions: [],
    author: state.authors[0], monitored: false
  }];
  state.tags = [{ id: 10, label: 'order' }];
  await service().ensureMonitored(book, 'Order');
  assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup')), true);
  assert.equal(state.requests.some(request => request.method === 'POST'), false);
  const updated = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/book/30')).body;
  assert.equal(updated.monitored, true);
  assert.equal(updated.title, 'Different catalog title');
});

test('books without an author are found beyond the first page without a whole-library request', async () => {
  state.authors = [structuredClone(existingAuthor)];
  state.library = [
    ...Array.from({ length: 200 }, (_, index) => ({
      id: index + 100, title: `Other Book ${index}`, authorId: 20, mediaType: 'ebook', editions: []
    })),
    { ...remote, id: 30, authorId: 20, monitored: false }
  ];
  state.tags = [{ id: 10, label: 'order' }];
  await service().ensureMonitored({ ...book, author: undefined }, 'Order');
  const pages = state.requests.filter(request => request.path.endsWith('/book/paged'));
  assert.deepEqual(pages.map(request => request.query.offset), ['0', '200']);
  assert.equal(pages.every(request => request.query.includeUnmonitored === 'true'), true);
  assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup')), false);
  assert.equal(state.requests.some(request => request.method === 'POST'), false);
  assert.equal(state.requests.some(request => request.path.endsWith('/book')), false);
  const updated = state.requests.find(request => request.method === 'PUT' && request.path.endsWith('/book/30')).body;
  assert.equal(updated.monitored, true);
});

test('invalid or changing pagination fails before lookup or mutation instead of treating a partial library as empty', async () => {
  const first = Array.from({ length: 200 }, (_, index) => ({
    id: index + 100, title: `Other Book ${index}`, authorId: 20, mediaType: 'ebook', editions: []
  }));
  for (const pages of [
    { 0: { records: [], totalCount: 201, offset: 0, pageSize: 200 } },
    {
      0: { records: first, totalCount: 201, offset: 0, pageSize: 200 },
      200: { records: [], totalCount: 200, offset: 200, pageSize: 200 }
    }
  ]) {
    state.pages = pages;
    state.requests = [];
    await assert.rejects(service().ensureMonitored({ ...book, author: undefined }, 'Order'), /invalid or changing paged book list/);
    assert.equal(state.requests.some(request => request.path.endsWith('/book/lookup') || request.method !== 'GET'), false);
  }
});

test('reuses an existing author for a new book and preserves settings', async () => {
  state.authors = [structuredClone(existingAuthor)];
  await service().ensureMonitored(book, 'Other Order');
  const added = state.requests.find(request => request.method === 'POST' && request.path.endsWith('/book')).body;
  assert.equal(added.author.id, 20);
  assert.deepEqual(added.author.ebookTags, [7, 10]);
  assert.equal(state.requests.some(request => request.path.endsWith('/rootfolder')), false);
});

test('no match, ambiguous matches, and missing root defaults fail before any writes', async () => {
  for (const lookup of [[], [remote, remote]]) {
    state.lookup = lookup;
    await assert.rejects(service().ensureMonitored(book, 'Order'), { statusCode: 422 });
  }
  state.lookup = [remote];
  state.roots = [];
  await assert.rejects(service().ensureMonitored(book, 'Order'), /default ebook root folder/);
  assert.equal(state.requests.some(request => request.method !== 'GET'), false);
});

test('disabled integration is unchanged; missing configuration and API errors are explicit', async () => {
  await service({ chaptarrUrl: null }).ensureMonitored(book, 'Order');
  assert.equal(state.requests.length, 0);
  await assert.rejects(service({ chaptarrUrl: baseUrl }).ensureMonitored(book, 'Order'), /Configure BookOrbit/);
  delete process.env.CHAPTARR_API_KEY;
  await assert.rejects(service().ensureMonitored(book, 'Order'), /API key is missing/);
  process.env.CHAPTARR_API_KEY = 'test-chaptarr-key';
  state.fail = true;
  await assert.rejects(service().ensureMonitored(book, 'Order'), /HTTP 401/);
});

test('saved Chaptarr URL and key are reread immediately, with environment fallback only for a blank key', async () => {
  const settings = { chaptarrUrl: baseUrl, bookOrbitUrl: 'http://bookorbit', chaptarrApiKey: 'saved-key' };
  const client = service(settings);
  state.apiKey = 'saved-key';
  await client.ensureMonitored(book, 'Order');
  settings.chaptarrUrl = `${baseUrl}/changed`;
  await assert.rejects(client.ensureMonitored(book, 'Order'), /HTTP 404/);
  assert.equal(state.requests.at(-1).path, '/chaptarr/changed/api/v1/author');
  settings.chaptarrUrl = baseUrl;
  settings.chaptarrApiKey = 'rotated-key';
  state.apiKey = 'rotated-key';
  await client.ensureMonitored(book, 'Order');
  settings.chaptarrApiKey = null;
  state.apiKey = 'test-chaptarr-key';
  await client.ensureMonitored(book, 'Order');
});

test('transport errors report actionable codes without exposing credentials or upstream error messages', async () => {
  const config = {
    baseURL: 'https://chaptarr.example/api/v1', headers: { 'X-Api-Key': 'private-test-key' }, timeout: 30000
  };
  for (const [code, description] of [
    ['ECONNREFUSED', 'connection refused'],
    ['ENOTFOUND', 'hostname could not be resolved'],
    ['EAI_AGAIN', 'DNS lookup failure'],
    ['ECONNABORTED', 'timed out after 30000 ms'],
    ['ETIMEDOUT', 'timed out after 30000 ms'],
    ['ECONNRESET', 'connection reset'],
    ['EPROTO', 'TLS/protocol handshake failed'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'TLS certificate verification failed']
  ]) {
    const error = Object.assign(new Error('Sensitive upstream message private-test-key'), { code });
    const context = vm.createContext({
      module: { exports: {} },
      require: name => name === 'axios' ? { request: async () => { throw error; } } : require(name)
    });
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'services', 'ChaptarrService.js'), 'utf8'), context);
    const client = new context.module.exports({});
    await assert.rejects(client.request(config, '/book'), error => {
      assert.equal(error.statusCode, 502);
      assert.ok(error.message.includes(code));
      assert.ok(error.message.includes(description));
      assert.equal(error.message.includes('private-test-key'), false);
      assert.equal(error.message.includes('Sensitive upstream message'), false);
      return true;
    });
  }
});

test('a real socket disconnect is distinguished from an authentication response', async () => {
  state.disconnect = true;
  await assert.rejects(service().ensureMonitored(book, 'Order'), error => {
    assert.match(error.message, /connection reset.*ECONNRESET/);
    assert.doesNotMatch(error.message, /test-chaptarr-key|HTTP 401/);
    return true;
  });
  assert.equal(state.requests.length, 1);
});

test('pending Chaptarr metadata is not reported as a successful book addition', async () => {
  state.pending = true;
  await assert.rejects(service().ensureMonitored(book, 'Order'), /still resolving/);
});

test('a missing persisted order tag is reported rather than silently succeeding', async () => {
  state.dropTag = true;
  await assert.rejects(service().ensureMonitored(book, 'Order'), /did not confirm the ebook author monitoring and order tag/);
});

test('scraped-list books use the same BookOrbit/Chaptarr gate before inserting order items', async () => {
  const writes = [];
  const preparations = [];
  let blocked = false;
  const db = {
    customOrder: { findUnique: async () => ({ name: 'Scraped Order' }) },
    book: { findUnique: async () => ({ id: 22, title: 'Book' }) },
    customOrderItem: { create: async ({ data }) => { writes.push(data); return data; } }
  };
  const dependencies = {
    cheerio: {}, crypto: {}, './parsers/ParserRegistry': {},
    '../plexDatabaseService': class {},
    '../settingsService': {}, '../utils/titleMatching': {}, '../prismaClient': db,
    './BookService': class {
      async prepareForCustomOrder(book, orderName) {
        preparations.push({ book, orderName });
        if (blocked) throw new Error('Chaptarr unavailable');
        return { ...book, coverUrl: '/api/bookorbit/covers/10' };
      }
    }
  };
  const context = vm.createContext({
    require: name => {
      assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
      return dependencies[name];
    },
    module: { exports: {} }, console
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'services', 'ListScraperService.js'), 'utf8'), context);
  const scraper = new context.module.exports();
  await scraper.addItemToOrder(1, { mediaType: 'book', bookId: 22, title: 'Book' }, 4);
  assert.equal(preparations[0].orderName, 'Scraped Order');
  assert.equal(preparations[0].book.id, 22);
  assert.equal(writes[0].bookId, 22);
  assert.equal(writes[0].originalArtworkUrl, null);
  blocked = true;
  await assert.rejects(scraper.addItemToOrder(1, { mediaType: 'book', bookId: 22 }, 5), /Chaptarr unavailable/);
  assert.equal(writes.length, 1);
});
