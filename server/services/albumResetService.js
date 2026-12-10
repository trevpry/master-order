class AlbumResetService {
  constructor(prisma, plex) {
    this.prisma = prisma;
    this.plex = plex;
  }

  async reset(albumKey) {
    const album = await this.prisma.plexAlbum.findUnique({
      where: { ratingKey: albumKey },
      include: { tracks: { select: { ratingKey: true } } }
    });
    if (!album || album.removed) {
      const error = new Error('Album not found');
      error.statusCode = 404;
      throw error;
    }

    const endpoint = `/library/metadata/${encodeURIComponent(albumKey)}`;
    let albumResponse;
    let tracksResponse;
    try {
      [albumResponse, tracksResponse] = await Promise.all([
        this.plex.makeRequest(endpoint),
        this.plex.makeRequest(`${endpoint}/children`)
      ]);
    } catch (cause) {
      const error = new Error('Could not retrieve the album from Plex; nothing was reset. Check the Plex connection and settings.', { cause });
      error.statusCode = 503;
      throw error;
    }
    const plexAlbum = albumResponse?.MediaContainer?.Metadata?.[0];
    const plexTracks = tracksResponse?.MediaContainer?.Metadata;
    if (!plexAlbum || String(plexAlbum.ratingKey) !== albumKey ||
      (plexAlbum.type && plexAlbum.type !== 'album') || !plexAlbum.title ||
      !plexAlbum.parentRatingKey || !Array.isArray(plexTracks)) {
      const error = new Error('Plex did not return valid album and track metadata; nothing was reset');
      error.statusCode = 409;
      throw error;
    }
    const tracksByKey = new Map(plexTracks.map(track => [String(track.ratingKey), track]));
    if (tracksByKey.size !== plexTracks.length || plexTracks.length !== album.tracks.length || album.tracks.some(track => {
      const source = tracksByKey.get(track.ratingKey);
      return !source || !source.title || (source.type && source.type !== 'track') ||
        (source.parentRatingKey && String(source.parentRatingKey) !== albumKey);
    })) {
      const error = new Error('Album tracks do not match Plex; nothing was reset. Merged or moved tracks cannot be restored automatically.');
      error.statusCode = 409;
      throw error;
    }

    const parentKey = String(plexAlbum.parentRatingKey);
    if (!await this.prisma.plexArtist.findUnique({ where: { ratingKey: parentKey }, select: { ratingKey: true } })) {
      const error = new Error('The original Plex album artist is missing locally; nothing was reset. Sync the artist first.');
      error.statusCode = 409;
      throw error;
    }
    const integer = value => {
      const parsed = Number.parseInt(value, 10);
      return Number.isFinite(parsed) ? parsed : null;
    };
    const originalDate = plexAlbum.originallyAvailableAt ? new Date(plexAlbum.originallyAvailableAt) : null;
    if (originalDate && Number.isNaN(originalDate.getTime())) {
      const error = new Error('Plex returned an invalid album date; nothing was reset');
      error.statusCode = 409;
      throw error;
    }
    const trackKeys = album.tracks.map(track => track.ratingKey);

    await this.prisma.$transaction(async tx => {
      const currentTracks = await tx.plexTrack.findMany({
        where: { parentRatingKey: albumKey }, select: { ratingKey: true }
      });
      if (currentTracks.length !== trackKeys.length || currentTracks.some(track => !tracksByKey.has(track.ratingKey) || !trackKeys.includes(track.ratingKey))) {
        const error = new Error('Album tracks changed during reset; nothing was reset. Please try again.');
        error.statusCode = 409;
        throw error;
      }

      await tx.plexAlbum.update({
        where: { ratingKey: albumKey },
        data: {
          title: plexAlbum.title, titleSort: plexAlbum.titleSort || null,
          summary: plexAlbum.summary || null, index: integer(plexAlbum.index),
          year: integer(plexAlbum.year), originallyAvailableAt: originalDate,
          parentRatingKey: parentKey, thumb: plexAlbum.thumb || null,
          art: plexAlbum.art || null, parentThumb: plexAlbum.parentThumb || null,
          musicBrainzId: null, musicBrainzReleaseDate: null, musicBrainzCountry: null,
          musicBrainzStatus: null, musicBrainzPackaging: null, musicBrainzLabel: null,
          musicBrainzBarcode: null, musicBrainzAsin: null, albumArtist: null, workId: null,
          userTitle: null, userReleaseDate: null, userLabel: null, metadataPreferences: null,
          identificationStatus: 'unidentified', identificationConfidence: null, lastIdentificationAttempt: null
        }
      });
      for (const trackKey of trackKeys) {
        const source = tracksByKey.get(trackKey);
        await tx.plexTrack.update({
          where: { ratingKey: trackKey },
          data: {
            title: source.title, titleSort: source.titleSort || null,
            summary: source.summary || null, index: integer(source.index),
            discNumber: integer(source.parentIndex), discTotal: integer(source.parentCount),
            grandparentRatingKey: source.grandparentRatingKey ? String(source.grandparentRatingKey) : null,
            thumb: source.thumb || null, art: source.art || null,
            parentThumb: source.parentThumb || null, grandparentThumb: source.grandparentThumb || null,
            musicBrainzTrackId: null, workId: null, userTitle: null, userComposer: null,
            metadataPreferences: null, identificationStatus: 'unidentified',
            identificationConfidence: null, lastIdentificationAttempt: null
          }
        });
      }
      await tx.albumArtist.deleteMany({ where: { albumKey } });
      await tx.trackArtist.deleteMany({ where: { trackKey: { in: trackKeys } } });
      await tx.workPartTrack.deleteMany({ where: { trackKey: { in: trackKeys } } });
      await tx.albumArtwork.deleteMany({ where: { albumKey } });
      const entities = { OR: [
        { entityType: 'album', entityKey: albumKey },
        { entityType: 'track', entityKey: { in: trackKeys } }
      ] };
      await tx.identificationCandidate.deleteMany({ where: entities });
      await tx.userMetadataOverride.deleteMany({ where: entities });
      await tx.metadataPreference.deleteMany({ where: entities });
    }, { timeout: 30000 });
    return { trackCount: trackKeys.length };
  }
}

module.exports = AlbumResetService;
