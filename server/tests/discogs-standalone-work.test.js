const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const DiscogsImportService = require('../services/discogsImportService');

test('Discogs preview and apply create standalone works, respect selections, and reuse work parts', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'discogs-works-'));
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
    await prisma.plexAlbum.create({ data: { ratingKey: 'album', key: 'album', title: 'Album' } });
    await prisma.plexArtist.create({ data: { ratingKey: 'composer', key: 'composer', title: 'Composer' } });
    const composerType = await prisma.artistType.create({ data: { name: 'Composer' } });
    await prisma.albumArtist.create({ data: { albumKey: 'album', artistKey: 'composer', artistTypeId: composerType.id } });
    await prisma.work.create({ data: { title: 'Overture Extended', composerKey: 'composer' } });
    const existingWork = await prisma.work.create({ data: { title: 'Fanfare', composerKey: 'composer' } });
    for (let index = 1; index <= 7; index++) {
      await prisma.plexTrack.create({
        data: { ratingKey: `track${index}`, key: `track${index}`, title: `Track ${index}`, index, parentRatingKey: 'album' }
      });
    }

    const release = {
      id: 1, title: 'Album',
      tracklist: [
        { type_: 'track', title: 'Overture', position: '1' },
        { type_: 'index', title: 'Concerto', sub_tracks: [
          { title: 'Allegro', position: '2' }, { title: 'Largo', position: '3' }
        ] },
        { type_: 'track', title: 'Fanfare - Molto', position: '4' },
        { type_: 'track', title: 'Opt Out', position: '5' },
        { type_: 'track', title: 'Not Mapped', position: '6' },
        { type_: 'track', title: 'Scherzo - Presto', position: '7' }
      ]
    };
    const service = new DiscogsImportService({
      source: { key: 'discogs', label: 'Discogs', getRelease: async () => release }
    });
    const preview = await service.preview('album', 1);
    const groups = preview.mapping.workGroups;
    const byTitle = title => groups.find(group => group.title === title);
    assert.equal(byTitle('Overture').defaultChoice.mode, 'create');
    assert.equal(byTitle('Overture').standalone, true);
    assert.ok(byTitle('Overture').candidates.some(candidate => candidate.title === 'Overture Extended'));
    assert.deepEqual(byTitle('Fanfare').defaultChoice, { mode: 'existing', workId: existingWork.id });
    assert.equal(byTitle('Scherzo').defaultChoice.mode, 'create');
    assert.deepEqual(byTitle('Concerto').trackOrdinals, [2, 3]);

    const trackMappings = Array.from({ length: 5 }, (_, i) => ({
      discogsOrdinal: i + 1, localTrackKey: `track${i + 1}`
    }));
    trackMappings.push({ discogsOrdinal: 7, localTrackKey: 'track7' });
    const options = { trackMappings, workSelections: { [byTitle('Opt Out').key]: { mode: 'none' } } };
    const result = await service.apply('album', 1, options);
    assert.equal(result.discogs.linkedWorkTrackCount, 5);

    const tracks = await prisma.plexTrack.findMany({
      orderBy: { ratingKey: 'asc' }, include: { work: true, workPartTracks: { include: { workPart: true } } }
    });
    assert.deepEqual(tracks.map(track => track.work?.title || null), [
      'Overture', 'Concerto', 'Concerto', 'Fanfare', null, null, 'Scherzo'
    ]);
    assert.deepEqual(tracks.slice(0, 4).map(track => track.workPartTracks[0].workPart.title), [
      'Overture', 'Allegro', 'Largo', 'Molto'
    ]);
    assert.equal(tracks[6].workPartTracks[0].workPart.title, 'Presto');
    assert.equal(await prisma.work.count(), 5);
    assert.equal(await prisma.workPart.count(), 5);

    const updatedPreview = await service.preview('album', 1);
    const overture = updatedPreview.mapping.workGroups.find(group => group.title === 'Overture');
    assert.deepEqual(overture.defaultChoice, { mode: 'existing', workId: tracks[0].workId });
    await service.apply('album', 1, options);
    assert.equal(await prisma.work.count(), 5);
    assert.equal(await prisma.workPart.count(), 5);
    assert.equal(await prisma.workPartTrack.count(), 5);
  } finally {
    if (prisma) await prisma.$disconnect();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
