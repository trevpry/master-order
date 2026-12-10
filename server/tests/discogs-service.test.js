const test = require('node:test');
const assert = require('node:assert/strict');
const DiscogsService = require('../services/discogsService');

function setup(t, token, fetchImpl, settings = null) {
  const previousToken = process.env.DISCOGS_TOKEN;
  const previousFetch = global.fetch;
  if (token === undefined) delete process.env.DISCOGS_TOKEN;
  else process.env.DISCOGS_TOKEN = token;
  global.fetch = fetchImpl;
  t.after(() => {
    if (previousToken === undefined) delete process.env.DISCOGS_TOKEN;
    else process.env.DISCOGS_TOKEN = previousToken;
    global.fetch = previousFetch;
  });
  const service = new DiscogsService({
    prisma: { settings: { findUnique: async () => settings } }
  });
  service.rateLimit = 0;
  return service;
}

test('search requires a configured token without making a request', async (t) => {
  let calls = 0;
  const service = setup(t, '  ', async () => { calls++; });
  await assert.rejects(service.searchReleases({ q: 'album' }), /Media Settings.*DISCOGS_TOKEN/);
  assert.equal(calls, 0);
});

test('search sends the personal token in the header and preserves search parameters', async (t) => {
  const service = setup(t, ' test-token ', async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, '/database/search');
    assert.equal(parsed.searchParams.get('q'), 'album & artist');
    assert.equal(parsed.searchParams.get('type'), 'release');
    assert.equal(parsed.searchParams.get('token'), null);
    assert.equal(options.headers.Authorization, 'Discogs token=test-token');
    return { ok: true, json: async () => ({ results: [{ id: 123 }] }) };
  });
  assert.deepEqual(await service.searchReleases({ q: 'album & artist' }), [{ id: 123 }]);
});

test('release imports remain available without a token', async (t) => {
  const service = setup(t, undefined, async (url, options) => {
    assert.equal(new URL(url).pathname, '/releases/123');
    assert.equal(options.headers.Authorization, undefined);
    return { ok: true, json: async () => ({ id: 123 }) };
  });
  assert.deepEqual(await service.getRelease(123), { id: 123 });
});

test('rejected credentials fail immediately with actionable guidance', async (t) => {
  let calls = 0;
  const service = setup(t, 'test-token', async () => {
    calls++;
    return { ok: false, status: 401, statusText: 'Unauthorized' };
  });
  await assert.rejects(service.request('database/search'), /401 Unauthorized.*DISCOGS_TOKEN/);
  assert.equal(calls, 1);
});

test('saved tokens override the environment, update immediately, and fall back when cleared', async (t) => {
  const settings = { discogsToken: ' saved-token ' };
  const sent = [];
  const service = setup(t, 'env-token', async (_url, options) => {
    sent.push(options.headers.Authorization);
    return { ok: true, json: async () => ({ results: [] }) };
  }, settings);
  await service.searchReleases({ q: 'album' });
  settings.discogsToken = 'rotated-token';
  await service.searchReleases({ q: 'album' });
  settings.discogsToken = null;
  await service.searchReleases({ q: 'album' });
  assert.deepEqual(sent, ['Discogs token=saved-token', 'Discogs token=rotated-token', 'Discogs token=env-token']);
});

test('settings database failures are surfaced instead of silently using the environment', async (t) => {
  const service = setup(t, 'env-token', async () => { throw new Error('unexpected request'); });
  service.prisma.settings.findUnique = async () => { throw new Error('database unavailable'); };
  await assert.rejects(service.request('database/search'), /database unavailable/);
});

test('rate limited requests retry and report the last HTTP error', async (t) => {
  let calls = 0;
  const service = setup(t, 'test-token', async () => {
    calls++;
    return { ok: false, status: 429, statusText: 'Too Many Requests' };
  });
  await assert.rejects(service.request('database/search', {}, 1), /after 2 attempts: Discogs API error: 429/);
  assert.equal(calls, 2);
});

test('rate limited searches can succeed on retry', async (t) => {
  let calls = 0;
  const service = setup(t, 'test-token', async () => {
    calls++;
    return calls === 1
      ? { ok: false, status: 429, statusText: 'Too Many Requests' }
      : { ok: true, json: async () => ({ results: [{ id: 456 }] }) };
  });
  assert.deepEqual(await service.searchReleases({ q: 'album' }), [{ id: 456 }]);
  assert.equal(calls, 2);
});
