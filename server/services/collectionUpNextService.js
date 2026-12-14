const prisma = require('../prismaClient');
const PlexDatabaseService = require('../plexDatabaseService');
const { getIgnoredCollections, isInIgnoredCollection } = require('../utils/collectionSettings');
const { getHiddenLibrarySectionKeys } = require('../utils/demoMode');

function releaseTime(item) {
  const date = Date.parse(item.originallyAvailableAt);
  if (Number.isFinite(date)) return date;
  return item.year ? Date.UTC(item.year, 0, 1) : Infinity;
}

function getExcludedCollectionNames(settings) {
  return new Set([settings?.collectionName, ...getIgnoredCollections(settings || {})]
    .filter(Boolean).map(name => name.trim().toLowerCase()));
}

async function selectPartiallyWatchedMovie(movies, unwatchedMovies, settings, db = prisma) {
  const excluded = getExcludedCollectionNames(settings);
  const collections = await db.mediaCollection.findMany({
    where: { removed: false },
    include: { items: true }
  });
  const byId = new Map(collections.map(collection => [collection.id, collection]));
  const parents = new Map();
  for (const collection of collections) {
    if (excluded.has(collection.name.trim().toLowerCase())) continue;
    for (const item of collection.items) {
      if (item.itemType !== 'collection' || !byId.has(item.childCollectionId)) continue;
      if (!parents.has(item.childCollectionId)) parents.set(item.childCollectionId, []);
      parents.get(item.childCollectionId).push(collection.id);
    }
  }

  const eligibleByKey = new Map(unwatchedMovies.map(movie => [movie.ratingKey, movie]));
  const movieByKey = new Map(movies.map(movie => [movie.ratingKey, movie]));
  const buckets = new Map();
  for (const collection of collections) {
    if (excluded.has(collection.name.trim().toLowerCase())) continue;
    for (const item of collection.items) {
      if (item.itemType !== 'movie') continue;
      const movie = movieByKey.get(item.itemKey);
      if (!movie || (!(movie.viewCount > 0) && !eligibleByKey.has(item.itemKey))) continue;
      const pending = [collection.id];
      const visited = new Set();
      while (pending.length) {
        const id = pending.pop();
        if (visited.has(id)) continue;
        visited.add(id);
        if (!buckets.has(id)) buckets.set(id, { watched: false, unwatched: new Map() });
        const bucket = buckets.get(id);
        if (movie.viewCount > 0) bucket.watched = true;
        else bucket.unwatched.set(movie.ratingKey, eligibleByKey.get(movie.ratingKey));
        pending.push(...(parents.get(id) || []));
      }
    }
  }

  const partial = [...buckets.entries()].filter(([, bucket]) => bucket.watched && bucket.unwatched.size);
  const partialMovieKeys = new Set(partial.flatMap(([, bucket]) => [...bucket.unwatched.keys()]));
  const otherMovies = unwatchedMovies.filter(movie => !partialMovieKeys.has(movie.ratingKey));
  const priority = settings?.partiallyWatchedCollectionPercent ?? 75;
  const usePartial = partial.length > 0 && (Math.random() * 100 < priority || otherMovies.length === 0);

  if (usePartial) {
    const [collectionId, bucket] = partial[Math.floor(Math.random() * partial.length)];
    const candidates = [...bucket.unwatched.values()];
    const movie = candidates[Math.floor(Math.random() * candidates.length)];
    const collection = byId.get(collectionId);
    console.log(`[PWCP] Selected partially watched Jellyfin collection "${collection.name}"`);
    return {
      ...movie,
      selectedCollectionId: collectionId,
      selectedCollectionName: collection.name,
      selectedViaPartiallyWatchedPriority: true,
      skipCollectionExpansion: true
    };
  }

  const pool = otherMovies.length ? otherMovies : unwatchedMovies;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function selectCollectionUpNext(seed, db = prisma, { eligibleMovieKeys } = {}) {
  if (!seed?.ratingKey || !/^[0-9a-f]{32}$/i.test(seed.ratingKey) || seed.libraryProvider === 'arr') return seed;
  const settings = await db.settings.findUnique({ where: { id: 1 } });
  const hiddenSectionKeys = await getHiddenLibrarySectionKeys(db);
  const ignored = getIgnoredCollections(settings || {});
  const excluded = getExcludedCollectionNames(settings);
  const collections = await db.mediaCollection.findMany({
    where: { removed: false },
    include: { items: true }
  });
  const byId = new Map(collections.map(collection => [collection.id, collection]));
  const roots = new Set();
  const pending = collections.filter(collection =>
    seed.selectedCollectionId != null
      ? collection.id === seed.selectedCollectionId
      : seed.selectedCollectionName
      ? collection.name === seed.selectedCollectionName
      : collection.items.some(item => item.itemKey === seed.ratingKey)
  ).map(collection => collection.id);
  const ancestors = new Set();
  while (pending.length) {
    const id = pending.pop();
    if (ancestors.has(id)) continue;
    ancestors.add(id);
    const collection = byId.get(id);
    if (!excluded.has(collection.name.trim().toLowerCase())) roots.add(id);
    if (seed.selectedCollectionId == null && !seed.selectedCollectionName) {
      for (const parent of collections) {
        if (parent.items.some(item => item.childCollectionId === id)) pending.push(parent.id);
      }
    }
  }
  if (!roots.size) return seed;

  const keys = new Set([seed.ratingKey]);
  const visited = new Set();
  const descendants = [...roots];
  while (descendants.length) {
    const id = descendants.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const collection = byId.get(id);
    if (!collection || excluded.has(collection.name.trim().toLowerCase())) continue;
    for (const item of collection.items) {
      if (item.itemType === 'collection') descendants.push(item.childCollectionId);
      else keys.add(item.itemKey);
    }
  }

  const [movies, shows] = await Promise.all([
    db.plexMovie.findMany({
      where: {
        ratingKey: { in: [...keys] },
        removed: false,
        ...(hiddenSectionKeys.length > 0 && { sectionKey: { notIn: hiddenSectionKeys } })
      }
    }),
    db.plexTVShow.findMany({
      where: {
        ratingKey: { in: [...keys] },
        removed: false,
        ...(hiddenSectionKeys.length > 0 && { sectionKey: { notIn: hiddenSectionKeys } })
      }
    })
  ]);
  const customItems = await db.customOrderItem.findMany({
    where: {
      customOrder: { isActive: true },
      OR: [
        { plexKey: { in: [...keys] } },
        { mediaType: 'episode', seriesTitle: { in: shows.map(show => show.title) } }
      ]
    },
    select: { plexKey: true, seriesTitle: true, mediaType: true }
  });
  const eligible = item => !isInIgnoredCollection(item.collections, ignored) &&
    !customItems.some(custom => custom.plexKey === item.ratingKey ||
      (custom.mediaType === 'episode' && custom.seriesTitle === item.title));
  const candidates = movies.filter(movie => eligible(movie) && !(movie.viewCount > 0) &&
    (!eligibleMovieKeys || eligibleMovieKeys.has(movie.ratingKey)))
    .map(movie => ({ media: { ...movie, type: 'movie', libraryType: 'movie', orderType: 'MOVIES_GENERAL' }, date: releaseTime(movie) }));
  const plexDb = new PlexDatabaseService(db);
  for (const show of shows.filter(eligible)) {
    // Episode rows, not potentially stale show/season counters, determine what is unplayed.
    const episode = await plexDb.getNextUnwatchedEpisode(show.ratingKey);
    if (!episode) continue;
    candidates.push({
      date: releaseTime(episode),
      media: {
        ...show,
        type: 'episode',
        libraryType: 'tv',
        orderType: 'TV_GENERAL',
        episodeRatingKey: episode.ratingKey,
        episodeTitle: episode.title,
        nextEpisodeTitle: episode.title,
        seasonNumber: episode.seasonNumber,
        currentSeason: episode.seasonNumber,
        episodeNumber: episode.episodeNumber,
        currentEpisode: episode.episodeNumber,
        seasonTitle: episode.seasonTitle,
        totalEpisodesInSeason: episode.totalEpisodesInSeason,
        duration: episode.duration,
        summary: episode.summary || show.summary
      }
    });
  }
  candidates.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.media.title.localeCompare(b.media.title) || a.media.ratingKey.localeCompare(b.media.ratingKey);
  });
  if (!candidates.length) return {
    error: 'No unplayed collection items available',
    message: 'No unplayed collection items available',
    orderType: seed.orderType || 'TV_GENERAL'
  };
  return {
    ...candidates[0].media,
    ...(seed.selectedCollectionName && {
      ...(seed.selectedCollectionId != null && { selectedCollectionId: seed.selectedCollectionId }),
      selectedCollectionName: seed.selectedCollectionName,
      selectedViaPartiallyWatchedPriority: seed.selectedViaPartiallyWatchedPriority,
      skipCollectionExpansion: true
    }),
    otherCollections: [...roots].map(id => ({ title: byId.get(id).name, items: [] }))
  };
}

module.exports = { selectCollectionUpNext, selectPartiallyWatchedMovie };
