const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { HistoryPlusSheetsSync, aiMatchingMetadata } = require('../services/historyPlusSheetsSync');

function fakeGoogle(publicKey) {
  const sheets = new Map();
  const requests = [];
  const write = (range, values) => {
    const [, title, column, row] = /^'(.+)'!([A-Z])(\d+)/.exec(range);
    assert.equal(column, 'A');
    const rows = sheets.get(title);
    values.forEach((value, index) => { rows[Number(row) - 1 + index] = value.map(String); });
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
      return reply({ sheets: [...sheets.keys()].map(title => ({ properties: { title } })) });
    }
    if (suffix === ':batchUpdate') {
      body.requests.forEach(request => sheets.set(request.addSheet.properties.title, []));
      return reply({});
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
  return { sheets, requests, fetchImpl };
}

test('aiMatchingMetadata extracts the matching section or falls back to details', () => {
  assert.equal(aiMatchingMetadata(`## Improved Event Description\nText\n\n## AI Matching Metadata\n- Key People: Ivar\n### Detail\nMore\n\n## Additional YouTube Coverage\nSkip`),
    '- Key People: Ivar\n### Detail\nMore');
  assert.equal(aiMatchingMetadata('  Plain details  '), 'Plain details');
  assert.equal(aiMatchingMetadata(null), '');
});

test('syncs Google Sheets incrementally and idempotently', async t => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'history-sheets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'key.json');
  fs.writeFileSync(keyFile, JSON.stringify({
    client_email: 'sync@example.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' })
  }));
  const enabledAt = new Date('2026-12-02T10:00:00Z');
  const db = {
    events: [
      { id: 1, title: 'Viking Age', startDate: '0793', endDate: '1066', details: '## AI Matching Metadata\n- Ivar', hidden: false },
      { id: 2, title: 'Hidden', startDate: '1000', endDate: null, details: null, hidden: true },
      { id: 3, title: '=Formula-like', startDate: '-0500', endDate: null, details: 'Plain', hidden: false }
    ],
    videos: [
      { id: 10, title: 'Old video', url: 'https://youtu.be/aaaaaaaaaaa', createdAt: new Date('2026-12-01'), deleted: false },
      { id: 11, title: 'New video', url: 'https://youtu.be/bbbbbbbbbbb', createdAt: new Date('2026-12-02T10:05:00Z'), deleted: false },
      { id: 12, title: 'Deleted', url: 'https://youtu.be/ccccccccccc', createdAt: new Date('2026-12-02T10:06:00Z'), deleted: true }
    ]
  };
  const prisma = {
    historicalEvent: { findMany: async ({ where }) => db.events.filter(event => event.hidden === where.hidden) },
    historyVideo: { findMany: async ({ where }) => db.videos.filter(video => video.deleted === where.deleted && video.createdAt >= where.createdAt.gte) }
  };
  const google = fakeGoogle(publicKey);
  const sync = new HistoryPlusSheetsSync(prisma, {
    env: { HISTORY_PLUS_SHEETS_SPREADSHEET_ID: 'sheet-id', GOOGLE_SERVICE_ACCOUNT_KEY_FILE: keyFile },
    fetchImpl: google.fetchImpl,
    stateFile: path.join(dir, 'state.json'),
    now: () => enabledAt
  });

  db.videos[1].createdAt = new Date('2026-12-02T09:00:00Z');
  assert.deepEqual(await sync.sync(), { events: { added: 2, updated: 0 }, videos: { added: 0 } });
  assert.deepEqual(google.sheets.get('Events'), [
    ['ID', 'Title', 'Start Date', 'End Date', 'AI Matching Metadata'],
    ['1', 'Viking Age', '0793', '1066', '- Ivar'],
    ['3', '=Formula-like', '-0500', '', 'Plain']
  ]);
  assert.deepEqual(google.sheets.get('Videos'), [['ID', 'Title', 'URL']]);

  db.videos[1].createdAt = new Date('2026-12-02T10:05:00Z');
  db.events[0].details = '## AI Matching Metadata\n- Ivar the Boneless';
  db.events.push({ id: 4, title: 'Battle of Clontarf', startDate: '1014-04-23', endDate: null, details: '', hidden: false });
  assert.deepEqual(await sync.sync(), { events: { added: 1, updated: 1 }, videos: { added: 1 } });
  assert.deepEqual(google.sheets.get('Events')[1], ['1', 'Viking Age', '0793', '1066', '- Ivar the Boneless']);
  assert.deepEqual(google.sheets.get('Events')[3], ['4', 'Battle of Clontarf', '1014-04-23', '', '']);
  assert.deepEqual(google.sheets.get('Videos'), [['ID', 'Title', 'URL'], ['11', 'New video', 'https://youtu.be/bbbbbbbbbbb']]);

  const writes = google.requests.length;
  assert.deepEqual(await sync.sync(), { events: { added: 0, updated: 0 }, videos: { added: 0 } });
  assert.equal(google.requests.slice(writes).filter(request => request.method !== 'GET').length, 0);
  assert.equal(google.requests.filter(request => request.url.includes('oauth2')).length, 1);
});

test('is disabled without configuration', async () => {
  const sync = new HistoryPlusSheetsSync({}, { env: {}, fetchImpl: () => assert.fail('should not call Google') });
  assert.deepEqual(await sync.sync(), { skipped: true });
});
