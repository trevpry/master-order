const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const vm = require('node:vm');
const express = require('express');
const AlbumResetService = require('../services/albumResetService');

test('reset endpoint forwards the album key and exposes actionable errors', async () => {
  const router = express.Router();
  const { asyncHandler, sendSuccess } = require('../utils/responses');
  const routeSource = fs.readFileSync(path.join(__dirname, '..', 'routes', 'music.js'), 'utf8');
  const route = routeSource.slice(routeSource.indexOf('// Reset an album'), routeSource.indexOf('// GET /api/music/albums/:ratingKey/artwork/:type'));
  vm.runInNewContext(route, {
    router, asyncHandler, sendSuccess,
    albumReset: { reset: async key => {
      if (key === 'bad') {
        const error = new Error('Album tracks do not match Plex');
        error.statusCode = 409;
        throw error;
      }
      return { key };
    } }
  });
  const app = express();
  app.use('/api/music', router);
  app.use(require('../middleware/errorHandler'));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/music/albums`;
    const success = await fetch(`${url}/album/reset-to-plex`, { method: 'POST' });
    assert.equal(success.status, 200);
    assert.deepEqual(await success.json(), { success: true, data: { key: 'album' } });
    const failure = await fetch(`${url}/bad/reset-to-plex`, { method: 'POST' });
    assert.equal(failure.status, 409);
    assert.equal((await failure.json()).error, 'Album tracks do not match Plex');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('reset restores Plex metadata atomically and leaves shared and playback data intact', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'album-reset-'));
  const previousUrl = process.env.DATABASE_URL;
  const databaseUrl = `file:${path.join(directory, 'test.db')}`;
  let prisma;
  try {
    execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
      path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
    ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
    process.env.DATABASE_URL = databaseUrl;
    prisma = require('../prismaClient');
    await prisma.plexArtist.create({ data: { ratingKey: 'artist', key: 'artist', title: 'Artist' } });
    const work = await prisma.work.create({ data: { title: 'Shared work', composerKey: 'artist' } });
    const part = await prisma.workPart.create({ data: { workId: work.id, title: 'Part', order: 1 } });
    const type = await prisma.artistType.create({ data: { name: 'Performer' } });
    await prisma.plexAlbum.create({ data: {
      ratingKey: 'album', key: 'album', title: 'Scraped album', musicBrainzId: 'release',
      year: 2000, workId: work.id, userTitle: 'Manual title', metadataPreferences: '{}'
    } });
    await prisma.plexAlbum.create({ data: { ratingKey: 'other', key: 'other', title: 'Other album' } });
    for (const [key, parent] of [['track', 'album'], ['other-track', 'other']]) {
      await prisma.plexTrack.create({ data: {
        ratingKey: key, key, title: 'Scraped track', parentRatingKey: parent, index: 9,
        workId: work.id, userComposer: 'Manual composer', musicBrainzTrackId: 'recording',
        viewCount: 7, file: 'music.flac'
      } });
      await prisma.trackArtist.create({ data: { trackKey: key, artistKey: 'artist', artistTypeId: type.id } });
      await prisma.workPartTrack.create({ data: { trackKey: key, workPartId: part.id } });
    }
    await prisma.albumArtist.create({ data: { albumKey: 'album', artistKey: 'artist', artistTypeId: type.id } });
    await prisma.albumArtwork.create({ data: { albumKey: 'album', type: 'front', mimeType: 'image/png', data: Buffer.from('art') } });
    await prisma.userMetadataOverride.create({ data: { entityType: 'track', entityKey: 'track', field: 'title', value: 'Manual' } });
    await prisma.metadataPreference.create({ data: { entityType: 'album', entityKey: 'album', field: 'title', source: 'user' } });
    await prisma.identificationCandidate.create({ data: {
      entityType: 'album', entityKey: 'album', musicBrainzId: 'release', title: 'Candidate',
      confidence: 1, metadata: '{}'
    } });
    const plexAlbum = { ratingKey: 'album', type: 'album', title: 'Plex album', parentRatingKey: 'artist', year: 1994 };
    const plexTrack = { ratingKey: 'track', type: 'track', parentRatingKey: 'album', title: 'Plex track', index: 1, parentIndex: 2 };
    const plex = { makeRequest: async endpoint => ({ MediaContainer: { Metadata: endpoint.endsWith('/children') ? [plexTrack] : [plexAlbum] } }) };
    const service = new AlbumResetService(prisma, plex);

    await assert.rejects(new AlbumResetService(prisma, {
      makeRequest: async endpoint => ({ MediaContainer: { Metadata: endpoint.endsWith('/children') ? [] : [plexAlbum] } })
    }).reset('album'), /do not match Plex/);
    assert.equal((await prisma.plexAlbum.findUnique({ where: { ratingKey: 'album' } })).title, 'Scraped album');
    await assert.rejects(service.reset('missing'), /Album not found/);
    await assert.rejects(new AlbumResetService(prisma, {
      makeRequest: async () => { throw new Error('connection error'); }
    }).reset('album'), error => error.statusCode === 503 && /nothing was reset/.test(error.message));

    const failingPrisma = {
      plexAlbum: prisma.plexAlbum, plexArtist: prisma.plexArtist,
      $transaction: fn => prisma.$transaction(tx => fn(new Proxy(tx, {
        get: (target, key) => key === 'trackArtist'
          ? { deleteMany: async () => { throw new Error('Simulated failure'); } }
          : target[key]
      })))
    };
    await assert.rejects(new AlbumResetService(failingPrisma, plex).reset('album'), /Simulated failure/);
    assert.equal((await prisma.plexAlbum.findUnique({ where: { ratingKey: 'album' } })).title, 'Scraped album');
    assert.equal(await prisma.albumArtist.count({ where: { albumKey: 'album' } }), 1);

    assert.deepEqual(await service.reset('album'), { trackCount: 1 });
    const album = await prisma.plexAlbum.findUnique({ where: { ratingKey: 'album' } });
    const track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'track' } });
    assert.equal(album.title, 'Plex album');
    assert.equal(album.parentRatingKey, 'artist');
    assert.equal(album.year, 1994);
    assert.equal(album.musicBrainzId, null);
    assert.equal(album.userTitle, null);
    assert.equal(album.workId, null);
    assert.equal(track.title, 'Plex track');
    assert.equal(track.index, 1);
    assert.equal(track.discNumber, 2);
    assert.equal(track.musicBrainzTrackId, null);
    assert.equal(track.userComposer, null);
    assert.equal(track.workId, null);
    assert.equal(track.viewCount, 7);
    assert.equal(track.file, 'music.flac');
    assert.equal(await prisma.albumArtist.count({ where: { albumKey: 'album' } }), 0);
    assert.equal(await prisma.trackArtist.count({ where: { trackKey: 'track' } }), 0);
    assert.equal(await prisma.workPartTrack.count({ where: { trackKey: 'track' } }), 0);
    assert.equal(await prisma.albumArtwork.count({ where: { albumKey: 'album' } }), 0);
    assert.equal(await prisma.userMetadataOverride.count(), 0);
    assert.equal(await prisma.metadataPreference.count(), 0);
    assert.equal(await prisma.identificationCandidate.count(), 0);
    assert.equal(await prisma.trackArtist.count({ where: { trackKey: 'other-track' } }), 1);
    assert.equal(await prisma.workPartTrack.count({ where: { trackKey: 'other-track' } }), 1);
    assert.ok(await prisma.work.findUnique({ where: { id: work.id } }));
    assert.ok(await prisma.plexArtist.findUnique({ where: { ratingKey: 'artist' } }));
  } finally {
    if (prisma) await prisma.$disconnect();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
