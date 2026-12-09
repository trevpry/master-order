const axios = require('axios');
const { matchesBookSubtitle } = require('../utils/bookTitleMatching');

const normalize = value => String(value || '').normalize('NFKC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
const normalizeIsbn = value => String(value || '').replace(/[^0-9X]/gi, '').toUpperCase();
const failure = (message, statusCode) => Object.assign(new Error(message), { statusCode });

class BookOrbitService {
  constructor(prisma) {
    this.prisma = prisma;
  }

  async configuration() {
    const settings = await this.prisma.settings.findUnique({
      where: { id: 1 }, select: { bookOrbitUrl: true, bookOrbitApiKey: true }
    });
    if (!settings?.bookOrbitUrl) return null;
    const apiKey = settings.bookOrbitApiKey?.trim() || process.env.BOOKORBIT_API_KEY?.trim();
    if (!apiKey) throw failure('BookOrbit is configured but its API key is missing. Enter it in Media Settings.', 503);
    return { baseURL: `${settings.bookOrbitUrl.replace(/\/+$/, '')}/api/v1`, headers: { 'X-Api-Key': apiKey }, timeout: 10000, maxRedirects: 0 };
  }

  async request(config, path, options = {}) {
    try {
      return await axios.request({ ...config, ...options, url: path });
    } catch (error) {
      const status = error.response?.status;
      throw failure(`BookOrbit request failed${status ? ` (HTTP ${status})` : ': connection unavailable'}`, status === 404 && options.responseType === 'stream' ? 404 : 502);
    }
  }

  async lookup(book) {
    const config = await this.configuration();
    if (!config) return null;
    if (!book.title?.trim()) throw failure('A title is required to search BookOrbit', 400);
    const candidates = [];
    const size = 200;
    let total;
    let page = 0;
    do {
      const response = await this.request(config, '/books/query', {
        method: 'post',
        data: { q: book.title.split(':')[0].trim().slice(0, 200) || book.title.trim().slice(0, 200), sort: [], pagination: { page, size } }
      });
      const result = response.data;
      if (!result || !Array.isArray(result.items) || !Number.isSafeInteger(result.total) ||
          result.total < 0 || result.page !== page || result.size !== size ||
          result.items.length > size || (page * size + result.items.length < result.total && result.items.length !== size) ||
          (total !== undefined && result.total !== total)) {
        throw failure('BookOrbit returned an invalid or changing search response', 502);
      }
      total = result.total;
      candidates.push(...result.items.filter(item =>
        Number.isSafeInteger(item.id) &&
        (normalize(item.title) === normalize(book.title) || matchesBookSubtitle(item.title, book.title)) &&
        (!book.author || (Array.isArray(item.authors) &&
          (normalize(item.authors.join(', ')) === normalize(book.author) ||
            item.authors.some(author => normalize(author) === normalize(book.author)))))
      ));
      page++;
    } while (page * size < total);
    if (!candidates.length) return null;

    const details = await Promise.all(candidates.map(async item => {
      const result = await this.request(config, `/books/${item.id}`);
      if (!result.data || result.data.id !== item.id || typeof result.data.title !== 'string') {
        throw failure('BookOrbit returned invalid book metadata', 502);
      }
      return result.data;
    }));
    const isbn = normalizeIsbn(book.isbn);
    const isbnMatches = isbn ? details.filter(item => [item.isbn10, item.isbn13].some(value => normalizeIsbn(value) === isbn)) : [];
    if (isbn && !isbnMatches.length && details.every(item => item.isbn10 || item.isbn13)) return null;
    const titleMatches = details.filter(item => normalize(item.title) === normalize(book.title));
    const matches = isbnMatches.length ? isbnMatches : titleMatches.length ? titleMatches : details;
    if (matches.length !== 1) throw failure(`Multiple BookOrbit books match "${book.title}"; supply an author or ISBN`, 422);
    const item = matches[0];
    const fields = ['id', 'title', 'subtitle', 'description', 'isbn10', 'isbn13', 'publisher', 'publishedDate',
      'publishedYear', 'editionName', 'originalPublishedYear', 'language', 'pageCount', 'seriesName',
      'seriesId', 'seriesIndex', 'seriesMemberships', 'rating', 'communityRatings', 'coverSource', 'covers',
      'coverAspectRatio', 'coverVersion', 'providerIds', 'providerLinks',
      'authors', 'genres', 'tags', 'customMetadata', 'audioMetadata', 'comicMetadata'];
    const metadata = Object.fromEntries(fields.filter(key => item[key] !== undefined).map(key => [key, item[key]]));
    const result = {
      title: item.title,
      bookOrbitMetadata: JSON.stringify(metadata)
    };
    const authors = (item.authors || []).map(author => typeof author === 'string' ? author : author.name).filter(Boolean);
    if (authors.length) result.author = authors.join(', ');
    if (item.isbn13 || item.isbn10) result.isbn = item.isbn13 || item.isbn10;
    if (item.publisher) result.publisher = item.publisher;
    if (Number.isInteger(item.publishedYear)) result.publishYear = item.publishedYear;
    if (item.description) result.description = item.description;
    if (Number.isInteger(item.pageCount)) result.pageCount = item.pageCount;
    if (item.coverSource || item.covers?.ebook || item.covers?.audio) result.coverUrl = `/api/bookorbit/covers/${item.id}`;
    return result;
  }

  async cover(id) {
    const config = await this.configuration();
    if (!config) throw failure('BookOrbit URL is not configured', 503);
    return this.request(config, `/books/${id}/cover`, { responseType: 'stream' });
  }
}

module.exports = BookOrbitService;
