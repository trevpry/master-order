const BaseScraperService = require('./BaseScraperService');
const { convertMeasurement } = require('./measurements');

const cleanText = value => (value || '').replace(/\s+/g, ' ').trim();

class CarnalPlusScraper extends BaseScraperService {
  constructor() {
    super('CarnalPlus');
    this.performerUrlPatterns = ['carnalplus.com/models/'];
  }

  canHandle() {
    return false;
  }

  canHandlePerformer(url) {
    return typeof url === 'string' &&
      /^https?:\/\/(?:www\.)?carnalplus\.com\/models\/[^/?#]+\.html(?:[?#].*)?$/i.test(url);
  }

  async scrapePerformer(url) {
    if (!this.canHandlePerformer(url)) throw new Error('CarnalPlus requires a performer profile URL');
    const $ = await this.fetchHtml(url);
    const profile = $('.modelProfile').first();
    const heading = cleanText(profile.find('h1.modelbio-title').first().text());
    if (!heading) throw new Error('CarnalPlus performer profile was not found on the page');

    const image = profile.find('.control_thumb_model img').first();
    const cardName = cleanText(image.attr('alt')).replace(/^model card\s+/i, '');
    const name = cardName.toLowerCase() === heading.toLowerCase() ? cardName : heading;
    const imagePath = image.closest('picture').attr('data-iesrc') || image.attr('src');
    const imageUrl = imagePath ? new URL(imagePath, url) : null;
    if (imageUrl && !['http:', 'https:'].includes(imageUrl.protocol)) {
      throw new Error('CarnalPlus returned an invalid performer image URL');
    }

    const description = profile.find('#showmore-desc').first().clone();
    description.find('br').replaceWith('\n');
    description.find('p, div').each((index, element) => $(element).append('\n'));
    const lines = description.text().split(/\r?\n/).map(cleanText).filter(Boolean);
    const fields = new Map();
    for (const line of lines) {
      const match = line.match(/^([a-z][a-z ]{0,30}?)\s*(?::|\s+-\s+)\s*(.+)$/i);
      if (match) fields.set(match[1].trim().toLowerCase(), match[2].trim());
    }
    const field = (...labels) => labels.map(label => fields.get(label))
      .find(value => value && !/^(?:n\/a|unknown|not available|-)$/i.test(value)) || null;
    const size = field('dick size', 'cock size', 'penis size', 'cock', 'dick', 'penis');
    const status = (field('circumcision', 'circumcised') || size || '')
      .match(/\b(uncircumcised|circumcised|uncut|cut)\b/i);
    const length = size ? cleanText(size.replace(/\b(uncircumcised|circumcised|uncut|cut)\b/i, '')) : null;

    return {
      success: true,
      source: this.siteName,
      scraped: {
        url,
        name,
        image: imageUrl?.href || null,
        details: lines.join('\n') || null,
        country: field('country', 'nationality'),
        ethnicity: field('ethnicity', 'race'),
        hair_color: field('hair color', 'hair colour', 'hair'),
        eye_color: field('eye color', 'eye colour', 'eyes'),
        height: convertMeasurement(field('height'), 'height', this.siteName),
        weight: convertMeasurement(field('weight'), 'weight', this.siteName),
        penis_length: convertMeasurement(length, 'length', this.siteName),
        circumcised: status ? (/^un/i.test(status[1]) ? 'UNCUT' : 'CUT') : null,
        tattoos: field('tattoos', 'tattoo'),
        piercings: field('piercings', 'piercing'),
        aliases: (field('aliases', 'alias', 'also known as') || '').split(/[,;]/).map(cleanText).filter(Boolean),
        tags: []
      }
    };
  }
}

module.exports = CarnalPlusScraper;
