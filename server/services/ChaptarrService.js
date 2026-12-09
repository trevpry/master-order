const axios = require('axios');
const { normalizeTitleForExactMatch } = require('../utils/titleMatching');
const { matchesBookSubtitle } = require('../utils/bookTitleMatching');

const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const isbnKey = value => String(value || '').replace(/[^0-9X]/gi, '').toUpperCase();
const failure = (message, statusCode = 502) => Object.assign(new Error(message), { statusCode });
const validId = value => Number.isSafeInteger(value) && value > 0;

function matchingBooks(lookup, book, mediaTypes = ['ebook']) {
  if (!Array.isArray(lookup)) throw failure('Chaptarr returned an invalid book lookup');
  const eligible = lookup.filter(item => mediaTypes.includes(item.mediaType));
  const isbn = isbnKey(book.isbn);
  const isbnMatches = isbn ? eligible.filter(item => item.editions?.some(edition =>
    [edition.isbn13, edition.isbn10, edition.isbn].some(value => isbnKey(value) === isbn))) : [];
  if (isbnMatches.length) return isbnMatches;

  const title = normalizeTitleForExactMatch(book.title);
  const authorsMatch = item => !book.author || normalize(item.author?.authorName) === normalize(book.author);
  const titles = item => [item.title, ...(item.editions || []).map(edition => edition.title)];
  const exact = eligible.filter(item => authorsMatch(item) && title &&
    titles(item).some(value => normalizeTitleForExactMatch(value) === title));
  if (exact.length) return exact;
  return eligible.filter(item => authorsMatch(item) && title && titles(item).some(value =>
    matchesBookSubtitle(value, book.title) ||
    (book.author && normalizeTitleForExactMatch(String(value || '').split(':').pop()) === title)));
}

class ChaptarrService {
  constructor(prisma) {
    this.prisma = prisma;
  }

  async request(config, url, options = {}) {
    try {
      const response = await axios.request({ ...config, ...options, url });
      if (response.status === 202 && response.data?.pendingId !== undefined) {
        throw failure('Chaptarr is still resolving this request. Retry adding the book once it appears in Chaptarr.', 503);
      }
      return response.data;
    } catch (error) {
      if (error.statusCode) throw error;
      const status = error.response?.status;
      if (status) throw failure(`Chaptarr request failed (HTTP ${status})`);
      const code = error.code || error.cause?.code;
      const reasons = {
        ECONNREFUSED: 'connection refused; check the Chaptarr URL and port in Media Settings',
        ENOTFOUND: 'hostname could not be resolved from the server',
        EAI_AGAIN: 'temporary DNS lookup failure',
        ECONNABORTED: `request timed out after ${config.timeout} ms`,
        ETIMEDOUT: `request timed out after ${config.timeout} ms`,
        ECONNRESET: 'connection reset by Chaptarr or a network proxy',
        EPROTO: 'TLS/protocol handshake failed; check HTTP versus HTTPS in the Chaptarr URL',
        ERR_INVALID_URL: 'invalid Chaptarr URL; update Media Settings',
        ERR_INVALID_CHAR: 'invalid characters in the configured URL or API key'
      };
      const reason = reasons[code] ||
        (code?.includes('CERT') || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'
          ? 'TLS certificate verification failed; check the server certificate and trust configuration'
          : 'connection unavailable');
      throw failure(`Chaptarr request failed: ${reason}${code ? ` (${code})` : ''}`);
    }
  }

  async localBooks(config, book, authors) {
    const books = [];
    const authorsById = new Map(authors.map(author => [author.id, author]));
    const append = rows => {
      if (!Array.isArray(rows) || rows.some(item => !validId(item?.id))) {
        throw failure('Chaptarr returned an invalid local book list');
      }
      books.push(...rows.map(item => ({ ...item, author: item.author || authorsById.get(item.authorId) })));
    };
    if (book.author) {
      for (const author of authors.filter(item => normalize(item.authorName) === normalize(book.author))) {
        append(await this.request(config, '/book', { params: { authorId: author.id, monitored: false } }));
      }
      return books;
    }

    const pageSize = 200;
    let offset = 0;
    let total;
    do {
      const page = await this.request(config, '/book/paged', {
        params: { offset, pageSize, includeUnmonitored: true, include: 'author' }
      });
      if (!page || !Array.isArray(page.records) || !Number.isSafeInteger(page.totalCount) ||
          page.totalCount < 0 || page.offset !== offset || page.pageSize !== pageSize ||
          page.records.length > pageSize || offset + page.records.length > page.totalCount ||
          (offset + page.records.length < page.totalCount && page.records.length !== pageSize) ||
          (total !== undefined && page.totalCount !== total)) {
        throw failure('Chaptarr returned an invalid or changing paged book list');
      }
      total = page.totalCount;
      append(page.records);
      offset += page.records.length;
    } while (offset < total);
    return books;
  }

  async ensureMonitored(book, orderName) {
    const settings = await this.prisma.settings.findUnique({
      where: { id: 1 }, select: { chaptarrUrl: true, chaptarrApiKey: true, bookOrbitUrl: true }
    });
    if (!settings?.chaptarrUrl) return;
    if (!settings.bookOrbitUrl) throw failure('Configure BookOrbit before enabling Chaptarr requests', 503);
    const apiKey = settings.chaptarrApiKey?.trim() || process.env.CHAPTARR_API_KEY?.trim();
    if (!apiKey) throw failure('Chaptarr is configured but its API key is missing. Enter it in Media Settings.', 503);
    if (!book.title?.trim() || !orderName?.trim()) throw failure('Book title and custom order name are required for Chaptarr', 400);
    const config = {
      baseURL: `${settings.chaptarrUrl.replace(/\/+$/, '')}/api/v1`,
      headers: { 'X-Api-Key': apiKey },
      timeout: 30000,
      maxRedirects: 0
    };
    const authors = await this.request(config, '/author');
    if (!Array.isArray(authors) || authors.some(item => !validId(item?.id))) {
      throw failure('Chaptarr returned an invalid author list');
    }
    const library = await this.localBooks(config, book, authors);
    let matches = matchingBooks(library, book, ['ebook', 'audiobook']);
    const ebooks = matches.filter(item => item.mediaType === 'ebook');
    if (ebooks.length) matches = ebooks;
    if (!matches.length) {
      const isbn = isbnKey(book.isbn);
      const lookup = await this.request(config, '/book/lookup', {
        params: { term: isbn ? `isbn:${isbn}` : book.title, mediaType: 'ebook' }
      });
      matches = matchingBooks(lookup, book);
      if (!matches.length && isbn) {
        const titleLookup = await this.request(config, '/book/lookup', {
          params: { term: book.title, mediaType: 'ebook' }
        });
        matches = matchingBooks(titleLookup, book);
      }
      const mainTitle = book.title.split(':')[0].trim();
      if (!matches.length && mainTitle && mainTitle !== book.title.trim()) {
        const titleLookup = await this.request(config, '/book/lookup', {
          params: { term: mainTitle, mediaType: 'ebook' }
        });
        matches = matchingBooks(titleLookup, book);
      }
    }
    const local = matches.filter(item => validId(item.id));
    if (local.length) matches = local;
    if (matches.length !== 1) {
      throw failure(matches.length ? 'Multiple Chaptarr books match; provide a more specific author or ISBN' : `No Chaptarr match for "${book.title}"`, 422);
    }
    let candidate = matches[0];
    if (!validId(candidate.id) && candidate.foreignBookId) {
      const existing = library.filter(item => item.mediaType === candidate.mediaType &&
        item.foreignBookId === candidate.foreignBookId);
      if (existing.length > 1) throw failure('Multiple Chaptarr books share the selected provider ID', 422);
      if (existing.length === 1) candidate = existing[0];
    }
    if (validId(candidate.id)) {
      const detail = await this.request(config, `/book/${candidate.id}`);
      if (detail?.id !== candidate.id || detail.mediaType !== candidate.mediaType) {
        throw failure('Chaptarr returned invalid existing-book details');
      }
      candidate = detail;
    }
    const mediaType = candidate.mediaType;
    const qualityField = `${mediaType}QualityProfileId`;
    const metadataField = `${mediaType}MetadataProfileId`;
    const rootField = `${mediaType}RootFolderPath`;
    const tagsField = `${mediaType}Tags`;
    const monitoredField = `${mediaType}Monitored`;
    let author;
    const authorId = validId(candidate.authorId) ? candidate.authorId : candidate.author?.id;
    if (validId(authorId)) {
      author = await this.request(config, `/author/${authorId}`);
    } else {
      author = authors.find(item => candidate.author?.foreignAuthorId && item.foreignAuthorId === candidate.author.foreignAuthorId);
      author ||= candidate.author;
    }
    if (!author || (!validId(author.id) && !author.foreignAuthorId)) throw failure('Chaptarr did not return a usable book author');
    author = { ...author };
    if (!author[qualityField] || !author[metadataField] || !author[rootField]) {
      const roots = await this.request(config, '/rootfolder');
      if (!Array.isArray(roots)) throw failure('Chaptarr returned an invalid root-folder list');
      const eligible = roots.filter(root => root.path && root[mediaType]?.qualityProfileId && root[mediaType]?.metadataProfileId);
      const defaults = eligible.filter(root => mediaType === 'ebook' ? root.isEffectiveDefaultEbook : root.isEffectiveDefaultAudiobook);
      const root = author[rootField]
        ? eligible.find(root => root.path === author[rootField])
        : defaults.length === 1 ? defaults[0] : eligible.length === 1 ? eligible[0] : null;
      if (!root) throw failure(`Configure an effective default ${mediaType} root folder with quality and metadata profiles in Chaptarr`, 503);
      author[qualityField] ||= root[mediaType].qualityProfileId;
      author[metadataField] ||= root[mediaType].metadataProfileId;
      author[rootField] ||= root.path;
      author[tagsField] = [...new Set([...(author[tagsField] || []), ...(root[mediaType].tags || [])])];
    }

    const tags = await this.request(config, '/tag');
    if (!Array.isArray(tags)) throw failure('Chaptarr returned an invalid tag list');
    let tag = tags.find(item => normalize(item.label) === normalize(orderName));
    if (!tag) tag = await this.request(config, '/tag', { method: 'post', data: { label: orderName.trim() } });
    if (!validId(tag?.id)) throw failure('Chaptarr did not return a valid order-name tag');
    // Chaptarr stores tags on the author's media settings, not the book resource.
    author[tagsField] = [...new Set([...(author[tagsField] || author.tags || []), tag.id])];
    author.monitored = true;
    author[monitoredField] = true;
    if (validId(author.id)) {
      await this.request(config, `/author/${author.id}`, { method: 'put', params: { mediaType }, data: author });
    } else {
      author[`${mediaType}MonitorNewItems`] = 'none';
      author[`${mediaType}MonitorExistingMode`] = 'none';
      author.addOptions = { monitor: 'none', [`${mediaType}Monitor`]: 'none', searchForMissingBooks: false };
    }
    const payload = {
      ...candidate, author, monitored: true, [monitoredField]: true, mediaType,
      addOptions: { monitorBook: true, searchForNewBook: false }
    };
    const result = await this.request(config, validId(candidate.id) ? `/book/${candidate.id}` : '/book', {
      method: validId(candidate.id) ? 'put' : 'post', params: { mediaType }, data: payload
    });
    if (!validId(result?.id) || result.monitored !== true) throw failure('Chaptarr did not confirm a monitored book');
    const savedAuthorId = result.authorId || result.author?.id;
    if (!validId(savedAuthorId)) throw failure('Chaptarr did not confirm the requested author');
    const savedAuthor = await this.request(config, `/author/${savedAuthorId}`);
    if (savedAuthor?.[monitoredField] !== true || !savedAuthor[tagsField]?.includes(tag.id)) {
      throw failure(`Chaptarr did not confirm the ${mediaType} author monitoring and order tag`);
    }
  }
}

module.exports = ChaptarrService;
