const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const DiscogsImportService = require('../services/discogsImportService');
const IdentificationService = require('../services/identificationService');
const { suggestPerformerComposers } = require('../utils/composerMatching');

test('composer matching rejects ambiguity and conflicting MusicBrainz IDs', async () => {
  const composers = [
    { ratingKey: 'one', title: 'Same Name', musicBrainzId: 'id-one' },
    { ratingKey: 'two', title: 'Same Name', musicBrainzId: 'id-two' }
  ];
  const prisma = {
    plexAlbum: { findUnique: async () => ({ parentRatingKey: null, work: null, albumArtists: [] }) },
    plexArtist: { findMany: async () => composers }
  };
  const result = await suggestPerformerComposers(prisma, 'album', [
    { key: 'ambiguous', name: 'Same Name' },
    { key: 'id-match', name: 'Different Name', musicBrainzId: 'id-one' },
    { key: 'id-conflict', name: 'Same Name', musicBrainzId: 'id-other' }
  ]);
  assert.equal(result.options[0].existingArtistKey, null);
  assert.equal(result.options[1].existingArtistKey, 'one');
  assert.equal(result.options[2].existingArtistKey, null);
  assert.equal(result.defaultKey, 'id-match');
});

test('composer suggestions prefer an album composer and selected performers persist through imports', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'music-composers-'));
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
    const composerType = await prisma.artistType.create({ data: { name: 'Composer' } });
    for (const [key, title] of [['beethoven', 'Ludwig van Beethoven'], ['chopin', 'Frederic Chopin']]) {
      await prisma.plexArtist.create({ data: { ratingKey: key, key, title } });
      await prisma.artistTypeAssignment.create({ data: { artistKey: key, artistTypeId: composerType.id } });
    }
    for (const albumKey of ['discogs-auto', 'discogs-manual', 'discogs-existing', 'discogs-opt-out', 'discogs-override', 'discogs-explicit', 'discogs-duplicate', 'mb-auto', 'mb-manual', 'mb-explicit']) {
      await prisma.plexAlbum.create({ data: { ratingKey: albumKey, key: albumKey, title: albumKey } });
      await prisma.albumArtist.create({ data: { albumKey, artistKey: 'chopin', artistTypeId: composerType.id } });
      await prisma.plexTrack.create({ data: { ratingKey: `${albumKey}-track`, key: `${albumKey}-track`, title: 'Track', index: 1, parentRatingKey: albumKey } });
    }
    const release = {
      id: 1, title: 'Release',
      artists: [
        { id: 1, name: 'Ludwig van Beethoven' },
        { id: 2, name: 'Frederic Chopin' },
        { id: 3, name: 'Guest Performer' }
      ],
      tracklist: [{ position: '1', title: 'Piece' }]
    };
    const discogs = new DiscogsImportService({ source: { key: 'discogs', label: 'Discogs', getRelease: async () => release } });
    const preview = await discogs.preview('discogs-auto', 1);
    const options = preview.mapping.performerComposers;
    assert.equal(options.options.find(option => option.key === options.defaultKey).name, 'Frederic Chopin');
    assert.equal(options.options.find(option => option.name === 'Ludwig van Beethoven').existingArtistKey, 'beethoven');
    assert.equal(options.options.find(option => option.name === 'Guest Performer').existingArtistKey, null);
    const mapping = albumKey => [{ discogsOrdinal: 1, localTrackKey: `${albumKey}-track` }];
    await discogs.apply('discogs-auto', 1, { trackMappings: mapping('discogs-auto') });
    let track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'discogs-auto-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'chopin');
    assert.equal(track.userComposer, 'Frederic Chopin');
    const manualKey = options.options.find(option => option.name === 'Guest Performer').key;
    await discogs.apply('discogs-manual', 1, { trackMappings: mapping('discogs-manual'), performerComposerKey: manualKey });
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'discogs-manual-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'discogs-artist:3');
    assert.equal(track.userComposer, 'Guest Performer');
    assert.ok(await prisma.albumArtist.findFirst({ where: { albumKey: 'discogs-manual', artistKey: 'discogs-artist:3', artistType: { name: 'Composer' } } }));
    await assert.rejects(discogs.apply('discogs-auto', 1, { performerComposerKey: 'credit:invalid' }), /Invalid performer composer selection/);
    const existingPreview = await discogs.preview('discogs-existing', 1);
    const group = existingPreview.mapping.workGroups[0];
    assert.equal(group.defaultChoice.mode, 'existing');
    await discogs.apply('discogs-existing', 1, {
      trackMappings: mapping('discogs-existing'), performerComposerKey: manualKey,
      workSelections: { [group.key]: { ...group.defaultChoice, manual: true } }
    });
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'discogs-existing-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'chopin');
    await discogs.apply('discogs-opt-out', 1, {
      trackMappings: mapping('discogs-opt-out'), performerComposerKey: '',
      workSelections: { [group.key]: { mode: 'none' } }
    });
    assert.equal(await prisma.albumArtist.count({ where: { albumKey: 'discogs-opt-out', artistKey: 'beethoven', artistType: { name: 'Composer' } } }), 0);
    await discogs.apply('discogs-override', 1, {
      trackMappings: mapping('discogs-override'), performerComposerKey: manualKey,
      artistOverrides: { [manualKey.slice('credit:'.length)]: { ratingKey: 'beethoven' } }
    });
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'discogs-override-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'beethoven');
    assert.ok(await prisma.albumArtist.findFirst({ where: { albumKey: 'discogs-override', artistKey: 'beethoven', artistType: { name: 'Performer' } } }));
    const explicitRelease = structuredClone(release);
    explicitRelease.extraartists = [{ id: 1, name: 'Ludwig van Beethoven', role: 'Composed By' }];
    const explicitDiscogs = new DiscogsImportService({ source: { key: 'discogs', label: 'Discogs', getRelease: async () => explicitRelease } });
    assert.equal((await explicitDiscogs.preview('discogs-explicit', 1)).mapping.performerComposers.defaultKey, null);
    await explicitDiscogs.apply('discogs-explicit', 1, { trackMappings: mapping('discogs-explicit'), performerComposerKey: manualKey });
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'discogs-explicit-track' } });
    assert.equal(track.userComposer, 'Ludwig van Beethoven');
    await prisma.plexArtist.create({ data: { ratingKey: 'duplicate-chopin', key: 'duplicate-chopin', title: 'Frederic Chopin' } });
    await prisma.work.create({ data: { title: 'Other Piece', composerKey: 'duplicate-chopin' } });
    const duplicateRelease = structuredClone(release);
    duplicateRelease.tracklist[0].title = 'Other Piece';
    const duplicateDiscogs = new DiscogsImportService({ source: { key: 'discogs', label: 'Discogs', getRelease: async () => duplicateRelease } });
    const duplicatePreview = await duplicateDiscogs.preview('discogs-duplicate', 1);
    assert.equal(duplicatePreview.mapping.workGroups[0].defaultChoice.mode, 'create');

    const beethoven = { id: 'mb-beethoven', name: 'Ludwig van Beethoven', type: 'Person', disambiguation: 'composer' };
    const chopin = { id: 'mb-chopin', name: 'Frederic Chopin', type: 'Person' };
    const guest = { id: 'mb-guest', name: 'New Performer', type: 'Person' };
    const artistCredits = [beethoven, chopin, guest].map(artist => ({ artist }));
    const mbRelease = {
      id: 'release-id', title: 'MB Release', 'artist-credit': artistCredits,
      media: [{ position: 1, tracks: [{
        number: '1', title: 'Piece',
        recording: { id: 'recording-id', 'artist-credit': artistCredits, relations: [
          { type: 'performance', work: { id: 'work-id', title: 'Piece' } }
        ] }
      }] }]
    };
    const mb = new IdentificationService();
    await mb.prisma.$disconnect();
    mb.prisma = prisma;
    mb.ensureArtistFromMusicBrainz = async artist => {
      if (artist.id === beethoven.id) return prisma.plexArtist.findUnique({ where: { ratingKey: 'beethoven' } });
      if (artist.id === chopin.id) return prisma.plexArtist.findUnique({ where: { ratingKey: 'chopin' } });
      return prisma.plexArtist.upsert({
        where: { ratingKey: artist.id }, update: {}, create: { ratingKey: artist.id, key: artist.id, title: artist.name }
      });
    };
    const mbOptions = await mb.getPerformerComposerOptions('mb-auto', mbRelease);
    assert.equal(mbOptions.options.find(option => option.key === mbOptions.defaultKey).name, 'Frederic Chopin');
    await mb.applyAlbumMetadata('mb-auto', mbRelease);
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'mb-auto-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'chopin');
    assert.equal(track.userComposer, 'Frederic Chopin');
    const otherRelease = structuredClone(mbRelease);
    otherRelease.id = 'other-release-id';
    otherRelease.media[0].tracks[0].recording.relations[0].work.id = 'other-work-id';
    await mb.applyAlbumMetadata('mb-manual', otherRelease, [], 'mb:mb-guest');
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'mb-manual-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'mb-guest');
    assert.equal(track.userComposer, 'New Performer');
    assert.ok(await prisma.albumArtist.findFirst({ where: { albumKey: 'mb-manual', artistKey: 'mb-guest', artistType: { name: 'Composer' } } }));
    await assert.rejects(mb.applyAlbumMetadata('mb-auto', mbRelease, [], 'mb:missing'), /Invalid performer composer selection/);
    const withComposer = structuredClone(mbRelease);
    withComposer.id = 'explicit-release-id';
    withComposer.media[0].tracks[0].recording.relations[0].work.id = 'explicit-work-id';
    withComposer.media[0].tracks[0].recording.relations[0].work.relations = [{ type: 'composer', artist: beethoven }];
    assert.equal((await mb.getPerformerComposerOptions('mb-explicit', withComposer)).defaultKey, null);
    await mb.applyAlbumMetadata('mb-explicit', withComposer, [], 'mb:mb-guest');
    track = await prisma.plexTrack.findUnique({ where: { ratingKey: 'mb-explicit-track' }, include: { work: true } });
    assert.equal(track.work.composerKey, 'beethoven');
    assert.equal(track.userComposer, 'Ludwig van Beethoven');
  } finally {
    if (prisma) await prisma.$disconnect();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
