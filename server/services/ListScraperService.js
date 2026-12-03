const cheerio = require('cheerio');
const crypto = require('crypto');
// Use shared Prisma client to avoid SQLite connection contention
const { getParser } = require('./parsers/ParserRegistry');
const PlexDatabaseService = require('../plexDatabaseService');
const settingsService = require('../settingsService');
const { normalizeTitleForExactMatch } = require('../utils/titleMatching');

const prisma = require('../prismaClient');

class ListScraperService {
  constructor() {
    this.name = 'ListScraperService';
    this.plexDb = new PlexDatabaseService();
  }

  /**
   * Sleep for N milliseconds
   */
  sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * Resolve list-sync movie/episode data to canonical library metadata (ARR/Plex)
   * when possible. This is a final safety net before duplicate checks and DB writes.
   */
  async resolvePlexMetadata(itemData) {
    if (!itemData || (itemData.mediaType !== 'movie' && itemData.mediaType !== 'episode')) {
      return itemData;
    }

    const resolved = { ...itemData };
    const provider = await this.getLibraryProvider();

    if (provider === 'arr') {
      if (resolved.mediaType === 'episode') {
        const arrEpisode = await this.resolveArrEpisode(resolved);
        if (arrEpisode) {
          resolved.sourceProvider = 'arr';
          resolved.episodeId = arrEpisode.id;
          resolved.plexKey = null;
          resolved.title = arrEpisode.title || resolved.title;
          resolved.seriesTitle = arrEpisode.season?.show?.title || resolved.seriesTitle;
          resolved.seasonNumber = arrEpisode.season?.seasonNumber ?? resolved.seasonNumber;
          resolved.episodeNumber = arrEpisode.episodeNumber ?? resolved.episodeNumber;
          resolved.originalArtworkUrl = resolved.originalArtworkUrl || arrEpisode.season?.show?.posterUrl || arrEpisode.season?.show?.fanartUrl || null;
          resolved.plexShowFound = true;
          resolved.isFromTvdbOnly = false;
          return resolved;
        }

        const arrShow = await this.resolveArrShow(resolved.seriesTitle, resolved.tvdbYear);
        if (arrShow) {
          resolved.sourceProvider = 'arr';
          resolved.plexShowFound = true;
          resolved.isFromTvdbOnly = false;
          resolved.seriesTitle = arrShow.title;
          resolved.originalArtworkUrl = resolved.originalArtworkUrl || arrShow.posterUrl || arrShow.fanartUrl || null;
        }

        return resolved;
      }

      const arrMovie = await this.resolveArrMovie(resolved);
      if (arrMovie) {
        resolved.sourceProvider = 'arr';
        resolved.movieId = arrMovie.id;
        resolved.plexKey = null;
        resolved.title = arrMovie.title || resolved.title;
        resolved.tvdbYear = resolved.tvdbYear || arrMovie.year || null;
        resolved.originalArtworkUrl = resolved.originalArtworkUrl || arrMovie.posterUrl || arrMovie.fanartUrl || null;
        resolved.isFromTvdbOnly = false;
      }

      return resolved;
    }

    // Provider is Plex.
    if (resolved.mediaType === 'episode') {
      const seasonNumber = resolved.seasonNumber != null ? parseInt(resolved.seasonNumber) : null;
      const episodeNumber = resolved.episodeNumber != null ? parseInt(resolved.episodeNumber) : null;

      if (!resolved.seriesTitle || !Number.isInteger(seasonNumber) || !Number.isInteger(episodeNumber)) {
        return resolved;
      }

      try {
        const matches = await this.plexDb.searchTVEpisodes(resolved.seriesTitle, seasonNumber, episodeNumber);
        if (matches && matches.length > 0) {
          const normalizedSeries = normalizeTitleForExactMatch(resolved.seriesTitle);
          const exactSeriesMatch = matches.find(match => {
            const candidateSeries = normalizeTitleForExactMatch(match.showTitle || match.grandparentTitle || match.season?.show?.title || '');
            return candidateSeries === normalizedSeries;
          });

          if (exactSeriesMatch) {
            const plexEpisode = exactSeriesMatch;
            resolved.sourceProvider = 'plex';
            resolved.plexKey = plexEpisode.ratingKey || resolved.plexKey || null;
            resolved.title = plexEpisode.title || resolved.title;
            resolved.seriesTitle = plexEpisode.showTitle || plexEpisode.grandparentTitle || plexEpisode.season?.show?.title || resolved.seriesTitle;
            resolved.seasonNumber = Number.isInteger(plexEpisode.seasonIndex) ? plexEpisode.seasonIndex : seasonNumber;
            resolved.episodeNumber = Number.isInteger(plexEpisode.index) ? plexEpisode.index : episodeNumber;
            resolved.originalArtworkUrl = resolved.originalArtworkUrl || plexEpisode.thumb || plexEpisode.season?.show?.thumb || null;
            resolved.plexShowFound = true;
            resolved.isFromTvdbOnly = false;

            console.log(`[ListSync] Resolved episode to Plex metadata: ${resolved.seriesTitle} S${resolved.seasonNumber}E${resolved.episodeNumber} -> ${resolved.title} (${resolved.plexKey})`);
          } else {
            console.log(`[ListSync] Plex episode candidates found but exact series mismatch for "${resolved.seriesTitle}" S${seasonNumber}E${episodeNumber}`);
          }
        }
      } catch (error) {
        console.warn(`[ListSync] Failed episode Plex resolution for "${resolved.seriesTitle}" S${seasonNumber}E${episodeNumber}:`, error.message);
      }

      return resolved;
    }

    // Movie resolution
    try {
      if (resolved.plexKey) {
        const movieByKey = await this.plexDb.getMovieByRatingKey(resolved.plexKey);
        if (movieByKey) {
          resolved.sourceProvider = 'plex';
          resolved.title = movieByKey.title || resolved.title;
          resolved.originalArtworkUrl = resolved.originalArtworkUrl || movieByKey.thumb || null;
          resolved.tvdbYear = resolved.tvdbYear || movieByKey.year || null;
          resolved.isFromTvdbOnly = false;
          return resolved;
        }
      }

      if (resolved.title) {
        const candidateYear = resolved.tvdbYear != null ? parseInt(resolved.tvdbYear) : null;
        const matches = await this.plexDb.searchMovies(resolved.title, candidateYear);
        if (matches && matches.length > 0) {
          const normalizedTitle = normalizeTitleForExactMatch(resolved.title);
          const exactTitleMatch = matches.find(match => normalizeTitleForExactMatch(match.title || '') === normalizedTitle);

          if (exactTitleMatch) {
            const plexMovie = exactTitleMatch;
            resolved.sourceProvider = 'plex';
            resolved.plexKey = plexMovie.ratingKey || resolved.plexKey || null;
            resolved.title = plexMovie.title || resolved.title;
            resolved.originalArtworkUrl = resolved.originalArtworkUrl || plexMovie.thumb || null;
            resolved.tvdbYear = resolved.tvdbYear || plexMovie.year || null;
            resolved.isFromTvdbOnly = false;

            console.log(`[ListSync] Resolved movie to Plex metadata: ${resolved.title} (${resolved.plexKey})`);
          } else {
            console.log(`[ListSync] Plex movie candidates found but exact title mismatch for "${resolved.title}"; skipping Plex resolution`);
          }
        }
      }
    } catch (error) {
      console.warn(`[ListSync] Failed movie Plex resolution for "${resolved.title}":`, error.message);
    }

    return resolved;
  }

  /**
   * Generate a stable fingerprint for deduplication.
   * Do not include source position because list providers may renumber items.
   */
  generateFingerprint(item) {
    const normalized = [
      (item.mediaType || '').toLowerCase().trim(),
      (item.title || '').toLowerCase().trim(),
      (item.itemUrl || '').toLowerCase().trim(),
      (item.itemYear || '').toString().trim()
    ].join('::');
    return crypto.createHash('sha256').update(normalized).digest('hex').substring(0, 32);
  }

  /**
   * Scrape a list page using the appropriate parser
   * @param {Object} config - ListScrapeConfig record
   * @returns {Array<Object>} - Array of extracted items with fingerprints
   */
  async scrapeList(config) {
    const parserType = config.parserType || 'css-selectors';
    const parser = getParser(parserType);
    const items = await parser.parse(config);

    // Add fingerprints to all items
    return items.map((item, index) => ({
      ...item,
      position: item.position ?? index,
      fingerprint: this.generateFingerprint(item)
    }));
  }

  /**
   * Detect new items by comparing scraped list against tracked items
   * @param {number} configId - ListScrapeConfig ID
   * @param {Array} scrapedItems - Items from scrapeList()
   * @returns {Array} - New items not yet tracked
   */
  async detectNewItems(configId, scrapedItems) {
    const newItems = [];
    for (const item of scrapedItems) {
      const existing = await this.findOrMigrateTrackedItem(configId, item);
      if (!existing) {
        newItems.push(item);
      }
    }
    return newItems;
  }

  /**
   * Find an already tracked list item. First match by fingerprint, then fall back
   * to stable identity fields and migrate fingerprint/position forward.
   * This preserves continuity when parser position strategy changes.
   */
  async findOrMigrateTrackedItem(configId, item) {
    const byFingerprint = await prisma.listScrapedItem.findUnique({
      where: {
        listScrapeConfigId_fingerprint: {
          listScrapeConfigId: configId,
          fingerprint: item.fingerprint
        }
      }
    });

    if (byFingerprint) {
      if (item.position !== undefined && byFingerprint.position !== item.position) {
        await prisma.listScrapedItem.update({
          where: { id: byFingerprint.id },
          data: { position: item.position }
        });
        return { ...byFingerprint, position: item.position };
      }
      return byFingerprint;
    }

    const identityWhere = {
      listScrapeConfigId: configId,
      title: item.title,
      mediaType: item.mediaType || null,
      itemUrl: item.itemUrl || null
    };

    const byIdentity = await prisma.listScrapedItem.findFirst({
      where: identityWhere,
      orderBy: { id: 'asc' }
    });

    if (!byIdentity) {
      return null;
    }

    await prisma.listScrapedItem.update({
      where: { id: byIdentity.id },
      data: {
        fingerprint: item.fingerprint,
        position: item.position,
        itemYear: item.itemYear || byIdentity.itemYear,
        itemUrl: item.itemUrl || byIdentity.itemUrl,
        mediaType: item.mediaType || byIdentity.mediaType
      }
    });

    console.log(`[ListSync] Migrated tracked fingerprint for "${item.title}" to position ${item.position}`);

    return { ...byIdentity, fingerprint: item.fingerprint, position: item.position };
  }

  /**
   * Calculate the sortOrder for inserting a new item at a given list position
   * @param {number} configId - ListScrapeConfig ID
   * @param {number} customOrderId - CustomOrder ID
   * @param {number} position - The list position of the new item
   * @returns {number} - The sortOrder value to use
   */
  async calculateInsertSortOrder(configId, customOrderId, position) {
    // Find previously-tracked items around this position that have custom order items
    const prevTracked = await prisma.listScrapedItem.findFirst({
      where: {
        listScrapeConfigId: configId,
        position: { lt: position },
        customOrderItemId: { not: null },
        wasSkipped: false
      },
      orderBy: { position: 'desc' },
      include: { customOrderItem: { select: { sortOrder: true } } }
    });

    const nextTracked = await prisma.listScrapedItem.findFirst({
      where: {
        listScrapeConfigId: configId,
        position: { gt: position },
        customOrderItemId: { not: null },
        wasSkipped: false
      },
      orderBy: { position: 'asc' },
      include: { customOrderItem: { select: { sortOrder: true } } }
    });

    // Only insert into the middle when the new item is actually bracketed by
    // existing linked items from the same source list.
    if (prevTracked?.customOrderItem && nextTracked?.customOrderItem) {
      const prevSort = prevTracked.customOrderItem.sortOrder;
      const nextSort = nextTracked.customOrderItem.sortOrder;
      console.log(`[ListSync] Insert decision for position ${position}: BETWEEN tracked items (${prevTracked.position} -> sort ${prevSort}) and (${nextTracked.position} -> sort ${nextSort})`);
      // If there's room between them, use the midpoint
      if (nextSort - prevSort > 1) {
        return Math.floor((prevSort + nextSort) / 2);
      }
      // No room — shift everything after prevSort up by 1
      await prisma.customOrderItem.updateMany({
        where: {
          customOrderId,
          sortOrder: { gt: prevSort }
        },
        data: { sortOrder: { increment: 1 } }
      });
      return prevSort + 1;
    }

    // With only one side anchored, or no anchors at all, append to the end so
    // existing custom-order item ordering stays stable.
    const lastItem = await prisma.customOrderItem.findFirst({
      where: { customOrderId },
      orderBy: { sortOrder: 'desc' }
    });
    console.log(`[ListSync] Insert decision for position ${position}: APPEND (prev anchor: ${prevTracked?.position ?? 'none'}, next anchor: ${nextTracked?.position ?? 'none'})`);
    return lastItem ? lastItem.sortOrder + 1 : 1;
  }

  /**
   * Calculate sortOrder for a batch of new items using a stable snapshot of current
   * linked anchors so append ordering always matches source list ordering.
   * @param {number} configId
   * @param {number} customOrderId
   * @param {Array<{ item: Object }>} plannedItems
   * @returns {Map<string, number>} fingerprint -> sortOrder
   */
  async planInsertSortOrders(configId, customOrderId, plannedItems, currentFingerprints = null) {
    const assignments = new Map();
    if (!plannedItems || plannedItems.length === 0) return assignments;
    const currentSet = currentFingerprints ? new Set(currentFingerprints) : null;

    const sortedPlans = [...plannedItems].sort((a, b) => (a.item.position ?? 0) - (b.item.position ?? 0));

    const anchors = await prisma.listScrapedItem.findMany({
      where: {
        listScrapeConfigId: configId,
        customOrderItemId: { not: null },
        wasSkipped: false
      },
      orderBy: { position: 'asc' },
      include: { customOrderItem: { select: { id: true, sortOrder: true } } }
    });

    const validAnchors = anchors
      .filter(a => a.customOrderItem && (!currentSet || currentSet.has(a.fingerprint)))
      .map(a => ({
        position: a.position,
        sortOrder: a.customOrderItem.sortOrder,
        customOrderItemId: a.customOrderItem.id
      }));

    const lastItem = await prisma.customOrderItem.findFirst({
      where: { customOrderId },
      orderBy: { sortOrder: 'desc' }
    });
    let nextAppendSortOrder = lastItem ? lastItem.sortOrder + 1 : 1;

    for (const plan of sortedPlans) {
      const position = plan.item.position ?? 0;

      let prevAnchor = null;
      let nextAnchor = null;
      for (let i = 0; i < validAnchors.length; i++) {
        const anchor = validAnchors[i];
        if (anchor.position < position) {
          prevAnchor = anchor;
          continue;
        }
        if (anchor.position > position) {
          nextAnchor = anchor;
          break;
        }
      }

      if (prevAnchor && nextAnchor) {
        const prevSort = prevAnchor.sortOrder;
        const nextSort = nextAnchor.sortOrder;
        console.log(`[ListSync] Batch insert decision for position ${position}: BETWEEN tracked items (${prevAnchor.position} -> sort ${prevSort}) and (${nextAnchor.position} -> sort ${nextSort})`);

        if (nextSort - prevSort > 1) {
          const midpoint = Math.floor((prevSort + nextSort) / 2);
          assignments.set(plan.item.fingerprint, midpoint);
        } else {
          await prisma.customOrderItem.updateMany({
            where: {
              customOrderId,
              sortOrder: { gt: prevSort }
            },
            data: { sortOrder: { increment: 1 } }
          });

          const insertedSort = prevSort + 1;
          assignments.set(plan.item.fingerprint, insertedSort);

          // Keep in-memory anchor map aligned with shifted DB sort orders.
          for (const anchor of validAnchors) {
            if (anchor.sortOrder > prevSort) {
              anchor.sortOrder += 1;
            }
          }
        }
      } else {
        console.log(`[ListSync] Batch insert decision for position ${position}: APPEND (prev anchor: ${prevAnchor?.position ?? 'none'}, next anchor: ${nextAnchor?.position ?? 'none'})`);
        assignments.set(plan.item.fingerprint, nextAppendSortOrder);
        nextAppendSortOrder += 1;
      }
    }

    return assignments;
  }

  /**
   * Enforce that all custom order items linked to this list appear in scraped-list-position order.
   * Takes the existing sortOrder slots held by list items, sorts them, and reassigns them
   * in list-position order — so non-list items stay in their relative slots untouched.
   */
  async enforceListOrder(configId, customOrderId, options = {}) {
    const excludedIds = new Set(options.excludeCustomOrderItemIds || []);
    // Tracked items no longer in the scrape keep stale positions that can collide.
    const currentFingerprints = options.currentFingerprints ? new Set(options.currentFingerprints) : null;

    const trackedItems = (await prisma.listScrapedItem.findMany({
      where: {
        listScrapeConfigId: configId,
        customOrderItemId: { not: null }
      },
      orderBy: { position: 'asc' },
      include: { customOrderItem: { select: { id: true, sortOrder: true } } }
    })).filter(item => item.customOrderItem &&
      !excludedIds.has(item.customOrderItem.id) &&
      (!currentFingerprints || currentFingerprints.has(item.fingerprint)));

    if (trackedItems.length < 2) return;

    const positions = trackedItems.map(t => t.position);
    const uniquePositionCount = new Set(positions).size;
    if (uniquePositionCount !== positions.length) {
      console.warn(`[ListSync] Skipping enforceListOrder for config ${configId}: duplicate tracked positions detected (${positions.length - uniquePositionCount} duplicates).`);
      return;
    }

    // Collect current sortOrder values and sort them numerically
    const sortOrders = trackedItems.map(t => t.customOrderItem.sortOrder).sort((a, b) => a - b);

    // Reassign: each tracked item (in list position order) gets the corresponding sorted slot
    for (let i = 0; i < trackedItems.length; i++) {
      const item = trackedItems[i];
      if (item.customOrderItem.sortOrder !== sortOrders[i]) {
        await prisma.customOrderItem.update({
          where: { id: item.customOrderItem.id },
          data: { sortOrder: sortOrders[i] }
        });
      }
    }
  }

  /**
   * Add a matched item to a custom order
   * @param {number} customOrderId
   * @param {Object} itemData - Enriched item data
   * @param {number} sortOrder
   * @returns {Object} - Created CustomOrderItem
   */
  async addItemToOrder(customOrderId, itemData, sortOrder) {
    const resolvedItem = await this.resolvePlexMetadata(itemData);
    if (resolvedItem.mediaType === 'book') {
      const BookService = require('./BookService');
      const order = await prisma.customOrder.findUnique({ where: { id: customOrderId }, select: { name: true } });
      if (!order) throw new Error('Custom order not found');
      const book = resolvedItem.bookId
        ? await prisma.book.findUnique({ where: { id: resolvedItem.bookId } })
        : { title: resolvedItem.title, author: resolvedItem.bookAuthor, isbn: resolvedItem.bookIsbn };
      if (!book) throw new Error('Book not found');
      const prepared = await new BookService(prisma).prepareForCustomOrder(book, order.name);
      resolvedItem.bookId = prepared.id;
      resolvedItem.title = prepared.title;
      resolvedItem.originalArtworkUrl = prepared.coverUrl?.startsWith('/api/bookorbit/') ? null : prepared.coverUrl;
    }

    return await prisma.customOrderItem.create({
      data: {
        customOrderId,
        mediaType: resolvedItem.mediaType || 'movie',
        sourceProvider: resolvedItem.sourceProvider || (resolvedItem.movieId || resolvedItem.episodeId ? 'arr' : (resolvedItem.plexKey ? 'plex' : null)),
        plexKey: resolvedItem.plexKey || null,
        movieId: resolvedItem.movieId ? parseInt(resolvedItem.movieId) : null,
        episodeId: resolvedItem.episodeId ? parseInt(resolvedItem.episodeId) : null,
        title: resolvedItem.title,
        seasonNumber: resolvedItem.seasonNumber != null ? parseInt(resolvedItem.seasonNumber) : null,
        episodeNumber: resolvedItem.episodeNumber != null ? parseInt(resolvedItem.episodeNumber) : null,
        seriesTitle: resolvedItem.seriesTitle || null,
        sortOrder,
        // Comic fields
        comicSeries: resolvedItem.comicSeries || null,
        comicYear: resolvedItem.comicYear || null,
        comicIssue: resolvedItem.comicIssue || null,
        comicPublisher: resolvedItem.comicPublisher || null,
        comicVineId: resolvedItem.comicVineId || null,
        comicVineDetailsJson: resolvedItem.comicVineDetailsJson || null,
        comicVineSeriesId: resolvedItem.comicVineSeriesId || null,
        comicVineIssueId: resolvedItem.comicVineIssueId || null,
        comicIssueName: resolvedItem.comicIssueName || null,
        comicDescription: resolvedItem.comicDescription || null,
        comicCoverDate: resolvedItem.comicCoverDate || null,
        comicStoreDate: resolvedItem.comicStoreDate || null,
        comicCreators: resolvedItem.comicCreators || null,
        comicCharacters: resolvedItem.comicCharacters || null,
        comicStoryArcs: resolvedItem.comicStoryArcs || null,
        // Artwork
        originalArtworkUrl: resolvedItem.originalArtworkUrl || null,
        // TV/movie metadata
        tvdbId: resolvedItem.tvdbId || null,
        tvdbYear: resolvedItem.tvdbYear || null,
        tvdbOverview: resolvedItem.tvdbOverview || null,
        tvdbArtworkUrl: resolvedItem.tvdbArtworkUrl || null,
        // Web video
        webTitle: resolvedItem.webTitle || null,
        webUrl: resolvedItem.webUrl || null,
        webDescription: resolvedItem.webDescription || null,
        // Other
        bookId: resolvedItem.bookId || null,
        gameId: resolvedItem.gameId || null,
        isFromTvdbOnly: resolvedItem.isFromTvdbOnly || false
      }
    });
  }

  /**
   * Perform initial import — either import all items or mark them as skipped
   * @param {number} configId
   * @param {boolean} importAll - true: add all items; false: track all as skipped so future Check detects only new ones
   * @param {Object} matcherService - ListItemMatcherService instance
   */
  async initialImport(configId, importAll, matcherService) {
    const config = await prisma.listScrapeConfig.findUnique({
      where: { id: configId }
    });
    if (!config) throw new Error('List scrape config not found');

    const hasOrder = !!config.customOrderId;
    const results = { added: 0, skipped: 0, errors: [], notInPlex: [], notInLibrary: [] };

    // For CMRO parser with headImportCount, use smart pagination to count only NEW items
    let scrapedItems = [];
    let importableFingerprints = null;
    
    const isMarvelParser = config.parserType === 'marvel-comics';
    const headCount = config.headImportCount;
    const tailCount = config.tailImportCount;

    // CMRO parser with headImportCount should always use smart pagination to handle multi-page fetching
    if (isMarvelParser && headCount && headCount > 0) {
      // Smart pagination: page through, counting only NEW items until target is reached
      console.log(`[ListSync] Starting smart pagination for CMRO parser, targeting ${headCount} new items`);
      
      const parserConfig = config.parserConfig ? JSON.parse(config.parserConfig) : {};
      const startPage = parserConfig.startPage || 59;
      let currentPage = startPage;
      let newItemsFound = 0;
      const newFingerprints = new Set();

      while (newItemsFound < headCount) {
        // Scrape current page
        const configForPage = {
          ...config,
          parserConfig: JSON.stringify({ ...parserConfig, currentPage })
        };
        
        console.log(`[ListSync] Fetching page ${currentPage} (currently have ${newItemsFound}/${headCount} new items)`);
        const pageItems = await this.scrapeList(configForPage);
        if (pageItems.length === 0) {
          console.log(`[ListSync] No items found on page ${currentPage}, stopping pagination`);
          break; // No more pages
        }

        // Check each item on this page to see if it's new
        let itemsOnPageProcessed = 0;
        for (const item of pageItems) {
          // Stop processing this page if we've reached the target
          if (newItemsFound >= headCount) {
            console.log(`[ListSync] Reached target of ${headCount} new items, stopping`);
            break;
          }

          try {
            const matched = await matcherService.matchItem(item);
            
            // Add 10-second delay after ComicVine API calls
            if (item.mediaType === 'comic') {
              console.log('[ListSync] Waiting 10 seconds after ComicVine API call...');
              await this.sleep(10000);
            }
            
            const enriched = await this.resolvePlexMetadata(matched);
            const duplicate = await this.checkDuplicate(config.customOrderId, enriched);

            if (!duplicate) {
              // This is a NEW item
              newFingerprints.add(item.fingerprint);
              scrapedItems.push(item);
              newItemsFound++;
              itemsOnPageProcessed++;
              console.log(`[ListSync] Found new item on page ${currentPage}: "${item.title}" (${newItemsFound}/${headCount})`);
            } else {
              console.log(`[ListSync] Item on page ${currentPage} is duplicate: "${item.title}"`);
            }
          } catch (error) {
            console.error(`Error checking item "${item.title}":`, error.message);
          }
        }

        // Only move to next page if we haven't reached the target yet
        if (newItemsFound < headCount) {
          console.log(`[ListSync] Page ${currentPage} processed (${itemsOnPageProcessed} items), moving to next page`);
          currentPage++;
        }
      }

      console.log(`[ListSync] Smart pagination complete: found ${newItemsFound} new items across ${currentPage - startPage + 1} pages`);
      
      importableFingerprints = newFingerprints;
    } else if (importAll && hasOrder) {
      // Standard flow: scrape all at once and use slice for headImportCount/tailImportCount
      scrapedItems = await this.scrapeList(config);

      if (headCount && headCount > 0) {
        importableFingerprints = new Set(scrapedItems.slice(0, headCount).map(i => i.fingerprint));
      } else if (tailCount && tailCount > 0) {
        importableFingerprints = new Set(scrapedItems.slice(-tailCount).map(i => i.fingerprint));
      }
    } else {
      // No import requested, just scrape for preview/checking
      scrapedItems = await this.scrapeList(config);
    }

    // === PHASE 1: Match all items, detect duplicates and Plex availability ===
    // We must know about ALL duplicates before inserting anything so that
    // calculateInsertSortOrder can see anchors both before AND after each new item.
    const itemPlan = []; // { item, enriched, duplicate, shouldImport }

    for (const item of scrapedItems) {
      try {
        const shouldImport = hasOrder && importAll &&
          (importableFingerprints === null || importableFingerprints.has(item.fingerprint));

        if (!shouldImport) {
          itemPlan.push({ item, enriched: null, duplicate: null, shouldImport: false });
          continue;
        }

        const matched = await matcherService.matchItem(item);
        
        // Add 10-second delay after ComicVine API calls to avoid rate limiting
        if (item.mediaType === 'comic') {
          console.log('[ListSync] Waiting 10 seconds after ComicVine API call to avoid rate limiting...');
          await this.sleep(10000);
        }
        
        const enriched = await this.resolvePlexMetadata(matched);

        // Unresolved library item check — stop immediately, track the item, skip remaining.
        if (this.isUnresolvedLibraryItem(enriched)) {
          const unresolved = {
            title: item.title,
            mediaType: enriched.mediaType,
            sourceProvider: enriched.sourceProvider || null,
            reason: 'no_library_match'
          };
          results.notInPlex.push(unresolved);
          results.notInLibrary.push(unresolved);
          await prisma.listScrapedItem.upsert({
            where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
            update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, wasSkipped: true, notInPlex: true },
            create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, wasSkipped: true, notInPlex: true }
          });
          break; // Stop — user must acknowledge and retry
        }

        const duplicate = await this.checkDuplicate(config.customOrderId, enriched);
        itemPlan.push({ item, enriched, duplicate, shouldImport: true });
      } catch (error) {
        console.error(`Error matching item "${item.title}":`, error.message);
        results.errors.push({ title: item.title, error: error.message });
      }
    }

    // === PHASE 2: Link duplicates and skipped items (establishes anchor points) ===
    for (const { item, duplicate, shouldImport } of itemPlan) {
      if (shouldImport && duplicate) {
        await prisma.listScrapedItem.upsert({
          where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
          update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, customOrderItemId: duplicate.id, wasSkipped: false },
          create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, customOrderItemId: duplicate.id, wasSkipped: false }
        });
        results.skipped++;
      } else if (!shouldImport) {
        await prisma.listScrapedItem.upsert({
          where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
          update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, wasSkipped: true },
          create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, wasSkipped: true }
        });
        results.skipped++;
      }
    }

    // === PHASE 3: Insert new items (all anchor points are now visible) ===
    const createdCustomOrderItemIds = [];
    const plannedNewItems = itemPlan.filter(({ duplicate, shouldImport }) => shouldImport && !duplicate);
    const plannedSortOrders = await this.planInsertSortOrders(configId, config.customOrderId, plannedNewItems, scrapedItems.map(i => i.fingerprint));

    for (const { item, enriched, duplicate, shouldImport } of itemPlan) {
      if (!shouldImport || duplicate) continue;
      try {
        const sortOrder = plannedSortOrders.get(item.fingerprint) ??
          await this.calculateInsertSortOrder(configId, config.customOrderId, item.position);
        const createdItem = await this.addItemToOrder(config.customOrderId, enriched, sortOrder);
        createdCustomOrderItemIds.push(createdItem.id);
        await prisma.listScrapedItem.upsert({
          where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
          update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, customOrderItemId: createdItem.id, wasSkipped: false },
          create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, customOrderItemId: createdItem.id, wasSkipped: false }
        });
        results.added++;
      } catch (error) {
        console.error(`Error inserting item "${item.title}":`, error.message);
        results.errors.push({ title: item.title, error: error.message });
      }
    }

    // === PHASE 4: Enforce scraped list order on all linked items ===
    if (hasOrder && config.customOrderId) {
      await this.enforceListOrder(configId, config.customOrderId, {
        excludeCustomOrderItemIds: createdCustomOrderItemIds,
        currentFingerprints: scrapedItems.map(i => i.fingerprint)
      });
    }

    // Update config — don't mark as importedAll if we stopped early due to an unresolved library item.
    const stoppedEarly = results.notInPlex.length > 0;
    console.log(`[ListSync] initialImport COMPLETE — added:${results.added} skipped:${results.skipped} unresolved:${results.notInPlex.length} errors:${results.errors.length}`);
    if (results.notInPlex.length > 0) {
      console.log(`[ListSync] ⛔ UNRESOLVED LIBRARY ITEMS:`, JSON.stringify(results.notInPlex));
    }
    await prisma.listScrapeConfig.update({
      where: { id: configId },
      data: {
        importedAll: stoppedEarly ? false : importAll,
        lastCheckedAt: new Date(),
        lastItemCount: scrapedItems.length,
        lastError: null
      }
    });

    results.unresolvedSummary = this.summarizeUnresolved(results.notInLibrary.length > 0 ? results.notInLibrary : results.notInPlex);

    return results;
  }

  /**
   * Check for updates on a configured list
   * @param {number} configId
   * @param {Object} matcherService - ListItemMatcherService instance
   */
  async checkForUpdates(configId, matcherService) {
    const config = await prisma.listScrapeConfig.findUnique({
      where: { id: configId }
    });
    if (!config || !config.isActive) return { added: 0, checked: true };

    try {
      // For CMRO parser with headImportCount, use smart pagination
      let scrapedItems = [];
      const isMarvelParser = config.parserType === 'marvel-comics';
      const headCount = config.headImportCount;
      const tailCount = config.tailImportCount;
      
      if (isMarvelParser && headCount && headCount > 0) {
        // Smart pagination: page through until we find enough NEW items
        console.log(`[ListSync] Starting smart pagination for CMRO parser (checkForUpdates), targeting ${headCount} new items`);
        
        const parserConfig = config.parserConfig ? JSON.parse(config.parserConfig) : {};
        const startPage = parserConfig.startPage || 59;
        let currentPage = startPage;
        let newItemsFound = 0;

        while (newItemsFound < headCount) {
          // Scrape current page
          const configForPage = {
            ...config,
            parserConfig: JSON.stringify({ ...parserConfig, currentPage })
          };
          
          console.log(`[ListSync] checkForUpdates fetching page ${currentPage} (currently have ${newItemsFound}/${headCount} new items)`);
          const pageItems = await this.scrapeList(configForPage);
          if (pageItems.length === 0) {
            console.log(`[ListSync] No items found on page ${currentPage}, stopping pagination`);
            break; // No more pages
          }

          // Check each item on this page to see if it's new
          for (const item of pageItems) {
            if (newItemsFound >= headCount) {
              console.log(`[ListSync] Reached target of ${headCount} new items, stopping`);
              break;
            }

            // Check if this item is already tracked (with legacy fingerprint migration)
            const existing = await this.findOrMigrateTrackedItem(configId, item);

            if (!existing) {
              // This is a NEW item
              scrapedItems.push(item);
              newItemsFound++;
              console.log(`[ListSync] Found new item on page ${currentPage}: "${item.title}" (${newItemsFound}/${headCount})`);
            }
          }

          // Only move to next page if we haven't reached the target yet
          if (newItemsFound < headCount) {
            currentPage++;
          }
        }

        console.log(`[ListSync] Smart pagination complete: found ${newItemsFound} new items`);
        
      } else {
        // Standard flow: scrape once
        scrapedItems = await this.scrapeList(config);
      }

      const newItems = await this.detectNewItems(configId, scrapedItems);

      // Build eligible fingerprint set based on head/tail limits
      let eligibleFingerprints = null;
      if (config.customOrderId) {
        if (headCount && headCount > 0) {
          eligibleFingerprints = new Set(scrapedItems.slice(0, headCount).map(i => i.fingerprint));
        } else if (tailCount && tailCount > 0) {
          eligibleFingerprints = new Set(scrapedItems.slice(-tailCount).map(i => i.fingerprint));
        }
        // null means no limit — all items eligible
      }

      // Also find orphaned tracked items: fingerprint exists but customOrderItemId was set to null
      // by onDelete:SetNull (i.e. the linked CustomOrderItem was deleted after import)
      const orphanedTracked = await prisma.listScrapedItem.findMany({
        where: {
          listScrapeConfigId: configId,
          customOrderItemId: null,
          wasSkipped: false
        },
        select: { fingerprint: true }
      });
      const orphanedFingerprints = new Set(orphanedTracked.map(i => i.fingerprint));
      const orphanedItems = scrapedItems.filter(i => orphanedFingerprints.has(i.fingerprint));

      // Re-check items previously skipped because they weren't resolved to a library item —
      // they may have been added since.
      const previouslyNotInPlex = await prisma.listScrapedItem.findMany({
        where: {
          listScrapeConfigId: configId,
          notInPlex: true,
          customOrderItemId: null
        },
        select: { fingerprint: true }
      });
      const notInPlexFingerprints = new Set(previouslyNotInPlex.map(i => i.fingerprint));
      const retryItems = scrapedItems.filter(i => notInPlexFingerprints.has(i.fingerprint));

      // Find items that were previously skipped due to head/tail limits but now fall
      // within the expanded range (user increased headImportCount/tailImportCount),
      // or are now eligible because the limit was removed entirely.
      let newlyEligibleItems = [];
      if (config.customOrderId) {
        const previouslySkipped = await prisma.listScrapedItem.findMany({
          where: {
            listScrapeConfigId: configId,
            wasSkipped: true,
            notInPlex: false,
            customOrderItemId: null
          },
          select: { fingerprint: true }
        });
        const skippedFingerprints = new Set(previouslySkipped.map(i => i.fingerprint));
        const eligible = eligibleFingerprints || new Set(scrapedItems.map(i => i.fingerprint));
        newlyEligibleItems = scrapedItems.filter(i =>
          eligible.has(i.fingerprint) && skippedFingerprints.has(i.fingerprint)
        );
      }

      // Apply head/tail limit to new items, orphaned items, and retry items
      const isEligible = (item) => !eligibleFingerprints || eligibleFingerprints.has(item.fingerprint);
      const eligibleNewItems = newItems.filter(isEligible);
      const eligibleOrphanedItems = orphanedItems.filter(isEligible);
      const eligibleRetryItems = retryItems.filter(isEligible);

      // Track new items that fall outside the head/tail limit as skipped
      if (config.customOrderId) {
        const skippedNewItems = newItems.filter(i => !isEligible(i));
        for (const item of skippedNewItems) {
          await prisma.listScrapedItem.upsert({
            where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
            update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, wasSkipped: true },
            create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, wasSkipped: true }
          });
        }
      }

      // Deduplicate: don't double-process items already in newItems or orphanedItems
      const processedFingerprints = new Set([...eligibleNewItems, ...eligibleOrphanedItems].map(i => i.fingerprint));
      const uniqueRetryItems = eligibleRetryItems.filter(i => !processedFingerprints.has(i.fingerprint));
      const allProcessed = new Set([...processedFingerprints, ...uniqueRetryItems.map(i => i.fingerprint)]);
      const uniqueEligibleItems = newlyEligibleItems.filter(i => !allProcessed.has(i.fingerprint));

      const itemsToProcess = [...eligibleNewItems, ...eligibleOrphanedItems, ...uniqueRetryItems, ...uniqueEligibleItems];
      // Sort by list position so we process items in order — if we hit a not-in-Plex item,
      // we stop BEFORE processing any items that come after it
      itemsToProcess.sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
      const results = { added: 0, newItemsFound: itemsToProcess.length, errors: [], notInPlex: [], notInLibrary: [] };

      // If not linked to an order, just track new items
      if (!config.customOrderId) {
        for (const item of newItems) {
          await prisma.listScrapedItem.create({
            data: {
              listScrapeConfigId: configId,
              title: item.title,
              position: item.position,
              itemUrl: item.itemUrl,
              itemYear: item.itemYear,
              mediaType: item.mediaType,
              fingerprint: item.fingerprint,
              wasSkipped: true
            }
          });
        }
        results.newItemsFound = newItems.length;
        await prisma.listScrapeConfig.update({
          where: { id: configId },
          data: { lastCheckedAt: new Date(), lastItemCount: scrapedItems.length, lastError: null }
        });
        return results;
      }

      // === PHASE 1: Match all items, detect duplicates and Plex availability ===
      const updatePlan = [];

      for (const item of itemsToProcess) {
        try {
          const matched = await matcherService.matchItem(item);
          
          // Add 10-second delay after ComicVine API calls to avoid rate limiting
          if (item.mediaType === 'comic') {
            console.log('[ListSync] Waiting 10 seconds after ComicVine API call to avoid rate limiting...');
            await this.sleep(10000);
          }
          
          const enriched = await this.resolvePlexMetadata(matched);

          // Unresolved library item check — stop immediately.
          if (this.isUnresolvedLibraryItem(enriched)) {
            const unresolved = {
              title: item.title,
              mediaType: enriched.mediaType,
              sourceProvider: enriched.sourceProvider || null,
              reason: 'no_library_match'
            };
            results.notInPlex.push(unresolved);
            results.notInLibrary.push(unresolved);
            await prisma.listScrapedItem.upsert({
              where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
              update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, wasSkipped: true, notInPlex: true },
              create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, wasSkipped: true, notInPlex: true }
            });
            break; // Stop — user must acknowledge and retry
          }

          const duplicate = await this.checkDuplicate(config.customOrderId, enriched);
          updatePlan.push({ item, enriched, duplicate });
        } catch (error) {
          console.error(`Error matching item "${item.title}":`, error.message);
          results.errors.push({ title: item.title, error: error.message });
        }
      }

      // === PHASE 2: Link duplicates first (establishes anchor points for correct ordering) ===
      for (const { item, duplicate } of updatePlan) {
        if (!duplicate) continue;
        await prisma.listScrapedItem.upsert({
          where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
          update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, customOrderItemId: duplicate.id, wasSkipped: false },
          create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, customOrderItemId: duplicate.id, wasSkipped: false }
        });
      }

      // === PHASE 3: Insert new items (all anchor points now visible) ===
      const createdCustomOrderItemIds = [];
      const plannedNewItems = updatePlan.filter(({ duplicate }) => !duplicate);
      const plannedSortOrders = await this.planInsertSortOrders(configId, config.customOrderId, plannedNewItems, scrapedItems.map(i => i.fingerprint));

      for (const { item, enriched, duplicate } of updatePlan) {
        if (duplicate) continue;
        try {
          const sortOrder = plannedSortOrders.get(item.fingerprint) ??
            await this.calculateInsertSortOrder(configId, config.customOrderId, item.position);
          const createdItem = await this.addItemToOrder(config.customOrderId, enriched, sortOrder);
          createdCustomOrderItemIds.push(createdItem.id);

          await prisma.listScrapedItem.upsert({
            where: { listScrapeConfigId_fingerprint: { listScrapeConfigId: configId, fingerprint: item.fingerprint } },
            update: { title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, customOrderItemId: createdItem.id, wasSkipped: false, notInPlex: false },
            create: { listScrapeConfigId: configId, title: item.title, position: item.position, itemUrl: item.itemUrl, itemYear: item.itemYear, mediaType: item.mediaType, fingerprint: item.fingerprint, customOrderItemId: createdItem.id, wasSkipped: false, notInPlex: false }
          });
          results.added++;
        } catch (error) {
          console.error(`Error inserting item "${item.title}":`, error.message);
          results.errors.push({ title: item.title, error: error.message });
        }
      }

      // === PHASE 4: Enforce scraped list order on all linked items ===
      await this.enforceListOrder(configId, config.customOrderId, {
        excludeCustomOrderItemIds: createdCustomOrderItemIds,
        currentFingerprints: scrapedItems.map(i => i.fingerprint)
      });

      console.log(`[ListSync] checkForUpdates COMPLETE — added:${results.added} unresolved:${results.notInPlex.length} errors:${results.errors.length}`);
      if (results.notInPlex.length > 0) {
        console.log(`[ListSync] ⛔ UNRESOLVED LIBRARY ITEMS:`, JSON.stringify(results.notInPlex));
      }

      await prisma.listScrapeConfig.update({
        where: { id: configId },
        data: {
          lastCheckedAt: new Date(),
          lastItemCount: scrapedItems.length,
          lastError: null
        }
      });

      results.unresolvedSummary = this.summarizeUnresolved(results.notInLibrary.length > 0 ? results.notInLibrary : results.notInPlex);

      return results;
    } catch (error) {
      console.error(`[ListSync] checkForUpdates error for config ${configId}:`, error.message);
      try {
        await prisma.listScrapeConfig.updateMany({
          where: { id: configId },
          data: {
            lastCheckedAt: new Date(),
            lastError: error.message?.substring(0, 500) || 'Unknown error'
          }
        });
      } catch (updateError) {
        console.error(`[ListSync] Failed to update config ${configId} after error:`, updateError.message);
      }
      throw error;
    }
  }

  /**
   * Check if an enriched item already exists in the custom order
   */
  async getLibraryProvider() {
    try {
      const settings = await settingsService.getSettings();
      return settings?.libraryProvider === 'arr' ? 'arr' : 'plex';
    } catch (error) {
      console.warn('[ListSync] Failed to read libraryProvider setting, defaulting to plex:', error.message);
      return 'plex';
    }
  }

  async resolveArrMovie(itemData) {
    if (itemData.movieId) {
      const byId = await prisma.movie.findUnique({
        where: { id: parseInt(itemData.movieId) },
        select: { id: true, title: true, year: true, posterUrl: true, fanartUrl: true, removed: true }
      });
      if (byId && !byId.removed) {
        return byId;
      }
    }

    if (!itemData.title) {
      return null;
    }

    const normalizedTitle = normalizeTitleForExactMatch(itemData.title);
    const matches = await prisma.movie.findMany({
      where: {
        removed: false,
        ...(itemData.tvdbYear != null ? { year: parseInt(itemData.tvdbYear) } : {})
      },
      select: { id: true, title: true, year: true, posterUrl: true, fanartUrl: true }
    });

    return matches.find((movie) => normalizeTitleForExactMatch(movie.title || '') === normalizedTitle) || null;
  }

  async resolveArrShow(seriesTitle, year) {
    if (!seriesTitle) {
      return null;
    }

    const normalizedSeries = normalizeTitleForExactMatch(seriesTitle);
    const matches = await prisma.show.findMany({
      where: {
        removed: false,
        ...(year != null ? { year: parseInt(year) } : {})
      },
      select: { id: true, title: true, year: true, posterUrl: true, fanartUrl: true }
    });

    return matches.find((show) => normalizeTitleForExactMatch(show.title || '') === normalizedSeries) || null;
  }

  async resolveArrEpisode(itemData) {
    if (itemData.episodeId) {
      const byId = await prisma.episode.findUnique({
        where: { id: parseInt(itemData.episodeId) },
        include: {
          season: {
            include: { show: true }
          }
        }
      });
      if (byId && !byId.removed && !byId.season?.removed && !byId.season?.show?.removed) {
        return byId;
      }
    }

    const seasonNumber = itemData.seasonNumber != null ? parseInt(itemData.seasonNumber) : null;
    const episodeNumber = itemData.episodeNumber != null ? parseInt(itemData.episodeNumber) : null;
    if (!itemData.seriesTitle || !Number.isInteger(seasonNumber) || !Number.isInteger(episodeNumber)) {
      return null;
    }

    const normalizedSeries = normalizeTitleForExactMatch(itemData.seriesTitle);
    const candidates = await prisma.episode.findMany({
      where: {
        removed: false,
        season: {
          seasonNumber,
          removed: false,
          show: { removed: false }
        },
        episodeNumber
      },
      include: {
        season: {
          include: { show: true }
        }
      }
    });

    return candidates.find((episode) => {
      const candidateSeries = normalizeTitleForExactMatch(episode.season?.show?.title || '');
      return candidateSeries === normalizedSeries;
    }) || null;
  }

  isUnresolvedLibraryItem(enrichedItem) {
    if (!enrichedItem || (enrichedItem.mediaType !== 'movie' && enrichedItem.mediaType !== 'episode')) {
      return false;
    }

    if (enrichedItem.mediaType === 'movie') {
      return !enrichedItem.plexKey && !enrichedItem.movieId;
    }

    return !enrichedItem.plexKey && !enrichedItem.episodeId && !enrichedItem.plexShowFound;
  }

  summarizeUnresolved(unresolvedItems = []) {
    const summary = {
      total: unresolvedItems.length,
      byProvider: {},
      byReason: {},
      byProviderAndReason: {},
    };

    for (const item of unresolvedItems) {
      const provider = item?.sourceProvider || 'unknown';
      const reason = item?.reason || 'unspecified';

      summary.byProvider[provider] = (summary.byProvider[provider] || 0) + 1;
      summary.byReason[reason] = (summary.byReason[reason] || 0) + 1;

      if (!summary.byProviderAndReason[provider]) {
        summary.byProviderAndReason[provider] = {};
      }
      summary.byProviderAndReason[provider][reason] = (summary.byProviderAndReason[provider][reason] || 0) + 1;
    }

    return summary;
  }

  async reprocessUnresolved(configId, matcherService, options = {}) {
    const {
      dryRun = true,
      limit = 200,
      includeAlreadyLinked = false,
    } = options;

    const config = await prisma.listScrapeConfig.findUnique({ where: { id: configId } });
    if (!config) {
      throw new Error('List scrape config not found');
    }

    const unresolvedItems = await prisma.listScrapedItem.findMany({
      where: {
        listScrapeConfigId: configId,
        notInPlex: true,
        ...(includeAlreadyLinked ? {} : { customOrderItemId: null }),
      },
      orderBy: { position: 'asc' },
      take: Math.max(1, Math.min(limit, 5000)),
    });

    const result = {
      configId,
      dryRun,
      scanned: unresolvedItems.length,
      nowResolvable: 0,
      linkedToExisting: 0,
      created: 0,
      clearedWithoutOrder: 0,
      stillUnresolved: 0,
      errors: 0,
      unresolvedSummary: null,
      details: [],
    };

    for (const tracked of unresolvedItems) {
      try {
        const matched = await matcherService.matchItem({
          title: tracked.title,
          mediaType: tracked.mediaType,
          itemUrl: tracked.itemUrl,
          itemYear: tracked.itemYear,
          position: tracked.position,
        });

        const enriched = await this.resolvePlexMetadata(matched);
        const unresolved = this.isUnresolvedLibraryItem(enriched);

        if (unresolved) {
          result.stillUnresolved += 1;
          result.details.push({
            listScrapedItemId: tracked.id,
            title: tracked.title,
            mediaType: tracked.mediaType,
            outcome: 'still_unresolved',
            sourceProvider: enriched.sourceProvider || null,
          });
          continue;
        }

        result.nowResolvable += 1;

        if (!config.customOrderId) {
          result.clearedWithoutOrder += 1;
          if (!dryRun) {
            await prisma.listScrapedItem.update({
              where: { id: tracked.id },
              data: {
                notInPlex: false,
                wasSkipped: true,
              },
            });
          }

          result.details.push({
            listScrapedItemId: tracked.id,
            title: tracked.title,
            mediaType: tracked.mediaType,
            outcome: dryRun ? 'would_clear_unresolved' : 'cleared_unresolved',
            sourceProvider: enriched.sourceProvider || null,
          });
          continue;
        }

        const duplicate = await this.checkDuplicate(config.customOrderId, enriched);
        if (duplicate) {
          result.linkedToExisting += 1;
          if (!dryRun) {
            await prisma.listScrapedItem.update({
              where: { id: tracked.id },
              data: {
                customOrderItemId: duplicate.id,
                wasSkipped: false,
                notInPlex: false,
              },
            });
          }

          result.details.push({
            listScrapedItemId: tracked.id,
            title: tracked.title,
            mediaType: tracked.mediaType,
            outcome: dryRun ? 'would_link_duplicate' : 'linked_duplicate',
            customOrderItemId: duplicate.id,
            sourceProvider: enriched.sourceProvider || null,
          });
          continue;
        }

        const sortOrder = await this.calculateInsertSortOrder(configId, config.customOrderId, tracked.position);
        let createdItemId = null;
        if (!dryRun) {
          const createdItem = await this.addItemToOrder(config.customOrderId, enriched, sortOrder);
          createdItemId = createdItem.id;

          await prisma.listScrapedItem.update({
            where: { id: tracked.id },
            data: {
              customOrderItemId: createdItem.id,
              wasSkipped: false,
              notInPlex: false,
            },
          });
        }

        result.created += 1;
        result.details.push({
          listScrapedItemId: tracked.id,
          title: tracked.title,
          mediaType: tracked.mediaType,
          outcome: dryRun ? 'would_create_item' : 'created_item',
          customOrderItemId: createdItemId,
          sourceProvider: enriched.sourceProvider || null,
        });
      } catch (error) {
        result.errors += 1;
        result.details.push({
          listScrapedItemId: tracked.id,
          title: tracked.title,
          mediaType: tracked.mediaType,
          outcome: 'error',
          error: error.message,
        });
      }
    }

    const remainingUnresolved = result.details
      .filter((entry) => entry.outcome === 'still_unresolved')
      .map((entry) => ({ sourceProvider: entry.sourceProvider, reason: 'no_library_match' }));
    result.unresolvedSummary = this.summarizeUnresolved(remainingUnresolved);

    return result;
  }

  normalizeMaybeNumber(value) {
    if (value === null || value === undefined || value === '') {
      return null;
    }

    const parsed = parseInt(value, 10);
    return Number.isInteger(parsed) ? parsed : null;
  }

  async checkDuplicate(customOrderId, enrichedItem) {
    const mediaType = enrichedItem.mediaType;

    if (mediaType === 'movie') {
      if (enrichedItem.movieId) {
        return await prisma.customOrderItem.findFirst({
          where: { customOrderId, movieId: parseInt(enrichedItem.movieId) }
        });
      }

      if (enrichedItem.plexKey) {
        return await prisma.customOrderItem.findFirst({
          where: { customOrderId, plexKey: enrichedItem.plexKey }
        });
      }

      if (enrichedItem.title) {
        const normalizedTitle = normalizeTitleForExactMatch(enrichedItem.title);
        const year = this.normalizeMaybeNumber(enrichedItem.tvdbYear);
        const movieCandidates = await prisma.customOrderItem.findMany({
          where: {
            customOrderId,
            mediaType: 'movie',
          },
          select: {
            id: true,
            title: true,
            tvdbYear: true,
            sourceProvider: true,
          }
        });

        const exactTitleMatches = movieCandidates.filter((candidate) =>
          normalizeTitleForExactMatch(candidate.title || '') === normalizedTitle
        );

        if (year != null) {
          const yearMatches = exactTitleMatches.filter((candidate) => this.normalizeMaybeNumber(candidate.tvdbYear) === year);
          if (yearMatches.length > 0) {
            if (enrichedItem.sourceProvider === 'arr') {
              return yearMatches.find((candidate) => candidate.sourceProvider === 'arr') || yearMatches[0];
            }
            return yearMatches[0];
          }
        }

        if (exactTitleMatches.length > 0) {
          if (enrichedItem.sourceProvider === 'arr') {
            return exactTitleMatches.find((candidate) => candidate.sourceProvider === 'arr') || exactTitleMatches[0];
          }
          return exactTitleMatches[0];
        }
      }

      return null;
    }

    if (mediaType === 'episode') {
      if (enrichedItem.episodeId) {
        return await prisma.customOrderItem.findFirst({
          where: { customOrderId, episodeId: parseInt(enrichedItem.episodeId) }
        });
      }

      if (enrichedItem.plexKey) {
        return await prisma.customOrderItem.findFirst({
          where: { customOrderId, plexKey: enrichedItem.plexKey }
        });
      }

      const seasonNumber = this.normalizeMaybeNumber(enrichedItem.seasonNumber);
      const episodeNumber = this.normalizeMaybeNumber(enrichedItem.episodeNumber);
      if (enrichedItem.seriesTitle && seasonNumber != null && episodeNumber != null) {
        const normalizedSeries = normalizeTitleForExactMatch(enrichedItem.seriesTitle);
        const episodeCandidates = await prisma.customOrderItem.findMany({
          where: {
            customOrderId,
            mediaType: 'episode',
            seasonNumber,
            episodeNumber,
          },
          select: {
            id: true,
            seriesTitle: true,
            sourceProvider: true,
          }
        });

        const exactSeriesMatches = episodeCandidates.filter((candidate) =>
          normalizeTitleForExactMatch(candidate.seriesTitle || '') === normalizedSeries
        );

        if (exactSeriesMatches.length > 0) {
          if (enrichedItem.sourceProvider === 'arr') {
            return exactSeriesMatches.find((candidate) => candidate.sourceProvider === 'arr') || exactSeriesMatches[0];
          }
          return exactSeriesMatches[0];
        }
      }

      return null;
    }

    if (mediaType === 'comic') {
      return await prisma.customOrderItem.findFirst({
        where: {
          customOrderId,
          mediaType: 'comic',
          title: enrichedItem.title,
          comicSeries: enrichedItem.comicSeries || undefined
        }
      });
    }

    if (mediaType === 'book') {
      return await prisma.customOrderItem.findFirst({
        where: { customOrderId, mediaType: 'book', title: enrichedItem.title }
      });
    }

    if (mediaType === 'webvideo') {
      if (enrichedItem.webUrl) {
        return await prisma.customOrderItem.findFirst({
          where: { customOrderId, mediaType: 'webvideo', webUrl: enrichedItem.webUrl }
        });
      }

      if (enrichedItem.title) {
        const normalizedTitle = normalizeTitleForExactMatch(enrichedItem.title);
        const webVideoCandidates = await prisma.customOrderItem.findMany({
          where: {
            customOrderId,
            mediaType: 'webvideo'
          },
          select: {
            id: true,
            title: true,
            webUrl: true
          }
        });

        const exactTitleMatches = webVideoCandidates.filter((candidate) =>
          normalizeTitleForExactMatch(candidate.title || '') === normalizedTitle
        );

        if (exactTitleMatches.length > 0) {
          return exactTitleMatches[0];
        }
      }
    }

    if (mediaType === 'game') {
      return await prisma.customOrderItem.findFirst({
        where: { customOrderId, mediaType: 'game', title: enrichedItem.title }
      });
    }

    // Generic fallback
    return await prisma.customOrderItem.findFirst({
      where: { customOrderId, title: enrichedItem.title, mediaType }
    });
  }
}

module.exports = ListScraperService;
