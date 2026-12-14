const prisma = require('../prismaClient');
const PlexDatabaseService = require('../plexDatabaseService');
const HistoryPlusService = require('./historyPlusService');
const { getHiddenLibrarySectionKeys } = require('../utils/demoMode');

const historyPlusService = new HistoryPlusService();

function collectionLeaves(item, collectionsById, visited = new Set()) {
  if (item.itemType !== 'collection') return [item];

  const childId = item.childCollectionId;
  const child = collectionsById.get(childId);
  if (!child || visited.has(childId)) return [];

  const nextVisited = new Set(visited);
  nextVisited.add(childId);
  return (child.items || []).flatMap(childItem =>
    collectionLeaves(childItem, collectionsById, nextVisited)
  );
}

function sortDate(item) {
  const value = item.originallyAvailableAt;
  const time = value ? new Date(value).getTime() : Number.MAX_SAFE_INTEGER;
  return Number.isFinite(time) ? time : Number.MAX_SAFE_INTEGER;
}

function historyPlusItem(event, content) {
  const raw = content.content || {};
  const contentType = content.type;
  const chapterId = contentType === 'chapter' ? raw.id : raw.chapterId || raw.chapter?.id;
  const sectionId = contentType === 'section' ? raw.id : null;
  const bookId = contentType === 'book' ? raw.id : raw.bookId || raw.book?.id || raw.chapter?.book?.id;

  return {
    name: `History Plus: ${content.eventTitleWithDates || event.title}`,
    title: content.title,
    mediaType: contentType === 'video' ? 'webvideo' : contentType,
    ratingKey: null,
    seasonNumber: null,
    episodeNumber: null,
    seriesTitle: null,
    summary: content.description || '',
    thumb: content.thumbnail || content.bookCoverUrl || null,
    webUrl: raw.url || null,
    bookTitle: content.bookTitle || null,
    bookAuthor: content.bookAuthor || null,
    bookCoverUrl: content.bookCoverUrl || null,
    eventId: event.id,
    eventTitle: content.eventTitle || event.title,
    eventTitleWithDates: content.eventTitleWithDates || event.title,
    contentId: raw.id,
    bookId,
    chapterId,
    sectionId,
    chapterNumber: content.chapterNumber || null,
    chapterTitle: content.chapterTitle || null,
    sectionNumber: content.sectionNumber || null,
    sectionTitle: content.sectionTitle || null
  };
}

async function getNextEpisodes(options = {}) {
  const database = options.prisma || prisma;
  const historyService = options.historyPlusService || historyPlusService;
  const settings = await database.settings.findUnique({ where: { id: 1 } });
  const collections = await database.mediaCollection.findMany({
    where: { removed: false },
    include: { items: true }
  });
  const collectionsById = new Map(collections.map(collection => [collection.id, collection]));
  const configuredName = settings?.collectionName?.trim();
  const root = configuredName
    ? collections.find(collection => collection.name?.toLowerCase() === configuredName.toLowerCase())
    : null;
  const hiddenSections = settings?.demoMode
    ? await getHiddenLibrarySectionKeys(database)
    : [];
  const libraryFilter = hiddenSections.length ? { sectionKey: { notIn: hiddenSections } } : {};
  const db = options.plexDatabase || new PlexDatabaseService(database);
  const result = [];

  if (root) {
    const rootItems = (root.items || []).slice().sort((a, b) => a.sortOrder - b.sortOrder);

    for (const rootItem of rootItems) {
      const leaves = collectionLeaves(rootItem, collectionsById, new Set([root.id]));
      const groupName = rootItem.itemType === 'collection'
        ? collectionsById.get(rootItem.childCollectionId)?.name || root.name
        : null;
      const showKeys = [...new Set(leaves
        .filter(item => item.itemType === 'show')
        .map(item => item.itemKey))];
      const movieKeys = [...new Set(leaves
        .filter(item => item.itemType === 'movie')
        .map(item => item.itemKey))];
      const [shows, movies] = await Promise.all([
        showKeys.length
          ? database.plexTVShow.findMany({
            where: { ratingKey: { in: showKeys }, removed: false, ...libraryFilter }
          })
          : [],
        movieKeys.length
          ? database.plexMovie.findMany({
            where: { ratingKey: { in: movieKeys }, removed: false, ...libraryFilter }
          })
          : []
      ]);
      const showsByKey = new Map(shows.map(show => [show.ratingKey, show]));
      const moviesByKey = new Map(movies.map(movie => [movie.ratingKey, movie]));
      const candidates = [];

      for (const leaf of leaves) {
        if (leaf.itemType === 'show') {
          const show = showsByKey.get(leaf.itemKey);
          if (!show) continue;
          const episode = await db.getNextUnwatchedEpisode(show.ratingKey);
          if (episode) {
            candidates.push({
              name: groupName || show.title,
              title: episode.title,
              mediaType: 'episode',
              ratingKey: episode.ratingKey,
              seasonNumber: episode.seasonNumber,
              episodeNumber: episode.episodeNumber,
              seriesTitle: show.title,
              summary: episode.summary || show.summary || '',
              thumb: show.thumb || episode.thumb || null,
              webUrl: null,
              year: show.year || null,
              originallyAvailableAt: episode.originallyAvailableAt,
              order: leaf.sortOrder || 0
            });
          }
        } else if (leaf.itemType === 'movie') {
          const movie = moviesByKey.get(leaf.itemKey);
          if (movie && (!movie.viewCount || movie.viewCount === 0)) {
            candidates.push({
              name: groupName || root.name,
              title: movie.title,
              mediaType: 'movie',
              ratingKey: movie.ratingKey,
              seasonNumber: null,
              episodeNumber: null,
              seriesTitle: null,
              summary: movie.summary || '',
              thumb: movie.thumb || null,
              webUrl: null,
              year: movie.year || null,
              originallyAvailableAt: movie.originallyAvailableAt,
              order: leaf.sortOrder || 0
            });
          }
        }
      }

      candidates.sort((a, b) => sortDate(a) - sortDate(b) || a.order - b.order);
      const next = candidates[0];
      if (next) result.push(next);
    }
  }

  const event = await historyService.getNextUnreviewedEvent();
  if (event) {
    const content = await historyService.getRandomContentFromEvent(event);
    if (content) result.push(historyPlusItem(event, content));
  }

  return { collectionName: root?.name || configuredName || null, items: result };
}

module.exports = { getNextEpisodes };
