const BaseScraperService = require('./BaseScraperService');
const { convertMeasurement } = require('./measurements');

const cleanText = value => (value || '').replace(/\s+/g, ' ').trim();

class WaybigScraper extends BaseScraperService {
  constructor() {
    super('WAYBIG');
    this.performerUrlPatterns = ['waybig.com/pornstars/'];
  }

  canHandle(url) {
    return /^https?:\/\/(?:www\.)?waybig\.com\/pornstars\/[^/?#]+\.html(?:[?#].*)?$/i.test(url);
  }

  async searchPerformers(name) {
    const query = cleanText(name);
    if (!query) throw new Error('WAYBIG performer search requires a name');

    const searchUrl = new URL('https://www.waybig.com/searchgate.php');
    searchUrl.searchParams.set('q', query);
    searchUrl.searchParams.set('type', 'models');
    const $ = await this.fetchHtml(searchUrl.href);
    if (!$('.pornstar-results-shell').length) {
      throw new Error('WAYBIG performer search results were not found on the page');
    }

    const results = [];
    const seen = new Set();
    $('.pornstar-results-grid .item-name a[href]').each((index, element) => {
      const link = $(element);
      const resultName = cleanText(link.text());
      const url = new URL(link.attr('href'), searchUrl).href;
      if (!resultName || !this.canHandle(url) || seen.has(url)) return;
      seen.add(url);
      results.push({ name: resultName, url });
    });
    return results;
  }

  async scrapePerformer(url) {
    if (!this.canHandle(url)) throw new Error('WAYBIG requires a performer profile URL');
    const $ = await this.fetchHtml(url);
    const name = cleanText($('main h1').first().text());
    const profile = $('.model-block').first();
    if (!name || !profile.length) throw new Error('WAYBIG performer profile was not found on the page');

    const fields = new Map();
    profile.find('.model-info ul.model-list:not(.-social) li').each((index, element) => {
      const label = cleanText($(element).find('.sub-label').text()).replace(/:$/, '').toLowerCase();
      const value = cleanText($(element).find('.desc').text());
      if (label && value) fields.set(label, value);
    });
    const field = (...labels) => labels.map(label => fields.get(label)).find(Boolean) || null;
    const image = profile.find('.model-avatar img').first().attr('src');
    const scraped = {
      url,
      name,
      image: image ? new URL(image, url).href : null,
      details: cleanText(profile.find('.model-desc .expand-inner').text()) || null,
      aliases: (field('a.k.a.', 'aka', 'also known as') || '').split(/[,;]/).map(cleanText).filter(Boolean),
      country: field('country', 'nationality'),
      ethnicity: field('ethnicity'),
      hair_color: field('hair', 'hair color'),
      eye_color: field('eyes', 'eye color'),
      height: convertMeasurement(field('height'), 'height', this.siteName),
      weight: convertMeasurement(field('weight'), 'weight', this.siteName),
      penis_length: convertMeasurement(field('penis size'), 'length', this.siteName),
      circumcised: null,
      tattoos: field('tattoos'),
      piercings: field('piercings'),
      career_length: field('career', 'career start', 'years active'),
      tags: []
    };
    const circumcision = field('circumcision');
    if (circumcision) {
      const normalized = circumcision.toLowerCase();
      if (['cut', 'circumcised', 'yes'].includes(normalized)) scraped.circumcised = 'CUT';
      else if (['uncut', 'uncircumcised', 'no'].includes(normalized)) scraped.circumcised = 'UNCUT';
      else throw new Error(`WAYBIG: unrecognized circumcision value "${circumcision}"`);
    }
    const birthdate = field('birthdate', 'birthday', 'date of birth', 'born');
    if (birthdate) {
      const date = new Date(birthdate);
      if (Number.isNaN(date.getTime())) throw new Error(`WAYBIG: invalid birthdate "${birthdate}"`);
      scraped.birthdate = date.toISOString().slice(0, 10);
    }
    const links = [];
    profile.find('.model-list.-social a[href]').each((index, element) => {
      const link = new URL($(element).attr('href'), url);
      if (!['http:', 'https:'].includes(link.protocol)) return;
      link.searchParams.delete('AffiliateID');
      link.searchParams.delete('ref');
      const value = link.href;
      if (!links.includes(value)) links.push(value);
      if (['x.com', 'twitter.com', 'www.twitter.com', 'www.x.com'].includes(link.hostname)) scraped.twitter = value;
      if (['instagram.com', 'www.instagram.com'].includes(link.hostname)) scraped.instagram = value;
    });
    if (links.length) scraped.urls = links;
    return { success: true, source: this.siteName, scraped };
  }
}

module.exports = WaybigScraper;
