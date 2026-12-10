const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const express = require('express');
const { PrismaClient } = require('@prisma/client');
const DiscogsService = require('../services/discogsService');

test('settings save, retrieve, validate, and clear the token used by Discogs', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discogs-settings-'));
  const databaseUrl = `file:${path.join(directory, 'test.db')}`;
  let prisma;
  let server;
  try {
    execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
      path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
    ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
    prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

    const settingsModule = { exports: {} };
    const dependencies = {
      '../prismaClient': prisma,
      '../stashService': {},
      './stash/shared': {},
      '../databaseUtils': { clearSettingsCache() {} }
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'routes', 'settings.js'), 'utf8'), {
      module: settingsModule, console, URL,
      require: name => Object.hasOwn(dependencies, name) ? dependencies[name] : require(name)
    });
    const app = express();
    app.use(express.json());
    app.use('/api/settings', settingsModule.exports);
    app.use(require('../middleware/errorHandler'));
    server = await new Promise(resolve => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    const url = `http://127.0.0.1:${server.address().port}/api/settings`;
    const save = value => fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ discogsToken: value })
    });

    assert.equal((await save(' saved-token ')).status, 200);
    assert.equal((await (await fetch(url)).json()).discogsToken, 'saved-token');
    const service = new DiscogsService({ prisma });
    const originalFetch = global.fetch;
    try {
      global.fetch = async (_url, options) => {
        assert.equal(options.headers.Authorization, 'Discogs token=saved-token');
        return { ok: true, json: async () => ({ results: [{ id: 1 }] }) };
      };
      assert.deepEqual(await service.searchReleases({ q: 'album' }), [{ id: 1 }]);
    } finally {
      global.fetch = originalFetch;
    }

    for (const invalid of [42, {}, 'bad\nkey']) {
      assert.equal((await save(invalid)).status, 400);
    }
    assert.equal((await (await fetch(url)).json()).discogsToken, 'saved-token');
    assert.equal((await save(' ')).status, 200);
    assert.equal((await (await fetch(url)).json()).discogsToken, null);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (prisma) await prisma.$disconnect();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
