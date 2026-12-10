const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const DiscogsImportService = require('../services/discogsImportService');
const IdentificationService = require('../services/identificationService');

test('Discogs and MusicBrainz prefer track performers without losing other credits', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'music-credits-'));
  const previousUrl = process.env.DATABASE_URL;
  const databaseUrl = `file:${path.join(directory, 'test.db')}`;
  let prisma;
  let identification;
  try {
    execFileSync(process.execPath, [
      require.resolve('prisma/build/index.js'), 'db', 'push', '--schema',
      path.join(__dirname, '..', 'prisma', 'schema.sqlite.prisma'), '--skip-generate'
    ], { cwd: path.join(__dirname, '..'), env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: 'pipe' });
    process.env.DATABASE_URL = databaseUrl;
    prisma = require('../prismaClient');
    for (const album of ['discogs', 'musicbrainz']) {
      await prisma.plexAlbum.create({ data: { ratingKey: album, key: album, title: album } });
      for (let index = 1; index <= 4; index++) {
        await prisma.plexTrack.create({
          data: { ratingKey: `${album}-${index}`, key: `${album}-${index}`, title: `Track ${index}`, index, parentRatingKey: album }
        });
      }
    }
    await prisma.plexArtist.create({ data: { ratingKey: 'manual', key: 'manual', title: 'Manual Performer' } });
    const performerType = await prisma.artistType.create({ data: { name: 'Performer' } });
    for (const trackKey of ['discogs-1', 'musicbrainz-1']) {
      await prisma.trackArtist.create({ data: { trackKey, artistKey: 'manual', artistTypeId: performerType.id } });
    }

    const release = {
      id: 1, title: 'Discogs album',
      extraartists: [
        { id: 1, name: 'Alice', role: 'Soprano Vocals' },
        { id: 2, name: 'Bob', role: 'Bass Vocals' },
        { id: 3, name: 'Composer', role: 'Composed By' },
        { id: 4, name: 'Writer', role: 'Libretto By' },
        { id: 2, name: 'Bob', role: 'Bass Vocals', tracks: '2' }
      ],
      tracklist: [
        { position: '1', title: 'First', extraartists: [{ id: 1, name: 'Alice', role: 'Soprano Vocals [Solo]' }] },
        { position: '2', title: 'Second' },
        { position: '3', title: 'Third', extraartists: [{ id: 3, name: 'Composer', role: 'Composed By' }] },
        { position: '4', title: 'Fourth', extraartists: [{ id: 1, name: 'Alice', role: 'Soprano Vocals' }] }
      ]
    };
    const discogs = new DiscogsImportService({
      source: { key: 'discogs', label: 'Discogs', getRelease: async () => release }
    });
    const preview = await discogs.preview('discogs', 1);
    const excluded = preview.discogs.creditOptions.find(credit => credit.source === 'track' && credit.discogsOrdinal === 4 && credit.artistName === 'Alice');
    const workSelections = Object.fromEntries(preview.mapping.workGroups.map(group => [group.key, { mode: 'none' }]));
    await discogs.apply('discogs', 1, {
      trackMappings: [1, 2, 3, 4].map(index => ({ discogsOrdinal: index, localTrackKey: `discogs-${index}` })),
      excludedCreditKeys: [excluded.creditKey],
      workSelections
    });

    const creditsFor = async trackKey => (await prisma.trackArtist.findMany({
      where: { trackKey }, include: { artist: true, artistType: true }
    })).map(credit => `${credit.artist.title}/${credit.artistType.name}`).sort();
    assert.deepEqual(await creditsFor('discogs-1'), ['Alice/Soprano', 'Composer/Composer', 'Manual Performer/Performer', 'Writer/Librettist']);
    assert.deepEqual(await creditsFor('discogs-2'), ['Bob/Bass', 'Composer/Composer', 'Writer/Librettist']);
    assert.deepEqual(await creditsFor('discogs-3'), ['Alice/Soprano', 'Bob/Bass', 'Composer/Composer', 'Writer/Librettist']);
    assert.deepEqual(await creditsFor('discogs-4'), ['Composer/Composer', 'Writer/Librettist']);
    const albumCredits = await prisma.albumArtist.findMany({ where: { albumKey: 'discogs' }, include: { artist: true } });
    assert.deepEqual([...new Set(albumCredits.map(credit => credit.artist.title))].sort(), ['Alice', 'Bob', 'Composer', 'Writer']);

    const alice = { id: 'alice', name: 'MB Alice', type: 'Person' };
    const bob = { id: 'bob', name: 'MB Bob', type: 'Person' };
    const composer = { id: 'composer', name: 'MB Composer', type: 'Person', disambiguation: 'composer' };
    const artistCredits = [alice, bob, composer].map(artist => ({ artist }));
    identification = new IdentificationService();
    await identification.prisma.$disconnect();
    identification.prisma = prisma;
    identification.ensureArtistFromMusicBrainz = async artist => prisma.plexArtist.upsert({
      where: { ratingKey: `mb-${artist.id}` },
      update: {},
      create: { ratingKey: `mb-${artist.id}`, key: `mb-${artist.id}`, title: artist.name }
    });
    identification.resolveTrackWorkContext = async track => ({ recording: track.recording, workRelation: null });
    const mbRelease = {
      'artist-credit': artistCredits,
      media: [{ position: 1, tracks: [
        { number: '1', title: 'First', 'artist-credit': artistCredits, recording: {
          id: 'recording-1', 'artist-credit': artistCredits,
          relations: [{ type: 'vocal', artist: alice }, { type: 'composer', artist: composer }]
        } },
        { number: '2', title: 'Second', recording: { id: 'recording-2', 'artist-credit': artistCredits } },
        { number: '3', title: 'Third', 'artist-credit': [{ artist: bob }], recording: {
          id: 'recording-3', 'artist-credit': artistCredits
        } },
        { number: '4', title: 'Fourth', recording: {
          id: 'recording-4', 'artist-credit': artistCredits, relations: [{ type: 'composer', artist: composer }]
        } }
      ] }]
    };
    const album = await prisma.plexAlbum.findUnique({ where: { ratingKey: 'musicbrainz' }, include: { tracks: true } });
    await identification.applyReleaseTrackMetadata(album, mbRelease);
    assert.deepEqual(await creditsFor('musicbrainz-1'), ['MB Alice/Vocal', 'MB Composer/Composer', 'Manual Performer/Performer']);
    assert.deepEqual(await creditsFor('musicbrainz-2'), ['MB Alice/Performer', 'MB Bob/Performer', 'MB Composer/Composer']);
    assert.deepEqual(await creditsFor('musicbrainz-3'), ['MB Bob/Performer', 'MB Composer/Composer']);
    assert.deepEqual(await creditsFor('musicbrainz-4'), ['MB Alice/Performer', 'MB Bob/Performer', 'MB Composer/Composer']);

    for (const albumKey of ['work-credits', 'work-excluded']) {
      await prisma.plexAlbum.create({ data: { ratingKey: albumKey, key: albumKey, title: albumKey } });
      for (let index = 1; index <= 6; index++) {
        await prisma.plexTrack.create({
          data: { ratingKey: `${albumKey}-${index}`, key: `${albumKey}-${index}`, title: `Track ${index}`, index, parentRatingKey: albumKey }
        });
      }
    }
    const workRelease = {
      id: 2, title: 'Two concertos',
      artists: [
        { id: 21, name: 'Pianist' }, { id: 22, name: 'Violinist' },
        { id: 23, name: 'Conductor' }, { id: 24, name: 'Orchestra' }
      ],
      extraartists: [
        { id: 23, name: 'Conductor', role: 'Conductor' },
        { id: 24, name: 'Orchestra', role: 'Orchestra' },
        { id: 25, name: 'Work Composer', role: 'Composed By' }
      ],
      tracklist: [
        { type_: 'index', title: 'Piano Concerto', extraartists: [{ id: 21, name: 'Pianist', role: 'Piano' }],
          sub_tracks: [{ position: '1', title: 'First' }, { position: '2', title: 'Second' }, { position: '3', title: 'Third' }] },
        { type_: 'index', title: 'Violin Concerto', extraartists: [{ id: 22, name: 'Violinist', role: 'Violin' }],
          sub_tracks: [{ position: '4', title: 'First' }, { position: '5', title: 'Second' },
            { position: '6', title: 'Third', extraartists: [{ id: 26, name: 'Guest', role: 'Vocals' }] }] }
      ]
    };
    const workDiscogs = new DiscogsImportService({ source: { key: 'discogs', label: 'Discogs', getRelease: async () => workRelease } });
    const workPreview = await workDiscogs.preview('work-credits', 2);
    const workOptions = Object.fromEntries(workPreview.mapping.workGroups.map(group => [group.key, { mode: 'none' }]));
    const workMappings = albumKey => [1, 2, 3, 4, 5, 6].map(index => ({ discogsOrdinal: index, localTrackKey: `${albumKey}-${index}` }));
    await workDiscogs.apply('work-credits', 2, { trackMappings: workMappings('work-credits'), workSelections: workOptions });
    for (const index of [1, 2, 3]) {
      assert.deepEqual(await creditsFor(`work-credits-${index}`), ['Conductor/Conductor', 'Orchestra/Orchestra', 'Pianist/Piano', 'Work Composer/Composer']);
    }
    for (const index of [4, 5]) {
      assert.deepEqual(await creditsFor(`work-credits-${index}`), ['Conductor/Conductor', 'Orchestra/Orchestra', 'Violinist/Violin', 'Work Composer/Composer']);
    }
    assert.deepEqual(await creditsFor('work-credits-6'), ['Guest/Vocals', 'Violinist/Violin', 'Work Composer/Composer']);

    const violinCredit = workPreview.discogs.creditOptions.find(credit =>
      credit.source === 'track' && credit.discogsOrdinal === 4 && credit.artistName === 'Violinist');
    await workDiscogs.apply('work-excluded', 2, {
      trackMappings: workMappings('work-excluded'), workSelections: workOptions, excludedCreditKeys: [violinCredit.creditKey]
    });
    assert.deepEqual(await creditsFor('work-excluded-4'), ['Conductor/Conductor', 'Orchestra/Orchestra', 'Work Composer/Composer']);
    assert.deepEqual(await creditsFor('work-excluded-5'), ['Conductor/Conductor', 'Orchestra/Orchestra', 'Violinist/Violin', 'Work Composer/Composer']);
  } finally {
    if (prisma) await prisma.$disconnect();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
