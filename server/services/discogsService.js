/**
 * Discogs API Service
 * Handles all interactions with the Discogs API
 */

class DiscogsService {
  constructor({ prisma = null } = {}) {
    this.prisma = prisma;
    this.baseUrl = 'https://api.discogs.com';
    this.userAgent = 'EddieLifeManagement/1.0.0 (https://github.com/yourusername/eddie)';
    this.rateLimit = 60000 / 60; // 1000ms between requests (60 requests per minute)
    this.lastRequestTime = 0;
  }

  /**
   * Rate limiting helper
   */
  async waitForRateLimit() {
    const now = Date.now();
    const timeSinceLastRequest = now - this.lastRequestTime;
    
    if (timeSinceLastRequest < this.rateLimit) {
      await new Promise(resolve => setTimeout(resolve, this.rateLimit - timeSinceLastRequest));
    }
    
    this.lastRequestTime = Date.now();
  }

  /**
   * Make a request to Discogs API with retry logic
   */
  async request(endpoint, params = {}, maxRetries = 3) {
    const prisma = this.prisma || require('../prismaClient');
    const settings = await prisma.settings.findUnique({
      where: { id: 1 },
      select: { discogsToken: true }
    });
    const token = settings?.discogsToken?.trim() || process.env.DISCOGS_TOKEN?.trim();
    if (endpoint === 'database/search' && !token) {
      throw new Error('Discogs search requires a personal access token. Enter it in Media Settings or set DISCOGS_TOKEN on the server.');
    }

    await this.waitForRateLimit();

    const url = new URL(`${this.baseUrl}/${endpoint}`);
    url.searchParams.append('fmt', 'json');
    
    Object.entries(params).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        url.searchParams.append(key, value);
      }
    });

    let retryDelay = 1000; // Start with 1 second delay

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let response;
      try {
        response = await fetch(url.toString(), {
          headers: {
            'User-Agent': this.userAgent,
            'Accept': 'application/vnd.discogs.v2.json',
            'Content-Type': 'application/json',
            ...(token ? { 'Authorization': `Discogs token=${token}` } : {})
          }
        });
      } catch (error) {
        console.error(`Error during request attempt ${attempt + 1}:`, error);
        if (attempt === maxRetries) {
          throw new Error(`Discogs API error after ${maxRetries + 1} attempts: ${error.message}`);
        }
        await new Promise(resolve => setTimeout(resolve, retryDelay));
        retryDelay *= 2;
        continue;
      }

      if (response.ok) {
        return await response.json();
      }

      if (response.status === 401) {
        throw new Error('Discogs API error: 401 Unauthorized. Check the personal access token in Media Settings or DISCOGS_TOKEN.');
      }

      const error = `Discogs API error: ${response.status} ${response.statusText}`;
      if (response.status !== 429 && response.status < 500) {
        throw new Error(error);
      }
      if (attempt === maxRetries) {
        throw new Error(`Discogs API error after ${maxRetries + 1} attempts: ${error}`);
      }
      console.error(`${error} (attempt ${attempt + 1}/${maxRetries + 1}); retrying in ${retryDelay / 1000} seconds`);
      await new Promise(resolve => setTimeout(resolve, retryDelay));
      retryDelay *= 2;
    }
  }

  /**
   * Get release details by ID
   */
  async getRelease(releaseId) {
    try {
      const result = await this.request(`releases/${releaseId}`);
      // Discogs returns { data: {...} } for release endpoints
      return result.data || result;
    } catch (error) {
      console.error(`Error fetching release ${releaseId}:`, error);
      throw error;
    }
  }

  /**
   * Search the Discogs database for releases.
   * @param {Object} params - { q, release_title, artist, year, per_page }
   */
  async searchReleases(params = {}) {
    try {
      const result = await this.request('database/search', {
        type: 'release',
        per_page: 25,
        ...params
      });
      return Array.isArray(result?.results) ? result.results : [];
    } catch (error) {
      console.error('Error searching Discogs releases:', params, error);
      throw error;
    }
  }

  /**
   * Get artist details by ID
   */
  async getArtist(artistId) {
    try {
      const result = await this.request(`artists/${artistId}`);
      // Discogs returns { data: {...} } for artist endpoints
      return result.data || result;
    } catch (error) {
      console.error(`Error fetching artist ${artistId}:`, error);
      throw error;
    }
  }

  /**
   * Search for artists by name
   */
  async searchArtists(name, limit = 10) {
    try {
      const params = {
        q: `name:"${name}"`,
        type: 'artist',
        limit
      };

      const result = await this.request('master', params);
      // Discogs returns { data: {...} } for search endpoints
      return result.data || result;
    } catch (error) {
      console.error(`Error searching artists for "${name}":`, error);
      throw error;
    }
  }

  /**
   * Get label details by ID
   */
  async getLabel(labelId) {
    try {
      const result = await this.request(`labels/${labelId}`);
      // Discogs returns { data: {...} } for label endpoints
      return result.data || result;
    } catch (error) {
      console.error(`Error fetching label ${labelId}:`, error);
      throw error;
    }
  }

  /**
   * Search for labels by name
   */
  async searchLabels(name, limit = 10) {
    try {
      const params = {
        q: `name:"${name}"`,
        type: 'label',
        limit
      };

      const result = await this.request('master', params);
      // Discogs returns { data: {...} } for search endpoints
      return result.data || result;
    } catch (error) {
      console.error(`Error searching labels for "${name}":`, error);
      throw error;
    }
  }
}

module.exports = DiscogsService;
