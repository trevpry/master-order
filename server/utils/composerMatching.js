const { scoreArtistNameMatch } = require('./artistNameMatch');

async function suggestPerformerComposers(prisma, albumKey, performers) {
  const album = await prisma.plexAlbum.findUnique({
    where: { ratingKey: albumKey },
    select: {
      parentRatingKey: true,
      work: { select: { composerKey: true } },
      albumArtists: { where: { artistType: { name: 'Composer' } }, select: { artistKey: true } }
    }
  });
  if (!album) {
    const error = new Error('Album not found in local database');
    error.statusCode = 404;
    throw error;
  }
  const composers = await prisma.plexArtist.findMany({
    where: {
      removed: false,
      OR: [
        { artistTypes: { some: { artistType: { name: 'Composer' } } } },
        { works: { some: {} } },
        { albumArtists: { some: { artistType: { name: 'Composer' } } } }
      ]
    },
    select: { ratingKey: true, title: true, titleSort: true, userTitle: true, musicBrainzId: true }
  });
  const albumKeys = new Set([
    ...album.albumArtists.map(credit => credit.artistKey),
    album.work?.composerKey,
    ...(composers.some(composer => composer.ratingKey === album.parentRatingKey) ? [album.parentRatingKey] : [])
  ].filter(Boolean));
  const options = performers.map(performer => {
    const matches = composers.map(composer => ({
      composer,
      onAlbum: albumKeys.has(composer.ratingKey),
      score: performer.musicBrainzId && composer.musicBrainzId
        ? (composer.musicBrainzId === performer.musicBrainzId ? 2 : 0)
        : Math.max(...[composer.title, composer.userTitle, composer.titleSort].map(name => scoreArtistNameMatch(performer.name, name)))
    })).filter(match => match.score >= 0.9)
      .sort((a, b) => Number(b.score === 2) - Number(a.score === 2) || Number(b.onAlbum) - Number(a.onAlbum) || b.score - a.score);
    const best = matches[0];
    const ambiguous = best && matches[1] && best.onAlbum === matches[1].onAlbum && best.score === matches[1].score;
    return {
      ...performer,
      existingArtistKey: best && !ambiguous ? best.composer.ratingKey : null,
      onAlbum: Boolean(best && !ambiguous && best.onAlbum),
      matchScore: best && !ambiguous ? best.score : 0
    };
  });
  const matches = options.filter(option => option.existingArtistKey)
    .sort((a, b) => Number(b.onAlbum) - Number(a.onAlbum) || b.matchScore - a.matchScore);
  const best = matches[0];
  const ambiguous = best && matches[1] && best.onAlbum === matches[1].onAlbum &&
    best.matchScore === matches[1].matchScore && best.existingArtistKey !== matches[1].existingArtistKey;
  return { options, defaultKey: best && !ambiguous ? best.key : null };
}

module.exports = { suggestPerformerComposers };
