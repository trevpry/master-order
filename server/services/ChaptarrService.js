const axios = require('axios');

const normalize = value => String(value || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const isbnKey = value => String(value || '').replace(/[^0-9X]/gi, '').toUpperCase();
const failure = (message, statusCode = 502) => Object.assign(new Error(message), { statusCode });
const validId = value => Number.isSafeInteger(value) && value > 0;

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
      throw failure(`Chaptarr request failed${status ? ` (HTTP ${status})` : ': connection unavailable'}`);
    }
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
    const lookup = await this.request(config, '/book/lookup', {
      params: { term: book.isbn ? `isbn:${isbnKey(book.isbn)}` : book.title, mediaType: 'ebook' }
    });
    if (!Array.isArray(lookup)) throw failure('Chaptarr returned an invalid book lookup');
    let matches = lookup.filter(item => item.mediaType === 'ebook' &&
      normalize(item.title) === normalize(book.title) &&
      (!book.author || normalize(item.author?.authorName) === normalize(book.author)));
    if (book.isbn) {
      const editions = matches.filter(item => item.editions?.some(edition => isbnKey(edition.isbn13 || edition.isbn) === isbnKey(book.isbn)));
      if (editions.length) matches = editions;
    }
    const local = matches.filter(item => validId(item.id));
    if (local.length) matches = local;
    if (matches.length !== 1) {
      throw failure(matches.length ? 'Multiple Chaptarr books match; provide a more specific author or ISBN' : `No Chaptarr match for "${book.title}"`, 422);
    }
    const candidate = matches[0];
    let author;
    const authorId = validId(candidate.authorId) ? candidate.authorId : candidate.author?.id;
    if (validId(authorId)) {
      author = await this.request(config, `/author/${authorId}`);
    } else {
      const authors = await this.request(config, '/author');
      if (!Array.isArray(authors)) throw failure('Chaptarr returned an invalid author list');
      author = authors.find(item => candidate.author?.foreignAuthorId && item.foreignAuthorId === candidate.author.foreignAuthorId);
      author ||= candidate.author;
    }
    if (!author || (!validId(author.id) && !author.foreignAuthorId)) throw failure('Chaptarr did not return a usable book author');
    author = { ...author };
    if (!author.ebookQualityProfileId || !author.ebookMetadataProfileId || !author.ebookRootFolderPath) {
      const roots = await this.request(config, '/rootfolder');
      if (!Array.isArray(roots)) throw failure('Chaptarr returned an invalid root-folder list');
      const eligible = roots.filter(root => root.path && root.ebook?.qualityProfileId && root.ebook?.metadataProfileId);
      const defaults = eligible.filter(root => root.isEffectiveDefaultEbook);
      const root = author.ebookRootFolderPath
        ? eligible.find(root => root.path === author.ebookRootFolderPath)
        : defaults.length === 1 ? defaults[0] : eligible.length === 1 ? eligible[0] : null;
      if (!root) throw failure('Configure an effective default ebook root folder with quality and metadata profiles in Chaptarr', 503);
      author.ebookQualityProfileId ||= root.ebook.qualityProfileId;
      author.ebookMetadataProfileId ||= root.ebook.metadataProfileId;
      author.ebookRootFolderPath ||= root.path;
      author.ebookTags = [...new Set([...(author.ebookTags || []), ...(root.ebook.tags || [])])];
    }

    const tags = await this.request(config, '/tag');
    if (!Array.isArray(tags)) throw failure('Chaptarr returned an invalid tag list');
    let tag = tags.find(item => normalize(item.label) === normalize(orderName));
    if (!tag) tag = await this.request(config, '/tag', { method: 'post', data: { label: orderName.trim() } });
    if (!validId(tag?.id)) throw failure('Chaptarr did not return a valid order-name tag');
    // Chaptarr stores tags on the author's media settings, not the book resource.
    author.ebookTags = [...new Set([...(author.ebookTags || author.tags || []), tag.id])];
    author.monitored = true;
    author.ebookMonitored = true;
    if (validId(author.id)) {
      await this.request(config, `/author/${author.id}`, { method: 'put', params: { mediaType: 'ebook' }, data: author });
    } else {
      author.ebookMonitorNewItems = 'none';
      author.ebookMonitorExistingMode = 'none';
      author.addOptions = { monitor: 'none', ebookMonitor: 'none', searchForMissingBooks: false };
    }
    const payload = {
      ...candidate, author, monitored: true, ebookMonitored: true, mediaType: 'ebook',
      addOptions: { monitorBook: true, searchForNewBook: false }
    };
    const result = await this.request(config, validId(candidate.id) ? `/book/${candidate.id}` : '/book', {
      method: validId(candidate.id) ? 'put' : 'post', params: { mediaType: 'ebook' }, data: payload
    });
    if (!validId(result?.id) || result.monitored !== true) throw failure('Chaptarr did not confirm a monitored book');
    const savedAuthorId = result.authorId || result.author?.id;
    if (!validId(savedAuthorId)) throw failure('Chaptarr did not confirm the requested author');
    const savedAuthor = await this.request(config, `/author/${savedAuthorId}`);
    if (savedAuthor?.ebookMonitored !== true || !savedAuthor.ebookTags?.includes(tag.id)) {
      throw failure('Chaptarr did not confirm the ebook author monitoring and order tag');
    }
  }
}

module.exports = ChaptarrService;
