// Lazily load the shared client so pure parsing/matching logic can be used without a DB.
let prismaInstance = null;
const prisma = new Proxy({}, {
  get: (_target, property) => {
    prismaInstance = prismaInstance || require('../prismaClient');
    return prismaInstance[property];
  }
});
const DiscogsService = require('./discogsService');
const { scoreArtistNameMatch, splitArtistNameAndType } = require('../utils/artistNameMatch');
const { isPerformanceCredit } = require('../utils/musicCreditTypes');
const { suggestPerformerComposers } = require('../utils/composerMatching');
const IdentificationService = require('./identificationService');

// Discogs credit roles that describe production/packaging rather than musical contribution.
const EXCLUDED_ROLE_PATTERNS = [
  /engineer/i, /producer/i, /produced by/i, /mastered/i, /mixed by/i, /recorded by/i, /remaster/i,
  /photograph/i, /design/i, /artwork/i, /art direction/i, /liner notes/i, /layout/i, /edited by/i,
  /editor/i, /translated/i, /coordinator/i, /management/i, /a&r/i, /^notes$/i, /lacquer/i,
  /graphics/i, /cover/i, /illustration/i, /supervised/i, /booklet/i, /copyright/i, /phonographic/i,
  /^other$/i, /technician/i, /tape op/i, /programmed by/i, /lettering/i, /typography/i, /^text by$/i,
  /sleeve/i, /authoring/i, /transfer/i, /restoration/i, /executive/i, /^painting$/i, /^logo$/i
];

const ROLE_TYPE_MAP = [
  [/^(composed by|composer|music by)$/i, 'Composer'],
  [/^(written-by|written by|songwriter)$/i, 'Writer'],
  [/^conductor$/i, 'Conductor'],
  [/^orchestra$/i, 'Orchestra'],
  [/^(libretto by|librettist)$/i, 'Librettist'],
  [/^(lyrics by|words by|lyricist)$/i, 'Lyricist'],
  [/^(chorus|choir)$/i, 'Choir'],
  [/^chorus master$/i, 'Chorus Master'],
  [/^(arranged by|arranger)$/i, 'Arranger'],
  [/^(orchestrated by|orchestration)$/i, 'Orchestrator'],
  [/^(performer|featuring|artist)$/i, 'Performer'],
  [/^vocals$/i, 'Vocals']
];

const normalizeText = (value) => String(value || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ')
  .trim();

// Discogs disambiguates duplicate artist names with a numeric suffix, e.g. "John Smith (3)",
// and marks name variations in search titles with "*".
const cleanDiscogsName = (name) => String(name || '').replace(/\*+$/, '').replace(/\s+\(\d+\)$/, '').trim();

const parseDurationMs = (value) => {
  const parts = String(value || '').trim().split(':').map(part => Number.parseInt(part, 10));
  if (parts.length < 2 || parts.some(part => !Number.isFinite(part))) return null;
  return parts.reduce((total, part) => total * 60 + part, 0) * 1000;
};

const bigrams = (value) => {
  const text = normalizeText(value).replace(/\s+/g, '');
  const grams = new Map();
  for (let i = 0; i < text.length - 1; i++) {
    const gram = text.slice(i, i + 2);
    grams.set(gram, (grams.get(gram) || 0) + 1);
  }
  return grams;
};

const titleSimilarity = (left, right) => {
  const a = bigrams(left);
  const b = bigrams(right);
  const sizeA = [...a.values()].reduce((sum, n) => sum + n, 0);
  const sizeB = [...b.values()].reduce((sum, n) => sum + n, 0);
  if (sizeA === 0 || sizeB === 0) return normalizeText(left) === normalizeText(right) ? 1 : 0;
  let overlap = 0;
  for (const [gram, count] of a) {
    overlap += Math.min(count, b.get(gram) || 0);
  }
  return (2 * overlap) / (sizeA + sizeB);
};

const inferLocalDiscNumber = (track) => {
  if (Number.isInteger(track?.discNumber) && track.discNumber > 0) return track.discNumber;

  const filePath = String(track?.file || '').trim();
  if (!filePath) return null;

  const folderMatch = filePath.match(/[\\/](?:disc|cd)\s*(\d{1,2})[\\/]/i);
  if (folderMatch) return Number.parseInt(folderMatch[1], 10);

  const filename = filePath.split(/[\\/]/).pop() || '';
  const filenameMatch = filename.match(/^(\d{1,2})\s*[-._]\s*\d{1,3}\b/);
  return filenameMatch ? Number.parseInt(filenameMatch[1], 10) : null;
};

// Titles like "Disc 2 - (02) ..." are more trustworthy than a default discNumber of 1.
const inferLocalPosition = (track) => {
  const titleMatch = String(track?.title || '').match(/\bdis[ck]\s*(\d{1,2})\b[^0-9]{0,6}(\d{1,3})\b/i);
  return {
    discNumber: titleMatch ? Number(titleMatch[1]) : inferLocalDiscNumber(track),
    index: Number.isInteger(track?.index) ? track.index : (titleMatch ? Number(titleMatch[2]) : null)
  };
};

const parsePosition = (position) => {
  const value = String(position || '').trim();
  let match = value.match(/^(?:cd|disc)?\s*(\d+)\s*[-.]\s*(\d+)$/i);
  if (match) return { discNumber: Number(match[1]), trackNumber: Number(match[2]) };
  match = value.match(/^(\d+)$/);
  if (match) return { discNumber: null, trackNumber: Number(match[1]) };
  return { discNumber: null, trackNumber: null };
};

/**
 * Default release source. Other sources (e.g. publisher catalogues) implement the same shape:
 * { key, label, userAgent, getRelease(id), buildSearches(ctx), search(params) -> normalized results }
 * where getRelease returns a Discogs-shaped release (tracklist, artists, extraartists, images, ...).
 */
const createDiscogsSource = (discogs) => ({
  key: 'discogs',
  label: 'Discogs',
  userAgent: discogs.userAgent,
  getRelease: (releaseId) => discogs.getRelease(releaseId),
  buildSearches: ({ query, albumTitle, artistNames, titleSegments, primarySurname, secondarySurname, keyWords }) => (query
    ? [{ q: query }]
    : [
        ...(artistNames[0] ? [{ release_title: albumTitle, artist: artistNames[0] }] : [{ release_title: albumTitle }]),
        ...titleSegments.map(segment => ({ q: [primarySurname, keyWords(segment)].filter(Boolean).join(' ') })),
        ...(secondarySurname ? [{ q: [primarySurname, secondarySurname, keyWords(titleSegments[titleSegments.length - 1] || albumTitle)].join(' ') }] : [])
      ]),
  search: async (params) => {
    const results = await discogs.searchReleases({ ...params, per_page: 15 });
    return results.map((result) => {
      // Discogs titles are "Artist(s) - Title", and the artist part may itself contain " - ".
      const parts = String(result.title || '').split(' - ');
      const releaseTitle = parts.length > 1 ? parts[parts.length - 1] : parts[0];
      const releaseArtist = parts.length > 1 ? parts.slice(0, -1).join(' - ') : '';
      return {
        id: result.id,
        releaseTitles: [releaseTitle],
        releaseArtist: releaseArtist || null,
        releaseArtistNames: releaseArtist.split(/\s*(?:,|&| - |\/)\s*/).map(cleanDiscogsName).filter(Boolean),
        year: Number.parseInt(result.year, 10) || null,
        country: result.country || null,
        label: Array.isArray(result.label) ? result.label[0] : (result.label || null),
        catno: result.catno || null,
        format: Array.isArray(result.format) ? result.format.join(', ') : null,
        formatQuantity: Number.parseInt(result.format_quantity, 10) || null,
        thumb: result.cover_image || result.thumb || null,
        url: result.uri ? `https://www.discogs.com${result.uri}` : `https://www.discogs.com/release/${result.id}`
      };
    });
  }
});

class DiscogsImportService {
  constructor({ source = null } = {}) {
    this.discogs = new DiscogsService();
    this.source = source || createDiscogsSource(this.discogs);
    this.identification = new IdentificationService();
    this.identification.prisma = prisma;
  }

  static extractReleaseId(url) {
    const match = String(url || '').trim().match(/discogs\.com\/(?:[a-z]{2}\/)?release\/(\d+)/i);
    return match ? match[1] : null;
  }

  mapRoleToTypeNames(role) {
    if (!role) return [];

    return String(role)
      // Bracketed qualifiers are character names or instrument variants, e.g. "Soprano Vocals [Aminta]".
      .replace(/\[[^\]]*\]/g, '')
      .split(',')
      .map(part => part.trim())
      .filter(Boolean)
      .filter(part => !EXCLUDED_ROLE_PATTERNS.some(pattern => pattern.test(part)))
      .map((part) => {
        const mapped = ROLE_TYPE_MAP.find(([pattern]) => pattern.test(part));
        if (mapped) return mapped[1];

        const voiceMatch = part.match(/^(.+?)\s+vocals$/i);
        if (voiceMatch) return this.identification.formatArtistTypeName(voiceMatch[1]);

        return this.identification.formatArtistTypeName(part);
      })
      .filter(typeName => typeName && !this.identification.shouldExcludeArtistTypeName(typeName));
  }

  flattenTracklist(release) {
    const items = [];
    let currentHeading = null;

    const pushTrack = (track, extra = {}) => {
      const { discNumber, trackNumber } = parsePosition(track.position);
      items.push({
        discogsOrdinal: items.length + 1,
        position: String(track.position || '').trim(),
        discNumber,
        trackNumber,
        title: String(track.title || '').trim(),
        durationMs: parseDurationMs(track.duration),
        artists: track.artists || [],
        extraartists: track.extraartists || [],
        heading: currentHeading,
        workTitle: null,
        partTitle: String(track.title || '').trim(),
        partOrder: null,
        ...extra
      });
    };

    for (const entry of release.tracklist || []) {
      const type = entry.type_ || 'track';
      if (type === 'heading') {
        currentHeading = String(entry.title || '').trim() || null;
      } else if (type === 'index') {
        const workTitle = String(entry.title || '').trim();
        (entry.sub_tracks || [])
          .filter(sub => (sub.type_ || 'track') === 'track')
          .forEach((sub, idx) => {
            const partTitle = String(sub.title || '').trim();
            pushTrack(sub, {
              title: workTitle && partTitle ? `${workTitle}: ${partTitle}` : (partTitle || workTitle),
              artists: [...(entry.artists || []), ...(sub.artists || [])],
              extraartists: [...(entry.extraartists || []), ...(sub.extraartists || [])],
              workArtists: entry.artists || [],
              workExtraartists: entry.extraartists || [],
              workTitle: workTitle || null,
              partTitle: partTitle || workTitle,
              partOrder: idx + 1
            });
          });
      } else if (type === 'track') {
        pushTrack(entry);
      }
    }

    // Vinyl-style positions (A1, B2) carry no numbers, so fall back to running order.
    if (items.every(item => item.trackNumber === null)) {
      items.forEach((item) => { item.trackNumber = item.discogsOrdinal; });
    }

    // On releases that list works as index headers, a standalone "Work - Movement" track is
    // usually a single-movement work (e.g. "Fanfare For The Common Man - Molto Deliberato").
    const hasIndexWorks = items.some(item => item.workTitle);
    if (hasIndexWorks) {
      for (const item of items) {
        if (item.workTitle) continue;
        const [workPart, ...rest] = item.title.split(' - ');
        if (rest.length > 0 && workPart.trim()) {
          item.inferredWorkTitle = workPart.trim();
          item.inferredPartTitle = rest.join(' - ').trim();
        }
      }
    }

    return items;
  }

  /**
   * Groups indexed and inferred works, plus standalone Discogs tracks.
   */
  buildWorkGroups(items) {
    const groups = new Map();

    for (const item of items) {
      const standalone = !item.workTitle && !item.inferredWorkTitle && this.source.key === 'discogs';
      const title = item.workTitle || item.inferredWorkTitle || (standalone ? item.title : null);
      if (!title) continue;

      const key = standalone ? `track:${item.discogsOrdinal}` : `work:${normalizeText(title)}`;
      if (!groups.has(key)) {
        groups.set(key, { key, title, inferred: !item.workTitle, standalone, items: [] });
      }
      groups.get(key).items.push(item);
    }

    for (const group of groups.values()) {
      group.items.forEach((item, index) => {
        item.workGroupKey = group.key;
        item.workPartTitle = item.workTitle ? item.partTitle : (item.inferredPartTitle || item.title);
        item.workPartOrder = item.workTitle && Number.isInteger(item.partOrder) ? item.partOrder : index + 1;
      });
    }

    return [...groups.values()];
  }

  /**
   * Composer choices for a work: the release's composers on the group's tracks first, then the
   * release's album-level composers, then composers already credited on the local album.
   * Option keys are "credit:<creditKey>" or "artist:<ratingKey>".
   */
  buildComposerOptions(credits, localAlbumComposers = [], groupItems = null) {
    const options = [];
    const seenArtistKeys = new Set();
    const seenNames = new Set();
    const add = (option) => {
      const nameKey = normalizeText(option.name);
      if ((option.existingArtistKey && seenArtistKeys.has(option.existingArtistKey)) || seenNames.has(nameKey)) return;
      if (option.existingArtistKey) seenArtistKeys.add(option.existingArtistKey);
      seenNames.add(nameKey);
      options.push(option);
    };
    const fromCredit = (credit) => add({
      key: `credit:${credit.creditKey}`,
      name: credit.artistName,
      existingArtistKey: credit.matchedArtist?.ratingKey || null,
      source: 'release'
    });

    const ordinals = groupItems ? new Set(groupItems.map(item => item.discogsOrdinal)) : null;
    credits
      .filter(credit => credit.artistTypeName === 'Composer' && credit.source === 'track' && (!ordinals || ordinals.has(credit.discogsOrdinal)))
      .forEach(fromCredit);
    credits
      .filter(credit => credit.artistTypeName === 'Composer' && credit.source === 'album')
      .forEach(fromCredit);
    localAlbumComposers.forEach(composer => add({
      key: `artist:${composer.ratingKey}`,
      name: composer.name,
      existingArtistKey: composer.ratingKey,
      source: 'album'
    }));

    return options;
  }

  /**
   * Finds existing works that match each work group and picks a default action.
   */
  async matchWorkGroups(workGroups, credits, localAlbumComposers = []) {
    if (workGroups.length === 0) return [];

    const works = await prisma.work.findMany({
      select: {
        id: true,
        title: true,
        userTitle: true,
        composerKey: true,
        composer: { select: { title: true, userTitle: true } },
        _count: { select: { parts: true } }
      }
    });

    const scoreTitle = (left, right) => {
      const a = normalizeText(left);
      const b = normalizeText(right);
      if (!a || !b) return 0;
      if (a === b) return 1;
      // "Appalachian Spring" vs "Appalachian Spring, suite"
      const containment = (a.includes(b) || b.includes(a)) ? 0.9 : 0;
      return Math.max(containment, titleSimilarity(left, right));
    };

    return workGroups.map((group) => {
      const composerOptions = this.buildComposerOptions(credits, localAlbumComposers, group.items);
      const defaultComposer = composerOptions[0] || null;
      const composerKey = defaultComposer?.existingArtistKey || null;
      const composerName = defaultComposer?.name || null;

      const candidates = works
        .map((work) => {
          const titleScore = Math.max(scoreTitle(group.title, work.title), scoreTitle(group.title, work.userTitle));
          const workComposerName = work.composer?.userTitle || work.composer?.title || null;
          let composerScore = 0.5;
          if (composerKey && work.composerKey === composerKey) {
            composerScore = 1;
          } else if (composerName && workComposerName) {
            composerScore = scoreArtistNameMatch(composerName, workComposerName) >= 0.85 ? 1 : 0;
          }
          return {
            id: work.id,
            title: work.userTitle || work.title,
            composerKey: work.composerKey,
            composerName: workComposerName,
            partCount: work._count.parts,
            score: Math.round(((titleScore * 0.75) + (composerScore * 0.25)) * 1000) / 1000,
            titleScore,
            exactTitleMatch: [work.title, work.userTitle].some(title => normalizeText(title) === normalizeText(group.title)),
            composerMatches: composerScore === 1
          };
        })
        .filter(candidate => candidate.titleScore >= 0.6)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map(({ titleScore, ...candidate }) => candidate);

      const best = candidates[0];
      let defaultChoice = { mode: group.inferred && this.source.key !== 'discogs' ? 'none' : 'create' };
      if (best && best.score >= 0.85 && best.composerMatches && (!group.standalone || best.exactTitleMatch)) {
        defaultChoice = { mode: 'existing', workId: best.id };
      }

      return {
        key: group.key,
        title: group.title,
        inferred: group.inferred,
        standalone: group.standalone,
        trackOrdinals: group.items.map(item => item.discogsOrdinal),
        trackCount: group.items.length,
        composerName,
        composerOptions,
        defaultComposerKey: defaultComposer?.key || null,
        candidates: candidates.map(({ exactTitleMatch, ...candidate }) => candidate),
        defaultChoice
      };
    });
  }

  resolveTrackRange(rangeText, items) {
    const ordinals = new Set();
    const byPosition = new Map(items.map(item => [item.position.toLowerCase(), item.discogsOrdinal]));

    for (const segment of String(rangeText || '').split(',').map(s => s.trim()).filter(Boolean)) {
      const rangeMatch = segment.match(/^(.+?)\s+to\s+(.+)$/i);
      if (rangeMatch) {
        const start = byPosition.get(rangeMatch[1].trim().toLowerCase());
        const end = byPosition.get(rangeMatch[2].trim().toLowerCase());
        if (start && end) {
          for (let ordinal = Math.min(start, end); ordinal <= Math.max(start, end); ordinal++) {
            ordinals.add(ordinal);
          }
        }
      } else {
        const ordinal = byPosition.get(segment.toLowerCase());
        if (ordinal) ordinals.add(ordinal);
      }
    }

    return ordinals;
  }

  async loadArtistIndex() {
    const artists = await prisma.plexArtist.findMany({
      where: { removed: false },
      select: {
        ratingKey: true,
        title: true,
        titleSort: true,
        userTitle: true,
        musicBrainzAliases: true,
        artistTypes: { select: { artistType: { select: { name: true } } } }
      }
    });

    const exact = new Map();
    const normalized = new Map();
    const scorable = [];
    const add = (map, key, artist) => {
      if (key && !map.has(key)) map.set(key, artist);
    };

    for (const artist of artists) {
      add(exact, artist.title, artist);
      add(exact, artist.userTitle, artist);

      const names = [artist.title, artist.userTitle, artist.titleSort];
      // Sort names are "Last, First"; index the natural order too.
      if (artist.titleSort && artist.titleSort.includes(',')) {
        const [last, ...rest] = artist.titleSort.split(',');
        names.push(`${rest.join(',').trim()} ${last.trim()}`);
      }
      try {
        for (const alias of JSON.parse(artist.musicBrainzAliases || '[]')) {
          names.push(alias?.name);
        }
      } catch (_error) {
        // ignore malformed alias JSON
      }

      names.filter(Boolean).forEach(name => add(normalized, normalizeText(name), artist));
      scorable.push({
        artist,
        names: [...new Set(names.filter(Boolean))],
        typeNames: new Set((artist.artistTypes || []).map(entry => entry.artistType?.name?.toLowerCase()).filter(Boolean))
      });
    }

    return { exact, normalized, scorable };
  }

  matchArtist(index, discogsArtist, typeName = null) {
    const candidates = [cleanDiscogsName(discogsArtist.name), cleanDiscogsName(discogsArtist.anv)].filter(Boolean);

    for (const name of candidates) {
      const hit = index.exact.get(name);
      if (hit) return { artist: hit, matchKind: 'exact' };
    }
    for (const name of candidates) {
      const hit = index.normalized.get(normalizeText(name));
      if (hit) return { artist: hit, matchKind: 'fuzzy' };
    }

    // Names often differ slightly between sources, e.g. a middle name or initials.
    const wantedType = typeName ? typeName.toLowerCase() : null;
    let best = null;
    for (const entry of index.scorable || []) {
      let score = 0;
      for (const candidate of candidates) {
        for (const name of entry.names) {
          score = Math.max(score, scoreArtistNameMatch(candidate, name));
        }
      }
      if (wantedType && entry.typeNames.has(wantedType)) score += 0.05;
      if (score >= 0.85 && (!best || score > best.score)) best = { artist: entry.artist, score };
    }

    return best ? { artist: best.artist, matchKind: 'fuzzy' } : null;
  }

  /**
   * Builds credit options: release-level credits (source "album") and per-track credits.
   */
  buildCredits(release, items, artistIndex) {
    const credits = new Map();

    const addCredit = (discogsArtist, typeName, source, item = null, workScoped = false) => {
      const artistName = cleanDiscogsName(discogsArtist?.name);
      if (!artistName || /^various$/i.test(artistName)) return;

      const artistRef = discogsArtist.id || normalizeText(artistName);
      const creditKey = source === 'album'
        ? `album:${artistRef}:${typeName}`
        : `track:${item.discogsOrdinal}:${artistRef}:${typeName}`;
      if (credits.has(creditKey)) {
        if (workScoped) credits.get(creditKey).workScoped = true;
        return;
      }

      const match = this.matchArtist(artistIndex, discogsArtist, typeName);
      credits.set(creditKey, {
        creditKey,
        artistName,
        artistTypeName: typeName,
        source,
        workScoped,
        discogsArtistId: discogsArtist.id || null,
        discogsOrdinal: item ? item.discogsOrdinal : null,
        discogsTrackTitle: item ? item.title : null,
        matchedExisting: Boolean(match),
        willCreateArtist: !match,
        matchedArtist: match ? { ratingKey: match.artist.ratingKey, title: match.artist.title } : null,
        matchKind: match ? match.matchKind : null
      });
    };

    const releaseRoleArtistRefs = new Set();
    for (const credit of release.extraartists || []) {
      const typeNames = this.mapRoleToTypeNames(credit.role);
      if (typeNames.length === 0) continue;

      if (!String(credit.tracks || '').trim()) {
        releaseRoleArtistRefs.add(credit.id || normalizeText(cleanDiscogsName(credit.name)));
        typeNames.forEach(typeName => addCredit(credit, typeName, 'album'));
      } else {
        const ordinals = this.resolveTrackRange(credit.tracks, items);
        for (const ordinal of ordinals) {
          const item = items[ordinal - 1];
          const workItems = item.workGroupKey && (item.workTitle || item.inferredWorkTitle)
            ? items.filter(other => other.workGroupKey === item.workGroupKey)
            : [];
          const workScoped = workItems.length > 0 && workItems.every(other => ordinals.has(other.discogsOrdinal));
          typeNames.forEach(typeName => addCredit(credit, typeName, 'track', item, workScoped));
        }
      }
    }

    // Main release artists without an explicit role elsewhere are performers.
    for (const artist of release.artists || []) {
      const ref = artist.id || normalizeText(cleanDiscogsName(artist.name));
      const typeNames = this.mapRoleToTypeNames(artist.role);
      if (typeNames.length > 0) {
        typeNames.forEach(typeName => addCredit(artist, typeName, 'album'));
      } else if (!releaseRoleArtistRefs.has(ref)) {
        addCredit(artist, 'Performer', 'album');
      }
    }

    for (const item of items) {
      for (const artist of item.workArtists || []) {
        const typeNames = this.mapRoleToTypeNames(artist.role);
        (typeNames.length > 0 ? typeNames : ['Performer']).forEach(typeName => addCredit(artist, typeName, 'track', item, true));
      }
      for (const credit of item.workExtraartists || []) {
        this.mapRoleToTypeNames(credit.role).forEach(typeName => addCredit(credit, typeName, 'track', item, true));
      }
      for (const artist of item.artists) {
        const typeNames = this.mapRoleToTypeNames(artist.role);
        (typeNames.length > 0 ? typeNames : ['Performer']).forEach(typeName => addCredit(artist, typeName, 'track', item));
      }
      for (const credit of item.extraartists) {
        this.mapRoleToTypeNames(credit.role).forEach(typeName => addCredit(credit, typeName, 'track', item));
      }
    }

    return [...credits.values()];
  }

  /**
   * Default local<->Discogs pairing: disc/track position, then title similarity, then running order.
   */
  matchTracks(items, localTracks) {
    const locals = localTracks.map(track => ({ track, ...inferLocalPosition(track) }));
    const used = new Set();
    const assignments = new Map();

    const discogsDiscs = new Set(items.map(item => item.discNumber).filter(Boolean));
    const localHasDiscs = locals.some(local => local.discNumber);
    const localIndexes = locals.map(local => local.index).filter(index => index !== null);
    const localIndexesUnique = new Set(localIndexes).size === localIndexes.length;
    // Multi-disc release but local tracks are numbered straight through: compare on running order.
    const useOrdinalNumbers = discogsDiscs.size > 1 && !localHasDiscs && localIndexesUnique;

    const assign = (item, local) => {
      assignments.set(item.discogsOrdinal, local.track.ratingKey);
      used.add(local.track.ratingKey);
    };

    for (const item of items) {
      const wantedNumber = useOrdinalNumbers ? item.discogsOrdinal : item.trackNumber;
      if (wantedNumber === null) continue;

      const candidates = locals.filter(local => !used.has(local.track.ratingKey)
        && local.index === wantedNumber
        && (useOrdinalNumbers || !item.discNumber || !local.discNumber || item.discNumber === local.discNumber));

      if (candidates.length === 1) {
        assign(item, candidates[0]);
      } else if (candidates.length > 1) {
        const best = candidates
          .map(local => ({ local, score: titleSimilarity(item.title, local.track.title) }))
          .sort((a, b) => b.score - a.score)[0];
        assign(item, best.local);
      }
    }

    for (const item of items) {
      if (assignments.has(item.discogsOrdinal)) continue;

      const best = locals
        .filter(local => !used.has(local.track.ratingKey))
        .map((local) => {
          const durationDiff = item.durationMs && local.track.duration
            ? Math.abs(item.durationMs - local.track.duration)
            : Number.MAX_SAFE_INTEGER;
          return { local, score: titleSimilarity(item.title, local.track.title), durationDiff };
        })
        .filter(entry => entry.score >= 0.6)
        .sort((a, b) => (b.score - a.score) || (a.durationDiff - b.durationDiff))[0];

      if (best) assign(item, best.local);
    }

    if (items.length === locals.length) {
      const remainingLocals = locals
        .filter(local => !used.has(local.track.ratingKey))
        .sort((a, b) => ((a.discNumber || 0) - (b.discNumber || 0)) || ((a.index || 0) - (b.index || 0)));
      items
        .filter(item => !assignments.has(item.discogsOrdinal))
        .forEach((item, idx) => {
          if (remainingLocals[idx]) assign(item, remainingLocals[idx]);
        });
    }

    return items.map(item => ({
      discogsOrdinal: item.discogsOrdinal,
      localTrackKey: assignments.get(item.discogsOrdinal) || null
    }));
  }

  async loadContext(albumRatingKey, releaseId) {
    const album = await prisma.plexAlbum.findUnique({
      where: { ratingKey: albumRatingKey },
      include: {
        tracks: {
          where: { removed: false },
          orderBy: [{ discNumber: 'asc' }, { index: 'asc' }, { ratingKey: 'asc' }]
        }
      }
    });

    if (!album) {
      const error = new Error('Album not found in local database');
      error.statusCode = 404;
      throw error;
    }

    const release = await this.source.getRelease(releaseId, { album });
    const items = this.flattenTracklist(release);
    const sourceWorkGroups = this.buildWorkGroups(items);
    const artistIndex = await this.loadArtistIndex();
    const credits = this.buildCredits(release, items, artistIndex);
    const localAlbumComposers = (await prisma.albumArtist.findMany({
      where: { albumKey: albumRatingKey, artistType: { name: 'Composer' } },
      include: { artist: { select: { ratingKey: true, title: true, userTitle: true } } }
    })).map(entry => ({ ratingKey: entry.artist.ratingKey, name: entry.artist.userTitle || entry.artist.title }));
    const performers = new Map();
    for (const credit of credits.filter(credit => isPerformanceCredit(credit.artistTypeName))) {
      const identity = credit.discogsArtistId || normalizeText(credit.artistName);
      if (!performers.has(identity)) {
        performers.set(identity, { key: `credit:${credit.creditKey}`, name: credit.artistName });
      }
    }
    const performerComposers = await suggestPerformerComposers(prisma, albumRatingKey, [...performers.values()]);
    if (credits.some(credit => credit.artistTypeName === 'Composer')) performerComposers.defaultKey = null;
    const suggested = performerComposers.options.find(option => option.key === performerComposers.defaultKey);
    if (suggested?.existingArtistKey) {
      localAlbumComposers.unshift({ ratingKey: suggested.existingArtistKey, name: suggested.name });
    }
    const workGroups = await this.matchWorkGroups(sourceWorkGroups, credits, localAlbumComposers);
    if (suggested?.existingArtistKey) {
      for (const group of workGroups) {
        const candidate = group.candidates.find(work => work.id === group.defaultChoice.workId);
        if (group.defaultChoice.mode === 'existing' && candidate?.composerKey !== suggested.existingArtistKey) {
          group.defaultChoice = { mode: 'create' };
        }
      }
    }
    const albumComposerOptions = this.buildComposerOptions(credits, localAlbumComposers);

    return { album, release, items, credits, workGroups, albumComposerOptions, performerComposers };
  }

  buildPreview({ album, release, items, credits, workGroups = [], albumComposerOptions = [], performerComposers = { options: [], defaultKey: null } }, trackMappings) {
    const mapping = {
      performerComposers,
      albumComposerOptions,
      defaultAlbumComposerKey: albumComposerOptions[0]?.key || null,
      defaultTrackMappings: trackMappings,
      mappedTrackCount: trackMappings.filter(entry => entry.localTrackKey).length,
      localTrackCount: album.tracks.length,
      sourceTrackCount: items.length,
      discogsTracks: items.map(item => ({
        discogsOrdinal: item.discogsOrdinal,
        discogsTrackIndex: item.position || item.discogsOrdinal,
        discNumber: item.discNumber,
        trackNumber: item.trackNumber,
        discogsTrackTitle: item.title,
        discogsTrackDurationMs: item.durationMs,
        heading: item.heading,
        workGroupKey: item.workGroupKey || null
      })),
      localTracks: album.tracks.map((track) => {
        const position = inferLocalPosition(track);
        return {
          ratingKey: track.ratingKey,
          title: track.title,
          index: position.index,
          trackNumber: position.index,
          discNumber: position.discNumber,
          duration: track.duration
        };
      }),
      workGroups,
      proposedWorks: workGroups.map(group => ({ title: group.title, trackCount: group.trackCount }))
    };

    const images = (release.images || [])
      .map((image, index) => ({
        index,
        thumb: image.uri150 || image.uri || null,
        full: image.uri || null,
        width: image.width || null,
        height: image.height || null,
        discogsType: image.type || null
      }))
      .filter(image => image.full);
    const primaryImage = images.find(image => image.discogsType === 'primary') || images[0] || null;

    return {
      album: { title: album.title, discogsTitle: release.title },
      source: { key: this.source.key, label: this.source.label },
      discogs: {
        sourceKind: 'release',
        releaseId: release.id,
        releaseUrl: release.uri || null,
        title: release.title,
        year: release.year || null,
        sourceTrackCount: items.length,
        creditOptions: credits,
        images,
        defaultArtwork: { front: primaryImage ? primaryImage.index : null, back: null }
      },
      mapping
    };
  }

  async preview(albumRatingKey, releaseId) {
    const context = await this.loadContext(albumRatingKey, releaseId);
    const trackMappings = this.matchTracks(context.items, context.album.tracks);
    return this.buildPreview(context, trackMappings);
  }

  /**
   * Finds the most likely Discogs releases for a local album, ranked by confidence (0..1).
   * A free-text query replaces the automatic title/artist search but results are still scored.
   */
  async searchForAlbum(albumRatingKey, { query = null, limit = 15 } = {}) {
    const album = await prisma.plexAlbum.findUnique({
      where: { ratingKey: albumRatingKey },
      include: {
        artist: { select: { title: true, userTitle: true } },
        albumArtists: { include: { artist: { select: { title: true, userTitle: true } } } },
        tracks: { where: { removed: false }, select: { discNumber: true, title: true, file: true } }
      }
    });

    if (!album) {
      const error = new Error('Album not found in local database');
      error.statusCode = 404;
      throw error;
    }

    const albumTitle = album.userTitle || album.title || '';
    const artistNames = [...new Set([
      album.albumArtist,
      album.artist?.userTitle || album.artist?.title,
      ...album.albumArtists.map(entry => entry.artist?.userTitle || entry.artist?.title)
    ].map(name => String(name || '').trim()).filter(name => name && !/^various/i.test(name)))];
    const localDiscCount = new Set(album.tracks.map(track => inferLocalPosition(track).discNumber || 1)).size;

    // Long classical titles ("Series, Vol. 6: Concerto no. 1 / Concerto no. 2") rarely match
    // Discogs verbatim; free-text searches on surnames plus each title segment work far better.
    const titleSegments = albumTitle.split(/\s*(?::|\(|\[)\s*/).map(segment => segment.replace(/[)\]]/g, '').trim()).filter(Boolean);
    const titleVariants = [...new Set([albumTitle, ...titleSegments])];
    const surname = (name) => {
      const text = String(name || '').trim();
      return text.includes(',') ? text.split(',')[0].trim() : (text.split(/\s+/).pop() || '');
    };
    const keyWords = (text) => text.split(/\s+/).slice(0, 6).join(' ');
    const primarySurname = surname(artistNames[0]);
    const secondarySurname = surname(artistNames.find(name => surname(name) !== primarySurname));

    const searches = this.source.buildSearches({
      query, albumTitle, artistNames, titleSegments, primarySurname, secondarySurname, keyWords
    });

    const resultsById = new Map();
    const seenSearches = new Set();
    for (const params of searches) {
      const signature = JSON.stringify(params);
      const hasValue = typeof params === 'string' ? params.trim() : Object.values(params).some(value => String(value || '').trim());
      if (seenSearches.has(signature) || !hasValue) continue;
      seenSearches.add(signature);
      const results = await this.source.search(params);
      results.forEach(result => {
        if (result?.id && !resultsById.has(result.id)) resultsById.set(result.id, result);
      });
      if (resultsById.size >= 40) break;
    }

    const candidates = [...resultsById.values()].map((result) => {
      const titleScore = Math.max(0, ...titleVariants.flatMap(variant => (result.releaseTitles || []).map(title => titleSimilarity(variant, title))));
      const releaseArtistNames = result.releaseArtistNames || [];
      const artistScore = artistNames.length === 0 || releaseArtistNames.length === 0
        ? 0.5
        : Math.max(0, ...artistNames.flatMap(local => releaseArtistNames.map(remote => scoreArtistNameMatch(local, remote))));
      const year = result.year;
      const yearScore = !album.year || !year ? 0.5 : (album.year === year ? 1 : (Math.abs(album.year - year) <= 1 ? 0.6 : 0));
      const discCount = result.formatQuantity;
      const discScore = !discCount ? 0.5 : (discCount === localDiscCount ? 1 : 0);

      const confidence = Math.min(1, (titleScore * 0.55) + (artistScore * 0.25) + (yearScore * 0.1) + (discScore * 0.1));

      return {
        id: result.id,
        title: (result.releaseTitles || [])[0] || '',
        artist: result.releaseArtist || null,
        year: year || null,
        country: result.country || null,
        label: result.label || null,
        catno: result.catno || null,
        format: result.format || null,
        formatQuantity: discCount || null,
        thumb: result.thumb || null,
        url: result.url || null,
        confidence: Math.round(confidence * 1000) / 1000
      };
    });

    return {
      source: { key: this.source.key, label: this.source.label },
      query: query || searches.map(params => (typeof params === 'string' ? params : Object.values(params).join(' '))).find(Boolean) || albumTitle,
      local: { title: albumTitle, artists: artistNames, year: album.year || null, discCount: localDiscCount, trackCount: album.tracks.length },
      candidates: candidates.sort((a, b) => b.confidence - a.confidence).slice(0, limit)
    };
  }

  async resolveArtist(credit) {
    if (credit.overrideRatingKey) {
      const chosen = await prisma.plexArtist.findUnique({ where: { ratingKey: credit.overrideRatingKey } });
      if (chosen) return chosen.ratingKey;
    }

    if (credit.matchedArtist?.ratingKey && !credit.forceCreate) {
      return credit.matchedArtist.ratingKey;
    }

    const ratingKey = credit.discogsArtistId && !credit.forceCreate
      ? `discogs-artist:${credit.discogsArtistId}`
      : `discogs-artist:${normalizeText(credit.artistName).replace(/\s+/g, '-')}`;

    const existing = await prisma.plexArtist.findUnique({ where: { ratingKey } });
    if (existing) return existing.ratingKey;

    const created = await prisma.plexArtist.create({
      data: {
        ratingKey,
        key: `/library/metadata/${ratingKey}`,
        title: credit.artistName,
        titleSort: credit.artistName,
        identificationStatus: 'identified',
        identificationConfidence: 0.8,
        lastIdentificationAttempt: new Date()
      }
    });
    return created.ratingKey;
  }

  /**
   * selection: { mode: 'existing', workId } | { mode: 'create', title?, composerKey? } | { mode: 'none' };
   * falls back to the group's default when not provided. composerKey is one of the group's composerOptions.
   */
  async resolveWorkSelection(group, selection, fallbackComposerKey, resolveComposer, preferredComposer = null) {
    let choice = selection && typeof selection === 'object' ? selection : group.defaultChoice;

    if (choice?.mode === 'existing') {
      const workId = Number.parseInt(choice.workId, 10);
      const existing = Number.isInteger(workId) ? await prisma.work.findUnique({ where: { id: workId } }) : null;
      if (existing) {
        const autoSelected = !choice.manual && group.defaultChoice?.mode === 'existing'
          && Number(group.defaultChoice.workId) === workId;
        if (!preferredComposer || !autoSelected || existing.composerKey === preferredComposer.ratingKey) {
          return existing;
        }
        choice = { ...choice, mode: 'create' };
      }
    }

    if (choice?.mode === 'create' || choice?.mode === 'existing') {
      const title = String(choice.title || '').trim() || group.title;
      const allowedKeys = new Set((group.composerOptions || []).map(option => option.key));
      const requestedKey = allowedKeys.has(choice.composerKey) ? choice.composerKey : group.defaultComposerKey;
      const chosenComposer = !choice.composerKey && preferredComposer
        ? preferredComposer
        : (requestedKey ? await resolveComposer(requestedKey) : null);
      const effectiveComposerKey = chosenComposer?.ratingKey
        || fallbackComposerKey
        || await this.identification.ensureFallbackComposerArtistKey();
      return await this.ensureWork(title, effectiveComposerKey);
    }

    return null;
  }

  async resolveComposerOption(optionKey, credits, artistKeyByCredit) {
    const key = String(optionKey || '');
    if (key.startsWith('artist:')) {
      const artist = await prisma.plexArtist.findUnique({
        where: { ratingKey: key.slice('artist:'.length) },
        select: { ratingKey: true, title: true, userTitle: true }
      });
      return artist ? { ratingKey: artist.ratingKey, name: artist.userTitle || artist.title } : null;
    }

    if (key.startsWith('credit:')) {
      const creditKey = key.slice('credit:'.length);
      const credit = credits.find(entry => entry.creditKey === creditKey);
      if (!credit) return null;
      if (!artistKeyByCredit.has(creditKey)) {
        artistKeyByCredit.set(creditKey, await this.resolveArtist(credit));
      }
      return { ratingKey: artistKeyByCredit.get(creditKey), name: credit.artistName };
    }

    return null;
  }

  // Existing works often name parts differently ("I. Very slowly" vs "Very Slowly"), so match fuzzily.
  async findOrCreateWorkPart(workId, title, order, usedPartIds = new Set()) {
    const work = await prisma.work.findUnique({ where: { id: workId }, select: { title: true, userTitle: true } });
    const workTitles = [work?.title, work?.userTitle].filter(Boolean).map(normalizeText);
    // Existing parts are often "Work: IV. Movement" while Discogs lists just "Movement".
    const corePartTitle = (value) => {
      let text = normalizeText(value);
      for (const workTitle of workTitles) {
        if (text.startsWith(`${workTitle} `)) text = text.slice(workTitle.length).trim();
      }
      return text.replace(/^(?:[ivxlc]+|\d+)\s+/, '').trim();
    };
    const scorePart = (partTitle) => {
      if (normalizeText(title) && normalizeText(title) === normalizeText(partTitle)) return 1;
      const a = corePartTitle(title);
      const b = corePartTitle(partTitle);
      if (!a || !b) return 0;
      if (a === b) return 1;
      const containment = (a.includes(b) || b.includes(a)) && Math.min(a.length, b.length) >= 4 ? 0.85 : 0;
      return Math.max(containment, titleSimilarity(a, b));
    };

    const parts = await prisma.workPart.findMany({ where: { workId }, orderBy: { order: 'asc' } });
    const best = parts
      .filter(part => !usedPartIds.has(part.id))
      .map(part => ({ part, score: scorePart(part.title) }))
      .sort((a, b) => b.score - a.score)[0];

    if (best && best.score >= 0.6) {
      usedPartIds.add(best.part.id);
      return best.part;
    }

    const created = await prisma.workPart.create({
      data: {
        workId,
        title,
        order: Number.isInteger(order) && !parts.some(part => part.order === order)
          ? order
          : (parts.length > 0 ? Math.max(...parts.map(part => part.order)) + 1 : 1)
      }
    });
    usedPartIds.add(created.id);
    return created;
  }

  async ensureWork(title, composerKey) {
    const existing = await prisma.work.findFirst({ where: { title, composerKey } });
    if (existing) return existing;

    return await prisma.work.create({
      data: {
        title,
        composerKey,
        identificationStatus: 'identified',
        identificationConfidence: 0.8
      }
    });
  }

  /**
   * Overrides map creditKey -> { ratingKey } to use an existing artist, or { createName } to create one.
   * createName may be "Name — Type", which also overrides the credit's artist type.
   */
  applyArtistOverrides(credits, artistOverrides) {
    const overrides = artistOverrides && typeof artistOverrides === 'object' ? artistOverrides : {};

    return credits.map((credit) => {
      const override = overrides[credit.creditKey];
      if (!override || typeof override !== 'object') return credit;

      const ratingKey = String(override.ratingKey || '').trim() || null;
      const { name, typeName } = splitArtistNameAndType(override.createName || override.typeName || '');
      const overrideType = String(override.typeName || typeName || '').trim();

      return {
        ...credit,
        artistName: !ratingKey && name ? name : credit.artistName,
        artistTypeName: overrideType || credit.artistTypeName,
        overrideRatingKey: ratingKey,
        forceCreate: !ratingKey && Boolean(override.createName)
      };
    });
  }

  /**
   * artwork: { front: imageIndex|null, back: imageIndex|null } — indexes into release.images,
   * so only images belonging to the Discogs release can be downloaded.
   */
  async saveArtwork(albumRatingKey, release, artwork) {
    const AlbumArtworkService = require('./albumArtworkService');
    const artworkService = new AlbumArtworkService();
    const images = release.images || [];
    const saved = [];
    const errors = [];

    for (const type of AlbumArtworkService.ARTWORK_TYPES) {
      const index = Number.parseInt(artwork?.[type], 10);
      const image = Number.isInteger(index) ? images[index] : null;
      if (!image?.uri) continue;

      try {
        await artworkService.saveFromUrl(albumRatingKey, type, image.uri, {
          source: this.source.key,
          width: image.width || null,
          height: image.height || null,
          headers: { 'User-Agent': this.source.userAgent }
        });
        saved.push(type);
      } catch (error) {
        console.error(`Failed to save Discogs ${type} artwork for album ${albumRatingKey}:`, error.message);
        errors.push({ type, error: error.message });
      }
    }

    return { saved, errors };
  }

  async apply(albumRatingKey, releaseId, { trackMappings = [], excludedCreditKeys = [], artistOverrides = {}, artwork = null, workSelections = null, albumWorkComposerKey = null, performerComposerKey = undefined } = {}) {
    const context = await this.loadContext(albumRatingKey, releaseId);
    const { album, release, items } = context;
    const excluded = new Set(excludedCreditKeys.map(key => String(key || '').trim()));
    const credits = this.applyArtistOverrides(
      context.credits.filter(credit => !excluded.has(credit.creditKey)),
      artistOverrides
    );
    const selectedComposerKey = performerComposerKey === undefined
      ? context.performerComposers.defaultKey : performerComposerKey;
    const selectedComposerOption = selectedComposerKey
      ? context.performerComposers.options.find(option => option.key === selectedComposerKey)
      : null;
    if (selectedComposerKey && !selectedComposerOption) {
      const error = new Error('Invalid performer composer selection');
      error.statusCode = 400;
      throw error;
    }

    const localKeys = new Set(album.tracks.map(track => track.ratingKey));
    const itemsByOrdinal = new Map(items.map(item => [item.discogsOrdinal, item]));
    const usedLocalKeys = new Set();
    const mappings = [];
    for (const entry of Array.isArray(trackMappings) ? trackMappings : []) {
      const item = itemsByOrdinal.get(Number.parseInt(entry?.discogsOrdinal, 10));
      const localKey = entry?.localTrackKey ? String(entry.localTrackKey) : null;
      if (!item || !localKey || !localKeys.has(localKey) || usedLocalKeys.has(localKey)) continue;
      usedLocalKeys.add(localKey);
      const workTitleHint = String(entry?.workTitleHint || '').trim() || null;
      mappings.push({ item, localKey, workTitleHint });
    }

    const artistKeyByCredit = new Map();
    for (const credit of credits) {
      const isAlbumCredit = credit.source === 'album';
      const isMappedTrackCredit = mappings.some(mapping => mapping.item.discogsOrdinal === credit.discogsOrdinal);
      if (isAlbumCredit || isMappedTrackCredit) {
        artistKeyByCredit.set(credit.creditKey, await this.resolveArtist(credit));
      }
    }
    let performerComposer = null;
    if (selectedComposerOption) {
      const creditKey = selectedComposerOption.key.slice('credit:'.length);
      const selectedCredit = this.applyArtistOverrides(context.credits, artistOverrides).find(credit => credit.creditKey === creditKey);
      const ratingKey = selectedCredit.overrideRatingKey || selectedCredit.forceCreate
        ? await this.resolveArtist(selectedCredit)
        : (selectedComposerOption.existingArtistKey || await this.resolveArtist(selectedCredit));
      artistKeyByCredit.set(creditKey, ratingKey);
      performerComposer = { ratingKey, name: selectedCredit.artistName };
      await this.identification.ensureAlbumArtistAssignment(albumRatingKey, ratingKey, 'Composer');
    }

    const albumCredits = credits.filter(credit => credit.source === 'album');
    const albumUpdate = {
      title: release.title,
      titleSort: release.title,
      identificationStatus: 'identified',
      identificationConfidence: 1.0,
      lastIdentificationAttempt: new Date()
    };
    if (release.year) albumUpdate.year = release.year;
    if (release.released) albumUpdate.musicBrainzReleaseDate = String(release.released);
    if (release.country) albumUpdate.musicBrainzCountry = release.country;
    if (release.labels?.[0]?.name) albumUpdate.musicBrainzLabel = cleanDiscogsName(release.labels[0].name);
    const barcode = (release.identifiers || []).find(identifier => /barcode/i.test(identifier?.type || ''))?.value;
    if (barcode) albumUpdate.musicBrainzBarcode = String(barcode).replace(/\s+/g, '');

    const primaryArtist = (release.artists || [])[0];
    if (primaryArtist?.name && !/^various$/i.test(cleanDiscogsName(primaryArtist.name))) {
      albumUpdate.albumArtist = cleanDiscogsName(primaryArtist.name);
      const primaryCredit = albumCredits.find(credit => credit.discogsArtistId === primaryArtist.id
        && (credit.overrideRatingKey || (credit.matchedExisting && !credit.forceCreate)));
      if (primaryCredit) albumUpdate.parentRatingKey = artistKeyByCredit.get(primaryCredit.creditKey);
    }

    await prisma.plexAlbum.update({ where: { ratingKey: albumRatingKey }, data: albumUpdate });

    for (const credit of albumCredits) {
      await this.identification.ensureAlbumArtistAssignment(albumRatingKey, artistKeyByCredit.get(credit.creditKey), credit.artistTypeName);
    }

    const discTotal = Math.max(
      Number.parseInt(release.format_quantity, 10) || 0,
      ...items.map(item => item.discNumber || 0)
    ) || null;

    let linkedWorkTrackCount = 0;
    const groupsByKey = new Map((context.workGroups || []).map(group => [group.key, group]));
    const resolvedWorkByGroup = new Map();
    const usedPartIds = new Set();
    // A work composer may be an excluded credit (still a valid choice), so resolve against all credits.
    const allCredits = this.applyArtistOverrides(context.credits, artistOverrides);
    const resolveComposer = (optionKey) => this.resolveComposerOption(optionKey, allCredits, artistKeyByCredit);
    const artistIdentity = credit => credit.discogsArtistId
      ? `id:${credit.discogsArtistId}` : `name:${normalizeText(credit.artistName)}`;
    const workPerformers = new Map();
    const includedWorkPerformers = new Map();
    if (this.source.key === 'discogs') {
      for (const credit of allCredits) {
        if (credit.source !== 'track' || !credit.workScoped || !isPerformanceCredit(credit.artistTypeName)) continue;
        const groupKey = itemsByOrdinal.get(credit.discogsOrdinal)?.workGroupKey;
        if (!groupKey) continue;
        const identity = artistIdentity(credit);
        if (!workPerformers.has(identity)) workPerformers.set(identity, new Set());
        workPerformers.get(identity).add(groupKey);
      }
      for (const credit of credits) {
        if (credit.source !== 'track' || !credit.workScoped || !isPerformanceCredit(credit.artistTypeName)) continue;
        if (!includedWorkPerformers.has(credit.discogsOrdinal)) includedWorkPerformers.set(credit.discogsOrdinal, new Set());
        includedWorkPerformers.get(credit.discogsOrdinal).add(artistIdentity(credit));
      }
    }
    let albumWorkComposer;

    for (const { item, localKey, workTitleHint } of mappings) {
      const hasTrackPerformers = this.source.key === 'discogs' && allCredits.some(credit =>
        credit.source === 'track' && !credit.workScoped && credit.discogsOrdinal === item.discogsOrdinal &&
        isPerformanceCredit(credit.artistTypeName)
      );
      const trackCredits = credits.filter(credit => {
        if (credit.source === 'track') return credit.discogsOrdinal === item.discogsOrdinal;
        if (!isPerformanceCredit(credit.artistTypeName)) return true;
        if (hasTrackPerformers) return false;
        const identity = artistIdentity(credit);
        const workGroups = workPerformers.get(identity);
        return !workGroups || (workGroups.has(item.workGroupKey) &&
          includedWorkPerformers.get(item.discogsOrdinal)?.has(identity) &&
          credit.artistTypeName !== 'Performer');
      });
      const composerCredits = trackCredits.filter(credit => credit.artistTypeName === 'Composer');
      const composerKey = composerCredits.length > 0 ? artistKeyByCredit.get(composerCredits[0].creditKey) : null;

      let workId = null;
      let workPartId = null;
      let work = null;
      if (workTitleHint) {
        if (albumWorkComposer === undefined) {
          const allowedKeys = new Set((context.albumComposerOptions || []).map(option => option.key));
          const requestedKey = allowedKeys.has(albumWorkComposerKey) ? albumWorkComposerKey : context.albumComposerOptions?.[0]?.key;
          albumWorkComposer = requestedKey ? await resolveComposer(requestedKey) : null;
        }
        const effectiveComposerKey = (performerComposer && !composerKey ? performerComposer.ratingKey : null)
          || albumWorkComposer?.ratingKey || composerKey || await this.identification.ensureFallbackComposerArtistKey();
        work = await this.ensureWork(workTitleHint, effectiveComposerKey);
        workId = work.id;
        const part = await this.identification.ensureWorkPartRecord(work.id, item.title, item.discogsOrdinal);
        workPartId = part?.id || null;
      } else if (item.workGroupKey && groupsByKey.has(item.workGroupKey)) {
        const group = groupsByKey.get(item.workGroupKey);
        if (!resolvedWorkByGroup.has(group.key)) {
          resolvedWorkByGroup.set(group.key, await this.resolveWorkSelection(group, workSelections?.[group.key], composerKey, resolveComposer, composerCredits.length === 0 ? performerComposer : null));
        }
        work = resolvedWorkByGroup.get(group.key);
        if (work) {
          workId = work.id;
          const part = await this.findOrCreateWorkPart(work.id, item.workPartTitle, item.workPartOrder, usedPartIds);
          workPartId = part?.id || null;
        }
      }

      if (work?.composerKey) {
        await this.identification.ensureArtistTypeAssignmentByName(work.composerKey, 'Composer');
      }
      const workComposerName = work?.composerKey && composerCredits.length === 0
        ? (await prisma.plexArtist.findUnique({ where: { ratingKey: work.composerKey }, select: { title: true, userTitle: true } }))
        : null;

      const usePerformerComposer = performerComposer && composerCredits.length === 0
        && (!work?.composerKey || work.composerKey === performerComposer.ratingKey);
      const trackUpdate = {
        title: item.title,
        titleSort: item.title,
        identificationStatus: 'identified',
        identificationConfidence: 1.0,
        lastIdentificationAttempt: new Date(),
        userComposer: composerCredits.length > 0
          ? [...new Set(composerCredits.map(credit => credit.artistName))].join(', ')
          : (workComposerName ? (workComposerName.userTitle || workComposerName.title) : (usePerformerComposer ? performerComposer.name : null))
      };
      if (Number.isInteger(item.trackNumber)) trackUpdate.index = item.trackNumber;
      if (Number.isInteger(item.discNumber)) trackUpdate.discNumber = item.discNumber;
      if (discTotal) trackUpdate.discTotal = discTotal;
      if (workId) trackUpdate.workId = workId;

      await prisma.plexTrack.update({ where: { ratingKey: localKey }, data: trackUpdate });
      if (usePerformerComposer) {
        await this.identification.ensureTrackArtistAssignment(localKey, performerComposer.ratingKey, 'Composer');
      }

      if (workPartId) {
        await prisma.workPartTrack.upsert({
          where: { workPartId_trackKey: { workPartId, trackKey: localKey } },
          update: {},
          create: { workPartId, trackKey: localKey }
        });
        for (const typeName of new Set(trackCredits.map(credit => credit.artistTypeName))) {
          await this.identification.ensureWorkPartArtistTypeAssignmentByName(workPartId, typeName);
        }
        linkedWorkTrackCount++;
      }

      for (const credit of trackCredits) {
        const artistKey = artistKeyByCredit.get(credit.creditKey);
        await this.identification.ensureTrackArtistAssignment(localKey, artistKey, credit.artistTypeName);
        if (credit.source === 'track') {
          await this.identification.ensureAlbumArtistAssignment(albumRatingKey, artistKey, credit.artistTypeName);
        }
      }
    }

    const artworkResult = await this.saveArtwork(albumRatingKey, release, artwork);

    const preview = this.buildPreview(context, mappings.map(({ item, localKey }) => ({
      discogsOrdinal: item.discogsOrdinal,
      localTrackKey: localKey
    })));
    preview.discogs.mappedTrackCount = mappings.length;
    preview.discogs.linkedWorkTrackCount = linkedWorkTrackCount;
    preview.discogs.artworkSaved = artworkResult.saved;
    preview.discogs.artworkErrors = artworkResult.errors;
    return preview;
  }
}

module.exports = DiscogsImportService;
module.exports.helpers = { parsePosition, parseDurationMs, titleSimilarity, cleanDiscogsName, normalizeText };
