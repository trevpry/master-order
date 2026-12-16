const YamlScraperService = require('./YamlScraperService');
const { convertMeasurement } = require('./measurements');

const cleanText = value => (value || '').replace(/\s+/g, ' ').trim();

class UncutTwinksScraper extends YamlScraperService {
  constructor(yamlPath) {
    super(yamlPath);
    this.performerUrlPatterns = ['uncuttwinks.com/models/'];
  }

  canHandlePerformer(url) {
    return /^https?:\/\/(?:www\.)?uncuttwinks\.com\/models\/(?!models(?:_[^/?#.]*)?\.html(?:[?#]|$))[^/?#]+\.html(?:[?#].*)?$/i.test(url);
  }

  async scrapePerformer(url) {
    if (!this.canHandlePerformer(url)) throw new Error('UncutTwinks requires a performer profile URL');
    const $ = await this.fetchHtml(url);
    const bio = $('.modelArea .modelBio').first();
    const name = cleanText(bio.children('h3').first().text());
    if (!name) throw new Error('UncutTwinks performer profile was not found on the page');

    const fields = new Map();
    bio.find('.modelDetails li').each((index, element) => {
      const row = $(element);
      const label = cleanText(row.find('span').first().text()).replace(/:\s*$/, '');
      const value = cleanText(row.clone().children('span').first().remove().end().text());
      if (label && value) fields.set(label.toLowerCase(), { label, value });
    });
    const field = label => fields.get(label)?.value || null;
    const cockSize = field('cock size');
    const status = cockSize?.match(/\b(uncircumcised|circumcised|uncut|cut)\b/i);
    const length = cockSize ? cleanText(cockSize.replace(/\b(uncircumcised|circumcised|uncut|cut)\b/i, '')) : null;
    const image = bio.find('img.model_bio_thumb').first();
    const imagePath = image.attr('src') || image.attr('src0_1x');
    const imageUrl = imagePath ? new URL(imagePath, url) : null;
    if (imageUrl) imageUrl.pathname = imageUrl.pathname.replace(/^\/content\/\//, '/content/');

    const details = bio.children('p').map((index, element) => cleanText($(element).text())).get().filter(Boolean);
    for (const [key, { label, value }] of fields) {
      if (!['height', 'weight', 'cock size'].includes(key)) details.push(`${label}: ${value}`);
    }

    return {
      success: true,
      source: this.siteName,
      scraped: {
        url,
        name,
        image: imageUrl?.href || null,
        details: details.join('\n\n') || null,
        height: convertMeasurement(field('height'), 'height', this.siteName),
        weight: convertMeasurement(field('weight'), 'weight', this.siteName),
        penis_length: convertMeasurement(length, 'length', this.siteName),
        circumcised: status ? (/^un/i.test(status[1]) ? 'UNCUT' : 'CUT') : null,
        aliases: [],
        tags: []
      }
    };
  }
}

module.exports = UncutTwinksScraper;
