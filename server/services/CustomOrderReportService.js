const failure = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const itemInclude = {
  book: { include: { bookCompletions: true } },
  chapter: { include: { chapterCompletions: true } },
  section: { include: { sectionCompletions: true } },
  game: { include: { gameCompletions: true } },
  movie: true,
  episode: true,
  storyContainedInBook: { select: { title: true } },
  containedStories: { select: { id: true, title: true } }
};

const label = key => key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());

function details(value, prefix = '', lines = []) {
  if (value === null || value === undefined || value === '') return lines;
  if (value instanceof Date) {
    lines.push(`  ${prefix}: ${value.toISOString()}`);
  } else if (Array.isArray(value)) {
    value.forEach((entry, index) => details(entry, `${prefix} ${index + 1}`, lines));
  } else if (typeof value === 'object') {
    for (const [key, entry] of Object.entries(value)) {
      details(entry, prefix ? `${prefix} - ${label(key)}` : label(key), lines);
    }
  } else {
    lines.push(`  ${prefix}: ${String(value).replace(/\r?\n/g, '\n    ')}`);
  }
  return lines;
}

class CustomOrderReportService {
  constructor(prisma) {
    this.prisma = prisma;
  }

  async generate(orderId) {
    if (!Number.isInteger(orderId) || orderId < 1 || orderId > 2147483647) {
      throw failure('Invalid custom order ID', 400);
    }
    const entries = [];
    const orders = new Map();
    const loadOrder = async id => {
      if (!orders.has(id)) {
        orders.set(id, await this.prisma.customOrder.findUnique({
          where: { id },
          include: { items: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], include: itemInclude } }
        }));
      }
      return orders.get(id);
    };
    const root = await loadOrder(orderId);
    if (!root) throw failure('Custom order not found', 404);
    const visit = async (order, path, ancestors, eligible) => {
      if (ancestors.has(order.id)) throw failure('Custom order contains a circular sub-order reference', 409);
      const nextAncestors = new Set([...ancestors, order.id]);
      for (const [index, item] of order.items.entries()) {
        const position = index + 1;
        if (item.mediaType === 'suborder' && item.referencedCustomOrderId) {
          const nested = await loadOrder(item.referencedCustomOrderId);
          if (!nested) throw failure(`Sub-order for "${item.title}" was not found`, 409);
          await visit(nested, `${path} > ${nested.name} (#${position})`, nextAncestors, eligible && !item.isWatched);
        } else {
          entries.push({ item, path, position, eligible, isNested: ancestors.size > 0 });
        }
      }
    };
    await visit(root, root.name, new Set(), true);

    const itemIds = entries.map(({ item }) => item.id);
    const bookIds = [...new Set(entries.map(({ item }) => item.bookId).filter(Boolean))];
    const completedIds = entries.filter(({ item }) => item.isWatched).map(({ item }) => item.id);
    const history = completedIds.length ? await this.prisma.watchLog.findMany({
      where: { customOrderItemId: { in: completedIds }, endTime: { not: null }, isPaused: false },
      orderBy: [{ startTime: 'asc' }, { id: 'asc' }]
    }) : [];
    const sessions = itemIds.length || bookIds.length ? await this.prisma.watchLog.findMany({
      where: {
        activityType: 'read',
        OR: [{ endTime: null }, { isPaused: true }],
        AND: [{ OR: [
          { customOrderItemId: { in: itemIds } },
          { customOrderItemId: null, bookId: { in: bookIds } }
        ] }]
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }]
    }) : [];
    const keys = [...new Set(entries.map(({ item }) => item.plexKey).filter(Boolean))];
    const [movies, episodes] = keys.length ? await Promise.all([
      this.prisma.plexMovie.findMany({ where: { ratingKey: { in: keys } } }),
      this.prisma.plexEpisode.findMany({ where: { ratingKey: { in: keys } } })
    ]) : [[], []];
    const movieMetadata = new Map(movies.map(record => [record.ratingKey, record]));
    const episodeMetadata = new Map(episodes.map(record => [record.ratingKey, record]));
    const sessionsFor = item => sessions.filter(session =>
      session.customOrderItemId === item.id ||
      (session.customOrderItemId === null && item.bookId && session.bookId === item.bookId &&
        (session.chapterId ?? null) === (item.chapterId ?? null) &&
        (session.sectionId ?? null) === (item.sectionId ?? null))
    );
    const completed = entries.filter(({ item }) => item.isWatched)
      .map(entry => ({ ...entry, history: history.filter(log => log.customOrderItemId === entry.item.id) }));
    const reading = entries.map(entry => ({ ...entry, sessions: sessionsFor(entry.item) }))
      .filter(entry => entry.sessions.length);
    const next = entries.find(({ item, eligible, isNested }) => eligible && !item.isWatched &&
      !(isNested && item.mediaType === 'book' && item.containedStories.length));

    const formatEntry = ({ item, path, position, sessions: activeSessions, history: activityHistory }) => {
      const { book, chapter, section, game, movie, episode, containedStories, storyContainedInBook, ...fields } = item;
      const lines = [`#${position} ${item.title}`, `  Order: ${path}`];
      details(fields, 'Item', lines);
      for (const [name, record] of Object.entries({
        Book: book, Chapter: chapter, Section: section, Game: game, Movie: movie,
        Episode: episode, 'Library metadata': item.mediaType === 'movie'
          ? movieMetadata.get(item.plexKey) : episodeMetadata.get(item.plexKey),
        'Contained in': storyContainedInBook, 'Contained stories': containedStories
      })) details(record, name, lines);
      if (activityHistory) details(activityHistory, 'Activity history', lines);
      if (activeSessions) {
        for (const session of activeSessions) {
          lines.push(`  Reading session: ${session.isPaused ? 'Paused' : 'Active'}`);
          details(session, 'Session', lines);
        }
      }
      return lines.join('\n');
    };
    const section = (title, items) => [
      title,
      '-'.repeat(title.length),
      items.length ? items.map(formatEntry).join('\n\n') : 'None'
    ].join('\n');
    return {
      name: root.name,
      text: [
        `CUSTOM ORDER REPORT: ${root.name}`,
        ...(root.description ? [`Description: ${root.description}`] : []),
        `Generated: ${new Date().toISOString()}`,
        section(`READ / WATCHED (${completed.length})`, completed),
        section(`CURRENTLY READING (${reading.length})`, reading),
        section('NEXT UP', next ? [next] : [])
      ].join('\n\n') + '\n'
    };
  }
}

module.exports = CustomOrderReportService;
