const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HistoryPlusSheetsSync, aiMatchingMetadata } = require('../services/historyPlusSheetsSync');

function fakeGoogle(publicKey) {
  const sheets = new Map();
  const sheetIds = new Map();
  const requests = [];
  const write = (range, values) => {
    const [, title, column, row] = /^'(.+)'!([A-Z])(\d+)/.exec(range);
    const offset = column.charCodeAt(0) - 65;
    const rows = sheets.get(title);
    values.forEach((value, index) => {
      const target = Number(row) - 1 + index;
      const merged = [...(rows[target] || [])];
      value.forEach((item, column) => { merged[offset + column] = String(item); });
      rows[target] = merged;
    });
  };
  const addSheet = (title, rows = []) => {
    sheets.set(title, rows);
    sheetIds.set(title, sheetIds.size + 100);
    return sheetIds.get(title);
  };
  const fetchImpl = async (url, options) => {
    const body = options.body instanceof URLSearchParams ? options.body : options.body && JSON.parse(options.body);
    requests.push({ url, method: options.method, body });
    const reply = data => ({ ok: true, status: 200, json: async () => data });
    if (url === 'https://oauth2.googleapis.com/token') {
      const [header, claims, signature] = body.get('assertion').split('.');
      assert.ok(crypto.createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url'));
      assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).scope, 'https://www.googleapis.com/auth/spreadsheets');
      return reply({ access_token: 'token', expires_in: 3600 });
    }
    assert.equal(options.headers.Authorization, 'Bearer token');
    const { pathname, search } = new URL(url);
    const suffix = decodeURIComponent(pathname.replace('/v4/spreadsheets/sheet-id', ''));
    if (options.method === 'GET' && suffix === '') {
      return reply({ sheets: [...sheets.keys()].map(title => ({ properties: { title, sheetId: sheetIds.get(title) } })) });
    }
    if (suffix === ':batchUpdate') {
      const replies = body.requests.map(request => {
        if (request.addSheet) {
          const { title } = request.addSheet.properties;
          return { addSheet: { properties: { title, sheetId: addSheet(title) } } };
        }
        if (request.insertDimension) {
          const { sheetId, dimension, startIndex, endIndex } = request.insertDimension.range;
          assert.equal(dimension, 'ROWS');
          const title = [...sheetIds].find(([, id]) => id === sheetId)[0];
          sheets.get(title).splice(startIndex, 0, ...Array.from({ length: endIndex - startIndex }, () => []));
          return {};
        }
        const { sheetId, dimension, startIndex, endIndex } = request.deleteDimension.range;
        assert.equal(dimension, 'ROWS');
        const title = [...sheetIds].find(([, id]) => id === sheetId)[0];
        sheets.get(title).splice(startIndex, endIndex - startIndex);
        return {};
      });
      return reply({ replies });
    }
    if (suffix === '/values:batchUpdate') {
      assert.equal(body.valueInputOption, 'RAW');
      body.data.forEach(item => write(item.range, item.values));
      return reply({});
    }
    const [, range, action] = /^\/values\/(.+?)(:append)?$/.exec(suffix);
    const [, title, startRow] = /^'(.+)'!A(\d+)/.exec(range);
    const rows = sheets.get(title);
    if (action) {
      assert.match(search, /valueInputOption=RAW/);
      rows.push(...body.values.map(row => row.map(String)));
      return reply({});
    }
    if (options.method === 'PUT') {
      write(range, body.values);
      return reply({});
    }
    const singleRow = /:([A-Z])1$/.test(range);
    const selected = singleRow ? rows.slice(0, 1) : rows.slice(Number(startRow) - 1);
    return reply(selected.length ? { values: selected.map(row => {
      const copy = [...row];
      while (copy.length && copy.at(-1) === '') copy.pop();
      return copy;
    }) } : {});
  };
  return { sheets, requests, fetchImpl, addSheet };
}

function fakePrisma(db) {
  const matches = (row, where = {}) => Object.entries(where).every(([key, value]) => {
    if (value && typeof value === 'object' && 'gte' in value) return row[key] >= value.gte;
    if (value && typeof value === 'object' && 'in' in value) return value.in.includes(row[key]);
    return (row[key] ?? null) === value;
  });
  const sequences = db.sequences || {};
  const model = (rows, name) => ({
    findMany: async ({ where, orderBy }) => {
      const found = rows().filter(row => matches(row, where));
      return orderBy?.[0]?.createdAt === 'desc' ? found.sort((a, b) => b.createdAt - a.createdAt || b.id - a.id) : found;
    },
    findFirst: async ({ where }) => rows().find(row => matches(row, where)) || null,
    findUnique: async ({ where }) => rows().find(row => matches(row, where)) || null,
    aggregate: async () => ({ _max: { id: rows().length ? Math.max(...rows().map(row => row.id)) : null } }),
    create: async ({ data }) => {
      sequences[name] = Math.max(sequences[name] || 0, ...rows().map(item => item.id)) + 1;
      const row = { id: sequences[name], hidden: false, ...data };
      rows().push(row);
      return row;
    },
    update: async ({ where, data }) => Object.assign(rows().find(row => matches(row, where)), data),
    updateMany: async ({ where, data }) => {
      const selected = rows().filter(row => matches(row, where));
      selected.forEach(row => Object.assign(row, data));
      return { count: selected.length };
    }
  });
  const prisma = {
    historicalEvent: model(() => db.events, 'events'),
    historyVideo: model(() => db.videos),
    historyCategory: model(() => db.categories),
    user_event_reviews: model(() => db.reviews),
    historyVideoAiReview: model(() => db.aiReviews),
    $transaction: async callback => callback(prisma)
  };
  return prisma;
}

async function keyFileIn(t) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-sheets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'key.json');
  fs.writeFileSync(keyFile, JSON.stringify({
    client_email: 'sync@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  }));
  return { dir, keyFile, publicKey };
}

test('aiMatchingMetadata extracts the matching section or falls back to details', () => {
  assert.equal(aiMatchingMetadata(`## Improved Event Description\nText\n\n## AI Matching Metadata\n- Key People: Ivar\n### Detail\nMore\n\n## Additional YouTube Coverage\nSkip`),
    '- Key People: Ivar\n### Detail\nMore');
  assert.equal(aiMatchingMetadata('  Plain details  '), 'Plain details');
  assert.equal(aiMatchingMetadata(null), '');
});

test('syncs Google Sheets incrementally and idempotently', async t => {
  const { dir, keyFile, publicKey } = await keyFileIn(t);
  const enabledAt = new Date('2026-12-02T10:00:00Z');
  const db = {
    events: [
      { id: 1, title: 'Viking Age', startDate: '0793', endDate: '1066', details: '## AI Matching Metadata\n- Ivar', category: 'Medieval', hidden: false },
      { id: 2, title: 'Hidden', startDate: '1000', endDate: null, details: null, category: 'Medieval', hidden: true },
      { id: 3, title: '=Formula-like', startDate: '-0500', endDate: null, details: 'Plain', category: 'Ancient', hidden: false }
    ],
    videos: [
      { id: 10, title: 'Old video', url: 'https://youtu.be/aaaaaaaaaaa', createdAt: new Date('2026-12-01'), deleted: false, eventId: null },
      { id: 11, title: 'New video', url: 'https://youtu.be/bbbbbbbbbbb', createdAt: new Date('2026-12-02T10:05:00Z'), deleted: false, eventId: null },
      { id: 12, title: 'Deleted', url: 'https://youtu.be/ccccccccccc', createdAt: new Date('2026-12-02T10:06:00Z'), deleted: true, eventId: null },
      { id: 13, title: 'Assigned', url: 'https://youtu.be/ddddddddddd', createdAt: new Date('2026-12-02T10:07:00Z'), deleted: false, eventId: 1 },
      { id: 14, title: 'Course lecture', url: 'https://www.thegreatcourses.com/courses/example', createdAt: new Date('2026-12-02T10:08:00Z'), deleted: false, eventId: null }
    ]
  };
  const google = fakeGoogle(publicKey);
  const sync = new HistoryPlusSheetsSync(fakePrisma(db), {
    env: { NODE_ENV: 'production', HISTORY_PLUS_SHEETS_ENABLED: 'true', HISTORY_PLUS_SHEETS_SPREADSHEET_ID: 'sheet-id', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: keyFile },
    fetchImpl: google.fetchImpl,
    stateFile: path.join(dir, 'state.json'),
    now: () => enabledAt
  });
  const nothingImported = { importedEvents: { created: 0 }, assignments: { assigned: 0, deleted: 0 } };
  const videosHeader = ['ID', 'Title', 'URL', 'Event ID'];

  // All unassigned YouTube videos are listed, newest first.
  assert.deepEqual(await sync.sync(), { ...nothingImported, events: { added: 2, updated: 0 }, videos: { added: 2, removed: 0 } });
  assert.deepEqual(google.sheets.get('Events'), [
    ['ID', 'Title', 'Start Date', 'End Date', 'AI Matching Metadata', 'Category'],
    ['1', 'Viking Age', '0793', '1066', '- Ivar', 'Medieval'],
    ['3', '=Formula-like', '-0500', '', 'Plain', 'Ancient']
  ]);
  assert.deepEqual(google.sheets.get('Videos'), [
    videosHeader,
    ['11', 'New video', 'https://youtu.be/bbbbbbbbbbb'],
    ['10', 'Old video', 'https://youtu.be/aaaaaaaaaaa']
  ]);

  // New videos go to the top; videos assigned in the app are removed.
  db.videos.push({ id: 15, title: 'Newest video', url: 'https://www.youtube.com/watch?v=eeeeeeeeeee', createdAt: new Date('2026-12-02T10:09:00Z'), deleted: false, eventId: null });
  db.videos[0].eventId = 3;
  db.events[0].details = '## AI Matching Metadata\n- Ivar the Boneless';
  db.events.push({ id: 4, title: 'Battle of Clontarf', startDate: '1014-04-23', endDate: null, details: '', category: 'Medieval', hidden: false });
  assert.deepEqual(await sync.sync(), { ...nothingImported, events: { added: 1, updated: 1 }, videos: { added: 1, removed: 1 } });
  assert.deepEqual(google.sheets.get('Events')[1], ['1', 'Viking Age', '0793', '1066', '- Ivar the Boneless', 'Medieval']);
  assert.deepEqual(google.sheets.get('Events')[3], ['4', 'Battle of Clontarf', '1014-04-23', '', '', 'Medieval']);
  assert.deepEqual(google.sheets.get('Videos'), [
    videosHeader,
    ['15', 'Newest video', 'https://www.youtube.com/watch?v=eeeeeeeeeee'],
    ['11', 'New video', 'https://youtu.be/bbbbbbbbbbb']
  ]);

  const writes = google.requests.length;
  assert.deepEqual(await sync.sync(), { ...nothingImported, events: { added: 0, updated: 0 }, videos: { added: 0, removed: 0 } });
  assert.equal(google.requests.slice(writes).filter(request => request.method !== 'GET').length, 0);
  assert.equal(google.requests.filter(request => request.url.includes('oauth2')).length, 1);
});

test('creates new events from the Events tab and applies Event IDs from the Videos tab', async t => {
  const { dir, keyFile, publicKey } = await keyFileIn(t);
  const db = {
    events: [
      { id: 1, title: 'Viking Age', startDate: '0793', endDate: '1066', details: null, category: 'Medieval', hidden: false },
      { id: 2, title: 'Hidden', startDate: '1000', endDate: null, details: null, category: 'Medieval', hidden: true }
    ],
    videos: [
      { id: 10, title: 'Clontarf video', url: 'https://youtu.be/aaaaaaaaaaa', createdAt: new Date('2026-12-02T11:00:00Z'), deleted: false, eventId: null },
      { id: 11, title: 'Viking video', url: 'https://youtu.be/bbbbbbbbbbb', createdAt: new Date('2026-12-02T11:00:00Z'), deleted: false, eventId: null },
      { id: 12, title: 'Bad event video', url: 'https://youtu.be/ccccccccccc', createdAt: new Date('2026-12-02T11:00:00Z'), deleted: false, eventId: null },
      { id: 13, title: 'Hidden event video', url: 'https://youtu.be/ddddddddddd', createdAt: new Date('2026-12-02T11:00:00Z'), deleted: false, eventId: null },
      { id: 14, title: 'Unassigned video', url: 'https://youtu.be/eeeeeeeeeee', createdAt: new Date('2026-12-02T11:00:00Z'), deleted: false, eventId: null }
    ],
    categories: [{ id: 1, name: 'Medieval' }],
    reviews: [{ id: 1, eventId: 1, reviewed: true, reviewedAt: new Date() }],
    aiReviews: [{ id: 1, videoId: 11, status: 'ready' }],
    sequences: { events: 7 }
  };
  const google = fakeGoogle(publicKey);
  google.addSheet('Events', [
    ['ID', 'Title', 'Start Date', 'End Date', 'AI Matching Metadata', 'Category'],
    ['1', 'Viking Age', '0793', '1066', '', 'Medieval'],
    ['', 'Battle of Clontarf', '1014-04-23', '', '- Brian Boru', 'Irish History'],
    ['', 'Bad date', 'sometime', '', '', ''],
    ['', 'Reversed', '1100', '1000', '', ''],
    ['', 'Viking Age', '793', '', '', ''],
    ['', 'Fall of Rome', '476', '', '', ''],
    ['10', 'Narváez Expedition', '1527-06', '1536', '- Cabeza de Vaca', ''],
    ['50', 'Guessed wrong', '1200', '', '', ''],
    ['7', 'Deleted event', '1300', '', '', '']
  ]);
  google.addSheet('Videos', [
    ['ID', 'Title', 'URL'],
    ['10', 'Clontarf video', 'https://youtu.be/aaaaaaaaaaa'],
    ['11', 'Viking video', 'https://youtu.be/bbbbbbbbbbb'],
    ['12', 'Bad event video', 'https://youtu.be/ccccccccccc'],
    ['13', 'Hidden event video', 'https://youtu.be/ddddddddddd'],
    ['14', 'Unassigned video', 'https://youtu.be/eeeeeeeeeee', '50']
  ]);
  // Event 7 was synced earlier and then deleted in the app, so its row must not be recreated.
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ maxEventId: 7 }));
  const sync = new HistoryPlusSheetsSync(fakePrisma(db), {
    env: { NODE_ENV: 'production', HISTORY_PLUS_SHEETS_ENABLED: 'true', HISTORY_PLUS_SHEETS_SPREADSHEET_ID: 'sheet-id', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: keyFile },
    fetchImpl: google.fetchImpl,
    stateFile: path.join(dir, 'state.json'),
    now: () => new Date('2026-12-02T10:00:00Z')
  });
  const warn = t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});

  // First pass creates the events (remapping guessed IDs) and applies the remapped Event ID.
  const first = await sync.sync();
  assert.deepEqual(first.importedEvents, { created: 4 });
  assert.deepEqual(first.assignments, { assigned: 1, deleted: 0 });
  assert.deepEqual(db.events.slice(2).map(({ id, title, startDate, endDate, details, category }) => ({ id, title, startDate, endDate, details, category })), [
    { id: 8, title: 'Battle of Clontarf', startDate: '1014-04-23', endDate: null, details: '## AI Matching Metadata\n- Brian Boru', category: 'Irish History' },
    { id: 9, title: 'Fall of Rome', startDate: '0476', endDate: null, details: null, category: 'Uncategorized' },
    { id: 10, title: 'Narváez Expedition', startDate: '1527-06', endDate: '1536', details: '## AI Matching Metadata\n- Cabeza de Vaca', category: 'Uncategorized' },
    { id: 11, title: 'Guessed wrong', startDate: '1200', endDate: null, details: null, category: 'Uncategorized' }
  ]);
  assert.deepEqual(db.categories.map(category => category.name), ['Medieval', 'Irish History', 'Uncategorized']);
  const events = google.sheets.get('Events');
  assert.deepEqual(events.slice(2).map(row => row[0]), ['8', '', '', '1', '9', '10', '11', '7']);
  assert.deepEqual(events[2], ['8', 'Battle of Clontarf', '1014-04-23', '', '- Brian Boru', 'Irish History']);
  assert.equal(warn.mock.callCount(), 2);
  assert.deepEqual(google.sheets.get('Videos').map(row => row[0]), ['ID', '10', '11', '12', '13']);
  assert.deepEqual(google.sheets.get('Videos')[0], ['ID', 'Title', 'URL', 'Event ID']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).maxEventId, 11);

  const videos = google.sheets.get('Videos');
  videos[1][3] = '8';
  videos[2][3] = '1';
  videos[3][3] = 'abc';
  videos[4][3] = '2';
  const result = await sync.sync();
  assert.deepEqual(result.assignments, { assigned: 2, deleted: 0 });
  assert.deepEqual(db.videos.map(video => [video.id, video.eventId, video.assignedByAI || false]), [
    [10, 8, true], [11, 1, true], [12, null, false], [13, null, false], [14, 11, true]
  ]);
  assert.equal(db.reviews[0].reviewed, false);
  assert.equal(db.aiReviews[0].status, 'dismissed');
  assert.deepEqual(google.sheets.get('Videos').map(row => row[0]), ['ID', '12', '13']);
  assert.deepEqual(result.videos, { added: 0, removed: 0 });

  // "No Event" soft-deletes the video and removes its row.
  db.aiReviews.push({ id: 2, videoId: 13, status: 'queued' });
  google.sheets.get('Videos')[2][3] = ' No Event ';
  const noEvent = await sync.sync();
  assert.deepEqual(noEvent.assignments, { assigned: 0, deleted: 1 });
  assert.deepEqual(db.videos.filter(video => video.deleted).map(video => [video.id, video.eventId]), [[13, null]]);
  assert.equal(db.aiReviews[1].status, 'dismissed');
  assert.deepEqual(google.sheets.get('Videos').map(row => row[0]), ['ID', '12']);
  assert.deepEqual(noEvent.videos, { added: 0, removed: 0 });
});

test('is disabled without configuration', async () => {
  const sync = new HistoryPlusSheetsSync({}, {
    env: { NODE_ENV: 'production', HISTORY_PLUS_SHEETS_ENABLED: 'true' },
    fetchImpl: () => assert.fail('should not call Google')
  });
  assert.deepEqual(await sync.sync(), { skipped: true });
});

test('never accesses Google or credentials without production and explicit opt-in', async t => {
  t.mock.method(console, 'log', () => {});
  for (const env of [
    { NODE_ENV: 'development', HISTORY_PLUS_SHEETS_ENABLED: 'true' },
    { HISTORY_PLUS_SHEETS_ENABLED: 'true' },
    { NODE_ENV: 'test', HISTORY_PLUS_SHEETS_ENABLED: 'true' },
    { NODE_ENV: 'production' },
    { NODE_ENV: 'production', HISTORY_PLUS_SHEETS_ENABLED: 'false' }
  ]) {
    const sync = new HistoryPlusSheetsSync({}, {
      env: { ...env, HISTORY_PLUS_SHEETS_SPREADSHEET_ID: 'sheet-id', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: 'key.json' },
      readFile: () => assert.fail('should not read credentials'),
      fetchImpl: () => assert.fail('should not call Google')
    });
    sync.start();
    assert.equal(sync.timer, null);
    assert.deepEqual(await sync.sync(), { skipped: true, reason: 'disabled outside an opted-in production deployment' });
    await assert.rejects(sync.request('GET', ''), /sync is disabled/);
    await assert.rejects(sync.accessToken(), /sync is disabled/);
  }
});
