/**
 * Stash Routes
 * Part of Eddie Life Management - Stash Integration Module
 * 
 * Handles all Stash-related API endpoints including:
 * - Image proxy and serving
 * - Connection testing  
 * - Scenes management (CRUD, clips, next)
 * - Clips management (CRUD, playback, reset)
 * - Statistics and analytics
 * - Content browsing (performers, studios, tags, galleries)
 */

const express = require('express');

// Import required services and utilities
const prisma = require('../prismaClient');
const { selectRandomUnwatchedScene } = require('../services/stashRandomSceneService');
const StashSyncService = require('../stashSyncService');
const StashSyncServiceOptimized = require('../stashSyncServiceOptimized');
const StashBackgroundSyncService = require('../stashBackgroundSyncService');
const GeviScraperService = require('../services/geviScraperService');
const ActionCodeService = require('../services/actionCodeService');
const PerformerSwapService = require('../services/performerSwapService');
const PerformerMergeService = require('../services/performerMergeService');
const ScraperRegistry = require('../services/scrapers/ScraperRegistry');
const DuplicateDetectionService = require('../services/duplicateDetectionService');
const StashScrapeAllService = require('../services/stashScrapeAllService');
const { editGroup: editStashGroup, GroupEditError } = require('../services/stashGroupEditService');
const { mergeGroups: mergeStashGroups, validateGroupMerge } = require('../services/stashGroupMergeService');
const { updateSceneNumber, SceneNumberUpdateError } = require('../services/stashGroupSceneService');
const { replaceSceneEpisodeUrls, SceneUrlUpdateError } = require('../services/stashSceneUrlService');
const { normalizeImageSources, getPerformerImages, importPerformerImages } = require('../services/stashPerformerImageService');
const {
  addManualPerformers: addManualGroupPerformers,
  removePerformer: removeGroupPerformer,
  reconcileAllGroupPerformers,
  refreshGroupPerformers,
  refreshGroupPerformersForScenes,
  refreshGroupPerformersInBackground,
  setGraphqlProvider: setGroupPerformerGraphqlProvider
} = require('../services/stashGroupPerformerService');
const { upsertSceneFromStash } = require('../services/stashSceneLocalSync');
const { findScenesWithDuplicateFiles } = require('../services/duplicateFileDetection');
const groupSceneSplit = require('../services/groupSceneSplitService');
const geviSceneImport = require('../services/geviSceneImportService');
const sceneTitleMovieSearch = require('../services/sceneTitleMovieSearchService');
const {
  normalizeScrapedPerformers,
  normalizeScrapedTags,
  extractGeviUrlsFromScraped,
  shouldAttemptGeviFollowUp,
  collectStashBoxSearchTermsFromResults,
  buildStashBoxEndpointCandidates
} = require('../utils/stashScrapeNormalization');

// Create global scraper registry singleton (shared across all routes)
let globalScraperRegistry = null;
async function getScraperRegistry() {
  if (!globalScraperRegistry) {
    console.log('🔧 Initializing Scraper Registry...');
    
    // Create a temporary StashSyncService instance for loading native scrapers
    const tempStashSync = new StashSyncService();
    
    // Check if Stash is configured before trying to load native scrapers
    const isConfigured = await tempStashSync.isConfigured();
    
    if (isConfigured) {
      console.log('✅ Stash is configured - will load native scrapers');
      globalScraperRegistry = new ScraperRegistry(tempStashSync);
      
      // Wait for async loading of Stash native scrapers
      try {
        await globalScraperRegistry.loadStashNativeScrapers();
        console.log(`✅ Registry ready with ${globalScraperRegistry.scrapers.length} total scrapers`);
      } catch (error) {
        console.error('❌ Failed to load Stash native scrapers:', error);
        console.log('   - Continuing with YAML/code scrapers only');
      }
    } else {
      // Create registry without Stash native scrapers
      globalScraperRegistry = new ScraperRegistry();
      console.log('⚠️ Stash not configured - native scrapers will not be loaded');
    }
  }
  return globalScraperRegistry;
}

// Create a function that returns a router with io instance
function createStashRouter(io) {
  const router = express.Router();
  
  // Import validation and response utilities
  const { validateRequiredFieldsDirect } = require('../middleware/validation');
  const { sendBadRequest, sendNotFound, sendSuccess, sendServerError, asyncHandler, logError } = require('../utils/responses');
  
  // Local sync service instances (initialized when needed)
  let stashSyncService = null;
  let stashSyncServiceOptimized = null;
  const stashBackgroundSync = new StashBackgroundSyncService();
  const geviScraper = new GeviScraperService();
  const actionCodeService = new ActionCodeService();
  const performerSwapService = new PerformerSwapService();
  const SYNC_SERVICE_TYPE = process.env.STASH_SYNC_OPTIMIZED === 'false' ? 'legacy' : 'optimized';
  
  // Helper function for getting active sync service
  function getActiveSyncService() {
    if (SYNC_SERVICE_TYPE === 'optimized' && stashSyncServiceOptimized) {
      return stashSyncServiceOptimized;
    }
    return stashSyncService;
  }
  
  // Initialize sync services
  async function initializeStashSyncService() {
    try {
      // Initialize both services
      stashSyncService = new StashSyncService();
      stashSyncServiceOptimized = new StashSyncServiceOptimized();
      
      console.log('✅ Stash sync services initialized in modular routes');
      console.log('   - Legacy sync service: Available');
      console.log('   - Optimized sync service: Available');
      console.log('   - Active sync type:', SYNC_SERVICE_TYPE);
    } catch (error) {
      console.error('❌ Error initializing Stash sync services:', error.message);
      stashSyncService = null;
      stashSyncServiceOptimized = null;
    }
  }

  /**
   * Retry a database operation with exponential backoff
   * Handles SQLite timeout/lock errors by retrying with increasing delays
   * @param {Function} operation - Async function to retry
   * @param {number} maxRetries - Maximum number of retry attempts (default: 3)
   * @param {number} baseDelay - Base delay in ms (default: 100)
   * @returns {Promise} Result of the operation
   */
  async function retryDatabaseOperation(operation, maxRetries = 3, baseDelay = 100) {
    let lastError;
    
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error) {
        lastError = error;
        
        // Check if it's a timeout or lock error
        const isRetryableError = 
          error.message?.includes('timeout') ||
          error.message?.includes('database is locked') ||
          error.message?.includes('SQLITE_BUSY');
        
        if (!isRetryableError || attempt === maxRetries) {
          throw error; // Not retryable or out of retries
        }
        
        // Exponential backoff: 100ms, 200ms, 400ms, etc.
        const delay = baseDelay * Math.pow(2, attempt);
        console.log(`   ⏳ Database busy, retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})...`);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    
    throw lastError;
  }

// Utility function for generating optimized clips
function generateOptimizedClips(sceneId, sceneDuration, clipDuration = 60) {
  const clipsToCreate = [];
  const totalFullClips = Math.floor(sceneDuration / clipDuration);
  const remainingTime = sceneDuration % clipDuration;
  
  // If scene is shorter than clip duration, create one clip with the entire scene
  if (totalFullClips === 0) {
    clipsToCreate.push({
      sceneId: sceneId,
      clipIndex: 0,
      startTime: 0,
      endTime: sceneDuration,
      duration: sceneDuration,
      watched: false
    });
    return clipsToCreate;
  }
  
  // If there's no remaining time or remaining time is >= 60 seconds, use standard logic
  if (remainingTime === 0 || remainingTime >= 60) {
    for (let i = 0; i < totalFullClips; i++) {
      const startTime = i * clipDuration;
      const endTime = Math.min(startTime + clipDuration, sceneDuration);
      
      clipsToCreate.push({
        sceneId: sceneId,
        clipIndex: i,
        startTime: startTime,
        endTime: endTime,
        duration: endTime - startTime,
        watched: false
      });
    }
    
    // Add final partial clip if it's >= 60 seconds
    if (remainingTime >= 60) {
      const startTime = totalFullClips * clipDuration;
      clipsToCreate.push({
        sceneId: sceneId,
        clipIndex: totalFullClips,
        startTime: startTime,
        endTime: sceneDuration,
        duration: remainingTime,
        watched: false
      });
    }
  } else {
    // Remaining time is < 60 seconds, merge with penultimate clip
    // Create all clips except the last two
    for (let i = 0; i < totalFullClips - 1; i++) {
      const startTime = i * clipDuration;
      const endTime = (i + 1) * clipDuration;
      
      clipsToCreate.push({
        sceneId: sceneId,
        clipIndex: i,
        startTime: startTime,
        endTime: endTime,
        duration: clipDuration,
        watched: false
      });
    }
    
    // Create the final extended clip that includes the last full clip + remaining time
    if (totalFullClips >= 1) {
      const startTime = (totalFullClips - 1) * clipDuration;
      const endTime = sceneDuration;
      const extendedDuration = endTime - startTime;
      
      clipsToCreate.push({
        sceneId: sceneId,
        clipIndex: totalFullClips - 1,
        startTime: startTime,
        endTime: endTime,
        duration: extendedDuration,
        watched: false
      });
      
      console.log(`🔗 Merged short final clip (${remainingTime}s) with penultimate clip. Final clip duration: ${extendedDuration}s`);
    }
  }
  
  return clipsToCreate;
}

// ===== GROUP PERFORMER AUTO-ATTACH =====
// Scene performer edits/syncs/merges change which performers a scene's groups should carry.
const SCENE_PERFORMER_WRITE = /^\/scenes\/([^/]+)(?:\/performers(?:\/[^/]+)?|\/sync)?\/?$/;
router.use((req, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const match = req.path.match(SCENE_PERFORMER_WRITE);
  if (!match) return next();
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    const sceneIds = match[1] === 'merge'
      ? [req.body?.primarySceneId, ...(req.body?.mergeSceneIds || [])]
      : [match[1]];
    refreshGroupPerformersForScenes(prisma, sceneIds).catch(err =>
      console.warn('⚠️ [Group Performers] Scene refresh failed:', err.message));
  });
  next();
});

// ===== CONNECTION STATUS =====

// GET /api/stash/status - Check Stash connection status and configuration
router.get('/status', asyncHandler(async (req, res) => {
  console.log('🔍 Checking Stash connection status...');
  
  // Get the Stash configuration from settings
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  
  // Check if Stash is configured
  const stashUrl = settings?.stashUrl || process.env.STASH_URL;
  const apiKey = settings?.stashApiKey;
    
    if (!stashUrl) {
      console.log('⚠️ Stash URL not configured');
      return res.json({
        configured: false,
        connected: false,
        stashUrl: null,
        apiKey: null
      });
    }
    
    // Test connection if configured
    try {
      if (!stashSyncService) {
        console.log('⚠️ StashSyncService not initialized, initializing now...');
        await initializeStashSyncService();
      }
      
      if (stashSyncService) {
        console.log('🧪 Testing Stash connection...');
        const version = await stashSyncService.testConnection();
        console.log('✅ Stash connection successful:', version);
        
        return res.json({
          configured: true,
          connected: true,
          stashUrl: stashUrl,
          apiKey: apiKey ? '***configured***' : null,
          version: version
        });
      } else {
        throw new Error('Stash sync service not available');
      }
    } catch (connectionError) {
      console.log('❌ Stash connection failed:', connectionError.message);
      return res.json({
        configured: true,
        connected: false,
        stashUrl: stashUrl,
        apiKey: apiKey ? '***configured***' : null,
        error: connectionError.message
      });
    }
}));

// ===== IMAGE PROXY ROUTES =====

// GET /api/stash/image-proxy/* - Proxy images from Stash server  
router.get('/image-proxy/*', asyncHandler(async (req, res) => {
    const imagePath = req.params[0]; // Get everything after /api/stash/image-proxy/
    console.log(`[Image Proxy] Raw imagePath: "${imagePath}"`);
    console.log(`[Image Proxy] Full URL: ${req.originalUrl}`);
    
    // Get settings using cached database utility
    const { getSettings } = require('../databaseUtils');
    const settings = await getSettings();
    
    if (!settings || !settings.stashUrl) {
      return res.status(500).send('Stash settings not configured');
    }
    
    let imageUrl;
    
    // Handle scene screenshot requests
    if (imagePath.startsWith('scene/') && imagePath.includes('/screenshot')) {
      const sceneIdMatch = imagePath.match(/scene\/([^\/]+)\/screenshot/);
      if (sceneIdMatch) {
        const sceneId = sceneIdMatch[1];
        const baseUrl = settings.stashUrl.endsWith('/') ? settings.stashUrl.slice(0, -1) : settings.stashUrl;
        imageUrl = `${baseUrl}/scene/${sceneId}/screenshot`;
        console.log(`[Image Proxy] Scene screenshot detected - Scene ID: ${sceneId}, URL: ${imageUrl}`);
      }
    }
    // If the path is already a full HTTP URL, use it directly
    else if (imagePath.startsWith('http')) {
      imageUrl = imagePath;
      console.log(`[Image Proxy] Full HTTP URL detected: ${imageUrl}`);
    } else {
      // For file paths, we need to find the image by path and get its ID from Stash
      console.log(`[Image Proxy] Looking for image by path: "${imagePath}"`);
      
      // First, try to find the image ID from our database
      const image = await prisma.stashImage.findFirst({
        where: {
          OR: [
            { path: imagePath },
            { path: decodeURIComponent(imagePath) }
          ]
        }
      });
      
      if (image && image.id) {
        // Use Stash's image endpoint with the image ID
        // Normalize the URL to avoid double slashes
        const baseUrl = settings.stashUrl.endsWith('/') ? settings.stashUrl.slice(0, -1) : settings.stashUrl;
        imageUrl = `${baseUrl}/image/${image.id}/image`;
        console.log(`[Image Proxy] Found image ID ${image.id} for path, URL: ${imageUrl}`);
      } else {
        // Fallback: try to use the path directly (may not work for all cases)
        console.warn(`Could not find image ID for path: ${imagePath}, trying direct path`);
        
        // Remove leading slash if present and normalize base URL
        const cleanPath = imagePath.startsWith('/') ? imagePath.slice(1) : imagePath;
        const baseUrl = settings.stashUrl.endsWith('/') ? settings.stashUrl.slice(0, -1) : settings.stashUrl;
        imageUrl = `${baseUrl}/${cleanPath}`;
        console.log(`[Image Proxy] Direct path fallback URL: ${imageUrl}`);
      }
    }
    
    if (!imageUrl) {
      console.error(`[Image Proxy] No image URL generated for path: ${imagePath}`);
      return res.status(404).send('Image not found');
    }
    
    console.log(`Proxying Stash image: ${imageUrl}`);
    
    // Forward the request to Stash
    const axios = require('axios');
    
    const proxyResponse = await axios.get(imageUrl, {
      responseType: 'stream',
      timeout: 30000,
      headers: {
        'User-Agent': 'Eddie-Life-Management/1.0',
        ...(settings.stashApiKey && { 'ApiKey': settings.stashApiKey })
      }
    });
    
    // Set content type based on response
    const contentType = proxyResponse.headers['content-type'] || 'image/jpeg';
    res.set('Content-Type', contentType);
    
    // Add cache headers
    res.set('Cache-Control', 'public, max-age=3600'); // Cache for 1 hour
    
    // Pipe the image data to the response
    proxyResponse.data.pipe(res);
}));

// ===== CONNECTION TESTING =====

// GET /api/stash/test - Test Stash connection and configuration
router.get('/test', asyncHandler(async (req, res) => {
  console.log('🧪 Testing Stash connection...');
    
    if (!stashSyncService) {
      console.log('⚠️ StashSyncService not initialized, initializing now...');
      await initializeStashSyncService();
    }
    
    if (!stashSyncService) {
      console.log('❌ StashSyncService still not available after initialization');
      return res.status(400).json({ 
        success: false, 
        message: 'Stash sync service not configured',
        configured: false
      });
    }

    console.log('🔍 Calling stashSyncService.testConnection()...');
    const version = await stashSyncService.testConnection();
    console.log('✅ Stash connection test successful:', version);
    
    // Get the Stash URL from settings
    const settings = await prisma.settings.findUnique({ where: { id: 1 } });
    
    // Prioritize database settings for API response
    const finalStashUrl = (settings?.stashUrl || process.env.STASH_URL || process.env.STASH_URL_FALLBACK_1 || 
                          process.env.STASH_URL_FALLBACK_2 || process.env.STASH_URL_FALLBACK_3)?.replace(/\/+$/, '');

    console.log('📋 Stash connection test results:', {
      success: true,
      version: version,
      finalStashUrl,
      hasApiKey: !!(settings?.stashApiKey)
    });
    
    res.json({ 
      success: true, 
      message: 'Stash connection successful',
      configured: true,
      version: version,
      url: finalStashUrl,
      hasApiKey: !!(settings?.stashApiKey)
    });
}));

// ===== SCENES MANAGEMENT =====

// GET /api/stash/scenes - List all Stash scenes with pagination and filtering
router.get('/scenes', asyncHandler(async (req, res) => {
    const { 
      page = 1, 
      perPage = 50, 
      sortBy = 'date',
      sortOrder = 'desc',
      search,
      title,
      performer,
      studio,
      tag,
      minRating,
      maxRating,
      minClipRating,
      maxClipRating,
      watched,
      noPerformers,
      time,
      identification
    } = req.query;
    
    const skip = (parseInt(page) - 1) * parseInt(perPage);
    const take = parseInt(perPage);
    
    // Build where clause for filtering
    const where = {};
    
    // Handle both 'search' (general search) and 'title' (specific title search)
    // Note: SQLite's contains is case-insensitive by default, PostgreSQL needs mode: 'insensitive'
    const searchMode = process.env.DATABASE_URL?.includes('postgresql') ? { mode: 'insensitive' } : {};
    
    if (search) {
      where.OR = [
        { title: { contains: search, ...searchMode } },
        { details: { contains: search, ...searchMode } },
        { synopsis: { contains: search, ...searchMode } },
        { path: { contains: search, ...searchMode } }
      ];
    } else if (title) {
      // Specific title search (searches title and file path)
      where.OR = [
        { title: { contains: title, ...searchMode } },
        { path: { contains: title, ...searchMode } }
      ];
    }
    
    if (performer) {
      where.performers = {
        some: {
          performer: {
            name: { contains: performer, ...searchMode }
          }
        }
      };
    }

    // Filter by scenes with no performers
    if (noPerformers === 'true') {
      where.AND = where.AND || [];
      where.AND.push({
        performers: { none: {} }
      });
    }
    
    if (studio) {
      // Check if studio filter is for presence/absence (new filters)
      if (studio === 'with') {
        // Show only scenes with a studio
        where.AND = where.AND || [];
        where.AND.push({
          OR: [
            { studioObject: { isNot: null } },
            { studio: { not: null } }
          ]
        });
      } else if (studio === 'without') {
        // Show only scenes without a studio
        where.AND = where.AND || [];
        where.AND.push({
          AND: [
            { studioObject: null },
            { OR: [{ studio: null }, { studio: '' }] }
          ]
        });
      } else {
        // Original behavior: filter by studio name
        where.AND = where.AND || [];
        where.AND.push({
          OR: [
            {
              studioObject: {
                name: { contains: studio }
              }
            },
            {
              studio: { contains: studio }
            }
          ]
        });
      }
    }
    
    if (tag) {
      where.tags = {
        some: {
          tag: {
            name: { contains: tag }
          }
        }
      };
    }
    
    if (minRating) {
      where.rating = { ...where.rating, gte: parseFloat(minRating) };
    }
    
    if (maxRating) {
      where.rating = { ...where.rating, lte: parseFloat(maxRating) };
    }
    
    // Handle watched filter
    if (watched === 'true') {
      where.playCount = { gt: 0 };
    } else if (watched === 'false') {
      // Use AND to combine with other filters
      where.AND = where.AND || [];
      where.AND.push({
        OR: [
          { playCount: 0 },
          { playCount: null }
        ]
      });
    }
    
    // Handle time filter (added recently)
    if (time && time !== 'all') {
      const now = new Date();
      let hoursAgo;
      
      switch(time) {
        case '1h':
          hoursAgo = 1;
          break;
        case '6h':
          hoursAgo = 6;
          break;
        case '12h':
          hoursAgo = 12;
          break;
        case '24h':
          hoursAgo = 24;
          break;
        case '48h':
          hoursAgo = 48;
          break;
        case '7d':
          hoursAgo = 168; // 7 days * 24 hours
          break;
        default:
          hoursAgo = null;
      }
      
      if (hoursAgo) {
        const cutoffDate = new Date(now.getTime() - (hoursAgo * 60 * 60 * 1000));
        where.createdAt = { gte: cutoffDate };
      }
    }
    
    // Handle identification filter
    if (identification && identification !== 'all') {
      if (identification === 'null') {
        // Show scenes with no identification set (exclude all three identification values)
        where.AND = where.AND || [];
        where.AND.push({
          OR: [
            { identification: null },
            { identification: '' }
          ]
        });
      } else {
        where.identification = identification;
      }
    }
    
    // Build order by clause
    const sortOrderLower = sortOrder.toLowerCase();
    let orderBy = {};
    
    if (sortBy === 'title') {
      orderBy = [
        { title: sortOrderLower }
      ];
    } else if (sortBy === 'filename') {
      orderBy = [
        { path: sortOrderLower }
      ];
    } else if (sortBy === 'rating') {
      orderBy = [
        { rating: sortOrderLower },
        { date: 'desc' } // Secondary sort
      ];
    } else if (sortBy === 'duration') {
      orderBy = [
        { duration: sortOrderLower },
        { date: 'desc' } // Secondary sort
      ];
    } else if (sortBy === 'playCount') {
      orderBy = [
        { playCount: sortOrderLower },
        { date: 'desc' } // Secondary sort
      ];
    } else if (sortBy === 'created') {
      orderBy = [
        { createdAt: sortOrderLower }
      ];
    } else {
      // Default: sort by date
      orderBy = [
        { date: sortOrderLower },
        { createdAt: sortOrderLower } // Secondary sort for scenes without dates
      ];
    }
    
    // Get total count for pagination
    const total = await prisma.stashScene.count({ where });
    
    // Get scenes with relations
    const scenes = await prisma.stashScene.findMany({
      where,
      include: {
        performers: {
          include: {
            performer: true,
            tags: {
              include: {
                tag: true
              }
            }
          }
        },
        tags: {
          include: {
            tag: true
          }
        },
        studioObject: true
      },
      orderBy: orderBy,
      skip: skip,
      take: take
    });
    
    // Filter by clip rating if requested (requires post-query filtering)
    let filteredScenes = scenes;
    if (minClipRating || maxClipRating) {
      const sceneIds = scenes.map(s => s.id);
      const clipRatings = await prisma.stashClip.groupBy({
        by: ['sceneId'],
        where: {
          sceneId: { in: sceneIds },
          rating: { not: null }
        },
        _avg: {
          rating: true
        }
      });
      
      const clipRatingMap = new Map();
      clipRatings.forEach(cr => {
        if (cr._avg.rating) {
          clipRatingMap.set(cr.sceneId, cr._avg.rating);
        }
      });
      
      filteredScenes = scenes.filter(scene => {
        const clipRating = clipRatingMap.get(scene.id);
        if (!clipRating) return false; // No rated clips
        
        if (minClipRating && clipRating < parseFloat(minClipRating)) return false;
        if (maxClipRating && clipRating > parseFloat(maxClipRating)) return false;
        return true;
      });
    }

    // Calculate aggregate clip ratings for all filtered scenes
    const sceneIds = filteredScenes.map(s => s.id);
    const clipRatings = await prisma.stashClip.groupBy({
      by: ['sceneId'],
      where: {
        sceneId: { in: sceneIds },
        rating: { not: null }
      },
      _avg: {
        rating: true
      }
    });
    
    // Create a map of sceneId to average rating
    const clipRatingMap = new Map();
    clipRatings.forEach(cr => {
      if (cr._avg.rating) {
        clipRatingMap.set(cr.sceneId, Math.round(cr._avg.rating * 10) / 10); // Round to 1 decimal
      }
    });

    // Transform data to match expected format
    const transformedScenes = filteredScenes.map(scene => ({
      id: scene.id,
      title: scene.title,
      details: scene.details,
      url: scene.url,
      date: scene.date,
      rating: scene.rating,
      clipRating: clipRatingMap.get(scene.id) || null,
      organized: scene.organized,
      path: scene.path,
      duration: scene.duration,
      studio: scene.studioObject ? { 
        id: scene.studioObject.id, 
        name: scene.studioObject.name,
        url: scene.studioObject.url,
        image: scene.studioObject.image
      } : scene.studio ? { name: scene.studio } : null,
      code: scene.code,
      director: scene.director,
      synopsis: scene.synopsis,
      // Play status fields
      playCount: scene.playCount,
      lastPlayedAt: scene.lastPlayedAt,
      resumeTime: scene.resumeTime,
      playDuration: scene.playDuration,
      // Image URLs using Stash screenshot API
      paths: {
        screenshot: `scene/${scene.id}/screenshot`,
        image: `scene/${scene.id}/screenshot`
      },
      performers: scene.performers.map(sp => ({
        id: sp.performer.id,
        performerId: sp.performerId,
        name: sp.performer.name,
        disambiguation: sp.performer.disambiguation,
        // Include scene-specific metadata from pivot table
        notes: sp.notes,
        tags: sp.tags.map(t => ({
          tag: {
            id: t.tag.id,
            name: t.tag.name,
            description: t.tag.description
          }
        }))
      })),
      tags: scene.tags.map(st => ({
        id: st.tag.id,
        name: st.tag.name
      }))
    }));
    
    res.json({
      success: true,
      data: transformedScenes,
      pagination: {
        page: parseInt(page),
        perPage: parseInt(perPage),
        total: total,
        totalPages: Math.ceil(total / parseInt(perPage))
      }
    });
}));

// GET /api/stash/scenes/next - Get random unwatched Stash scene for "Next Stash" functionality
router.get('/scenes/next', asyncHandler(async (req, res) => {
  console.log('🎲 Getting random unwatched scene...');
  
  const { scene: randomScene, totalUnwatched } = await selectRandomUnwatchedScene(prisma, {
    performers: {
      include: {
        performer: true
      }
    },
    tags: {
      include: {
        tag: true
      }
    },
    studioObject: true
  });

    console.log(`📊 Found ${totalUnwatched} unwatched scenes (excluding "__Watched" tags)`);

    if (!randomScene) {
      return res.json({
        success: false,
        message: 'No unwatched scenes available (all scenes have been watched)',
        scene: null
      });
    }

    console.log(`🎯 Selected random scene: ${randomScene.title} (ID: ${randomScene.id})`);

    // Transform the scene data to match the expected format and include image URLs
    const settings = await prisma.settings.findFirst();
    const stashUrl = settings?.stashUrl || process.env.STASH_URL;
    
    const transformedScene = {
      id: randomScene.id,
      title: randomScene.title,
      details: randomScene.details,
      url: randomScene.url,
      date: randomScene.date,
      rating: randomScene.rating,
      organized: randomScene.organized,
      osHash: randomScene.osHash,
      checksum: randomScene.checksum,
      phash: randomScene.phash,
      oCounter: randomScene.oCounter,
      path: randomScene.path,
      duration: randomScene.duration,
      fileModTime: randomScene.fileModTime,
      studio: randomScene.studioObject ? { 
        id: randomScene.studioObject.id, 
        name: randomScene.studioObject.name,
        url: randomScene.studioObject.url,
        image: randomScene.studioObject.image
      } : randomScene.studio ? { name: randomScene.studio } : null,
      code: randomScene.code,
      director: randomScene.director,
      synopsis: randomScene.synopsis,
      // Play status fields
      playCount: randomScene.playCount,
      lastPlayedAt: randomScene.lastPlayedAt,
      resumeTime: randomScene.resumeTime,
      playDuration: randomScene.playDuration,
      performers: randomScene.performers.map(sp => ({
        id: sp.performer.id,
        name: sp.performer.name,
        disambiguation: sp.performer.disambiguation,
        alias: sp.performer.alias,
        favorite: sp.performer.favorite,
        birthdate: sp.performer.birthdate,
        ethnicity: sp.performer.ethnicity,
        country: sp.performer.country,
        eye_color: sp.performer.eye_color,
        height: sp.performer.height,
        measurements: sp.performer.measurements,
        fake_tits: sp.performer.fake_tits,
        career_length: sp.performer.career_length,
        tattoos: sp.performer.tattoos,
        piercings: sp.performer.piercings,
        image: sp.performer.image 
          ? `/api/stash/image-proxy${sp.performer.image.replace(/^https?:\/\/[^\/]+/, '')}` 
          : null,
        instagram: sp.performer.instagram,
        twitter: sp.performer.twitter,
        url: sp.performer.url
      })),
      tags: randomScene.tags.map(st => ({
        id: st.tag.id,
        name: st.tag.name,
        description: st.tag.description,
        image: st.tag.image ? `/api/stash/image-proxy${st.tag.image}` : null
      })),
      // Add scene image URL using our image proxy
      image: `/api/stash/image-proxy/scene/${randomScene.id}/screenshot?t=${Date.now()}`,
      // Also add alternative image formats
      thumb: `/api/stash/image-proxy/scene/${randomScene.id}/screenshot`,
      preview: `/api/stash/image-proxy/scene/${randomScene.id}/preview`
    };

    res.json({
      success: true,
      scene: transformedScene,
      totalUnwatched,
      message: `Selected 1 of ${totalUnwatched} unwatched scenes`
    });
}));

// POST /api/stash/scenes/duplicates/performers - Find duplicate scenes by matching performers
router.post('/scenes/duplicates/performers', asyncHandler(async (req, res) => {
  const { durationDiff = -1 } = req.body;
  const duplicateService = new DuplicateDetectionService();
  
  try {
    let duplicateGroups = await duplicateService.findDuplicatesByPerformers(parseFloat(durationDiff));
    
    // Format for frontend - array of arrays (like phash duplicates)
    let formattedGroups = duplicateGroups.map(group => 
      group.scenes.map(scene => ({
        id: scene.id,
        stashId: scene.stashId,
        title: scene.title || 'Untitled',
        date: scene.date,
        rating: scene.rating,
        performers: scene.performers,
        paths: scene.paths, // Include paths for image display
        files: [{ // Format file info to match phash duplicates structure
          size: scene.fileSize,
          duration: scene.duration,
          width: scene.width,
          height: scene.height,
          video_codec: scene.videoCodec
        }]
      }))
    );
    
    // Filter out dismissed duplicate groups (same logic as phash duplicates)
    const dismissedGroups = await prisma.stashDismissedDuplicateGroup.findMany();
    const dismissedSceneIdSets = dismissedGroups.map(d => {
      const sceneIds = JSON.parse(d.sceneIds);
      return new Set(sceneIds);
    });
    
    // Filter groups by checking if the group's scene IDs match any dismissed group
    // Also filter out groups with more than 6 scenes
    const filteredGroups = formattedGroups.filter(group => {
      // Filter out groups with more than 6 scenes
      if (group.length > 6) {
        return false;
      }
      
      const groupSceneIds = group.map(scene => scene.id).sort();
      
      // Check if this group matches any dismissed group
      const isDismissed = dismissedSceneIdSets.some(dismissedSet => {
        if (dismissedSet.size !== groupSceneIds.length) return false;
        return groupSceneIds.every(id => dismissedSet.has(id));
      });
      
      return !isDismissed;
    });
    
    const filteredCount = formattedGroups.length - filteredGroups.length;
    if (filteredCount > 0) {
      console.log(`   - 🙈 Filtered out ${filteredCount} dismissed group(s) from performer duplicates`);
    }
    
    formattedGroups = filteredGroups;
    
    const totalScenes = formattedGroups.reduce((sum, group) => sum + group.length, 0);
    
    sendSuccess(res, {
      groups: formattedGroups,
      totalGroups: formattedGroups.length,
      totalScenes
    });
    
  } catch (error) {
    return sendServerError(res, `Failed to find duplicates by performers: ${error.message}`);
  } finally {
    await duplicateService.disconnect();
  }
}));

// GET /api/stash/scenes/:id - Stash scene by ID endpoint
router.get('/scenes/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
    
    const scene = await prisma.stashScene.findUnique({
      where: { id: id },
      include: {
        performers: {
          include: {
            performer: true,
            tags: {
              include: {
                tag: {
                  include: {
                    aliases: true
                  }
                }
              }
            }
          }
        },
        tags: {
          include: {
            tag: {
              include: {
                aliases: true
              }
            }
          }
        },
        clips: {
          include: {
            tags: {
              include: {
                tag: {
                  include: {
                    aliases: true
                  }
                }
              }
            }
          }
        },
        studioObject: true,
        groups: {
          include: {
            group: {
              include: {
                studio: true
              }
            }
          },
          orderBy: {
            sceneIndex: 'asc'
          }
        }
      }
    });
    
    if (!scene) {
      return res.status(404).json({ 
        error: 'Scene not found',
        message: `Scene with ID ${id} not found in database`
      });
    }
    
    console.log(`🔍 [Scene GET] Scene ${id} raw data:`, {
      id: scene.id,
      title: scene.title,
      url: scene.url,
      geviUrl: scene.geviUrl,
      episodeUrls: scene.episodeUrls,
      episodeUrlsType: typeof scene.episodeUrls,
      episodeUrlsLength: scene.episodeUrls ? scene.episodeUrls.length : 'null',
      // File info
      path: scene.path,
      fileSize: scene.fileSize ? Number(scene.fileSize) : null,
      width: scene.width,
      height: scene.height,
      duration: scene.duration,
      bitrate: scene.bitrate
    });
    
    const buildTagPayload = (tag) => ({
      id: tag.id,
      name: tag.name,
      description: tag.description,
      aliases: (tag.aliases || []).map((alias) => alias.alias).filter(Boolean),
      image: tag.image
        ? `/api/stash/image-proxy${tag.image.replace(/^https?:\/\/[^\/]+/, '')}`
        : null
    });

    // Transform data to match expected format
    const transformedScene = {
      id: scene.id,
      stashId: scene.stashId,
      title: scene.title,
      details: scene.details,
      url: scene.url,
      date: scene.date,
      rating: scene.rating,
      organized: scene.organized,
      osHash: scene.osHash,
      checksum: scene.checksum,
      phash: scene.phash,
      oCounter: scene.oCounter,
      identification: scene.identification, // Add identification field
      path: scene.path,
      duration: scene.duration,
      fileModTime: scene.fileModTime,
      geviUrl: scene.geviUrl,
      episodeUrls: scene.episodeUrls,
      // File information for merge UI
      fileSize: scene.fileSize ? Number(scene.fileSize) : null,
      width: scene.width,
      height: scene.height,
      bitrate: scene.bitrate,
      frameRate: scene.frameRate,
      videoCodec: scene.videoCodec,
      studio: scene.studioObject ? { 
        id: scene.studioObject.id, 
        name: scene.studioObject.name,
        url: scene.studioObject.url,
        image: scene.studioObject.image 
          ? `/api/stash/image-proxy${scene.studioObject.image.replace(/^https?:\/\/[^\/]+/, '')}` 
          : null,
        geviUrl: scene.studioObject.geviUrl,
        scraperName: scene.studioObject.scraperName,
        notes: scene.studioObject.notes
      } : scene.studio ? { name: scene.studio } : null,
      code: scene.code,
      director: scene.director,
      synopsis: scene.synopsis,
      // Image URLs using Stash screenshot API
      paths: {
        screenshot: `scene/${scene.id}/screenshot`,
        image: `scene/${scene.id}/screenshot`
      },
      // Play status fields
      playCount: scene.playCount,
      lastPlayedAt: scene.lastPlayedAt,
      resumeTime: scene.resumeTime,
      playDuration: scene.playDuration,
      performers: scene.performers.map(sp => ({
        id: sp.performer.id,
        performerId: sp.performerId,
        name: sp.performer.name,
        disambiguation: sp.performer.disambiguation,
        alias: sp.performer.alias,
        favorite: sp.performer.favorite,
        birthdate: sp.performer.birthdate,
        ethnicity: sp.performer.ethnicity,
        country: sp.performer.country,
        eye_color: sp.performer.eye_color,
        height: sp.performer.height,
        measurements: sp.performer.measurements,
        fake_tits: sp.performer.fake_tits,
        career_length: sp.performer.career_length,
        tattoos: sp.performer.tattoos,
        piercings: sp.performer.piercings,
        image: sp.performer.image 
          ? `/api/stash/image-proxy${sp.performer.image.replace(/^https?:\/\/[^\/]+/, '')}` 
          : null,
        instagram: sp.performer.instagram,
        twitter: sp.performer.twitter,
        url: sp.performer.url,
        // Include scene-specific metadata from pivot table
        notes: sp.notes,
        tags: sp.tags.map(t => ({
          tag: buildTagPayload(t.tag)
        }))
      })),
      tags: scene.tags.map(st => buildTagPayload(st.tag)),
      clipTags: (() => {
        // Collect all unique tags from clips
        const tagMap = new Map();
        scene.clips?.forEach(clip => {
          clip.tags?.forEach(ct => {
            if (!tagMap.has(ct.tag.id)) {
              tagMap.set(ct.tag.id, buildTagPayload(ct.tag));
            }
          });
        });
        return Array.from(tagMap.values());
      })(),
      groups: scene.groups.map(groupWrapper => ({
        sceneIndex: groupWrapper.sceneIndex,
        group: {
          id: groupWrapper.group.id,
          name: groupWrapper.group.name,
          date: groupWrapper.group.date,
          rating: groupWrapper.group.rating,
          duration: groupWrapper.group.duration,
          director: groupWrapper.group.director,
          studio: groupWrapper.group.studio ? {
            id: groupWrapper.group.studio.id,
            name: groupWrapper.group.studio.name
          } : null,
          front_image: groupWrapper.group.front_image,
          back_image: groupWrapper.group.back_image
        }
      }))
    };
    
    res.json({
      success: true,
      data: transformedScene
    });
}));

// POST /api/stash/scenes/:id/parse-filename - Parse filename to extract metadata
router.post('/scenes/:id/parse-filename', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { customFilename, parseStudio = true, parseTitle = true, parsePerformers = true, spaceSeparators, performerSeparators } = req.body;
  
  const normalizeSeparatorEntries = (value) => {
    if (Array.isArray(value)) {
      return value.map((entry) => String(entry).trim()).filter(Boolean);
    }

    if (typeof value === 'string') {
      return value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
    }

    return [];
  };

  const applyConfiguredReplacements = (inputText, separatorEntries, replacement) => {
    let currentText = inputText;

    separatorEntries.forEach((separatorEntry) => {
      if (!separatorEntry) {
        return;
      }

      try {
        if (separatorEntry.startsWith('##')) {
          const regexPattern = separatorEntry.slice(2).trim();
          if (!regexPattern) {
            return;
          }
          currentText = currentText.replace(new RegExp(regexPattern, 'g'), replacement);
        } else {
          const escapedSeparator = separatorEntry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          currentText = currentText.replace(new RegExp(escapedSeparator, 'g'), replacement);
        }
      } catch (error) {
        console.warn(`Invalid filename separator pattern "${separatorEntry}":`, error.message);
      }
    });

    return currentText;
  };

  let parsedSpaceSeparators = normalizeSeparatorEntries(spaceSeparators);
  let parsedPerformerSeparators = normalizeSeparatorEntries(performerSeparators);

  if (parsedSpaceSeparators.length === 0 || parsedPerformerSeparators.length === 0) {
    const persistedSettings = await prisma.settings.findUnique({ where: { id: 1 } });
    if (!parsedSpaceSeparators.length && persistedSettings?.filenameParserSpaceSeparators) {
      parsedSpaceSeparators = normalizeSeparatorEntries(persistedSettings.filenameParserSpaceSeparators);
    }
    if (!parsedPerformerSeparators.length && persistedSettings?.filenameParserPerformerSeparators) {
      parsedPerformerSeparators = normalizeSeparatorEntries(persistedSettings.filenameParserPerformerSeparators);
    }
  }

  const effectiveSpaceSeparators = parsedSpaceSeparators.length > 0 ? parsedSpaceSeparators : ['_'];
  const effectivePerformerSeparators = parsedPerformerSeparators.length > 0 ? parsedPerformerSeparators : ['__'];

  const normalizeParsedTitle = (text) => {
    if (typeof text !== 'string') return text;

    let normalized = text;
    normalized = normalized.replace(/_-_/g, ' - ');
    normalized = applyConfiguredReplacements(normalized, effectiveSpaceSeparators, ' ');
    normalized = normalized
      .replace(/\b1080p\b/gi, '')
      .replace(/\bHD\b/gi, '')
      .replace(/\s*,\s*/g, ', ')
      .replace(/\s*&\s*/g, ' & ')
      .replace(/\s+/g, ' ')
      .trim();

    return normalized;
  };

  console.log(`🔍 [Parse Filename] Parse options: Studio=${parseStudio}, Title=${parseTitle}, Performers=${parsePerformers}, Space separators=${effectiveSpaceSeparators.join(', ')}, Performer separators=${effectivePerformerSeparators.join(', ')}`);
  
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      studioObject: true
    }
  });
  
  if (!scene || !scene.path) {
    return sendBadRequest(res, 'Scene not found or has no file path');
  }
  
  // Use custom filename if provided, otherwise extract from path
  let nameWithoutExt;
  if (customFilename) {
    // Use provided custom filename (already without extension)
    nameWithoutExt = customFilename;
  } else {
    // Extract filename from path
    const filename = scene.path.split(/[\\/]/).pop();
    nameWithoutExt = filename.replace(/\.[^/.]+$/, '');
  }
  
  // Normalize filename: preserve the original title content before performer separators are converted
  // Important: Preserve dashes in performer names (e.g., "Q-Tip")
  const originalTitleCandidate = nameWithoutExt;
  nameWithoutExt = applyConfiguredReplacements(nameWithoutExt, effectivePerformerSeparators, ' & ');
  nameWithoutExt = nameWithoutExt.replace(/_-_/g, ' - '); // Replace _-_ pattern with dash separator (structure delimiter)

  nameWithoutExt = applyConfiguredReplacements(nameWithoutExt, effectiveSpaceSeparators, ' ');

  nameWithoutExt = nameWithoutExt
    .replace(/\b1080p\b/gi, '')                  // Remove "1080p"
    .replace(/\bHD\b/gi, '')                     // Remove "HD"
    .replace(/\s*,\s*/g, ', ')                   // Normalize commas with consistent spacing
    .replace(/\s*&\s*/g, ' & ')                  // Normalize ampersands with consistent spacing
    .replace(/\s+/g, ' ')                        // Collapse multiple spaces
    .trim();                                     // Remove leading/trailing whitespace
  
  // Get all performers and studios for matching
  const allPerformers = await prisma.stashPerformer.findMany();
  const allStudios = await prisma.stashStudio.findMany({
    include: {
      aliases: {
        select: {
          alias: true
        }
      }
    }
  });
  
  // Helper function to match performers in a string
  const findPerformersInText = (text) => {
    const matched = [];
    const textLower = text.toLowerCase();
    const textNormalized = textLower.replace(/\s+/g, '');
    
    for (const performer of allPerformers) {
      const nameLower = performer.name.toLowerCase();
      const normalizedName = nameLower.replace(/\s+/g, '');
      
      // Check primary name
      let isMatch = false;
      let isExactMatch = false;
      let score = 0;
      
      // First check for exact match (with spaces preserved)
      if (textLower === nameLower) {
        isMatch = true;
        isExactMatch = true;
        score = 1.0;
      }
      // Then check for exact match (normalized without spaces)
      else if (textNormalized === normalizedName) {
        isMatch = true;
        isExactMatch = true;
        score = 1.0;
      }
      // Finally check if the performer name is a complete word/token in the text
      // Use word boundary matching to avoid "Xisco" matching in "Javi Xisco"
      else if (textNormalized.includes(normalizedName)) {
        // Check if it's a word boundary match in the original text with spaces
        const nameWords = nameLower.split(/\s+/);
        const textWords = textLower.split(/\s+/);
        
        // Check if all words of the performer name appear consecutively in the text
        let foundConsecutive = false;
        for (let i = 0; i <= textWords.length - nameWords.length; i++) {
          const slice = textWords.slice(i, i + nameWords.length);
          if (slice.join(' ') === nameWords.join(' ')) {
            foundConsecutive = true;
            break;
          }
        }
        
        if (foundConsecutive) {
          isMatch = true;
          isExactMatch = false;
          score = normalizedName.length / textNormalized.length * 0.9;
        }
      }
      
      if (isMatch) {
        matched.push({
          performer,
          matchedVia: 'name',
          matchedText: performer.name,
          score,
          isExactMatch
        });
        continue;
      }
      
      // Check aliases with the same logic
      if (performer.alias) {
        const aliases = performer.alias.split(',').map(a => a.trim());
        for (const alias of aliases) {
          const aliasLower = alias.toLowerCase();
          const normalizedAlias = aliasLower.replace(/\s+/g, '');
          
          let aliasMatch = false;
          let aliasExactMatch = false;
          let aliasScore = 0;
          
          if (textLower === aliasLower) {
            aliasMatch = true;
            aliasExactMatch = true;
            aliasScore = 1.0;
          } else if (textNormalized === normalizedAlias) {
            aliasMatch = true;
            aliasExactMatch = true;
            aliasScore = 1.0;
          } else if (textNormalized.includes(normalizedAlias)) {
            const aliasWords = aliasLower.split(/\s+/);
            const textWords = textLower.split(/\s+/);
            
            let foundConsecutive = false;
            for (let i = 0; i <= textWords.length - aliasWords.length; i++) {
              const slice = textWords.slice(i, i + aliasWords.length);
              if (slice.join(' ') === aliasWords.join(' ')) {
                foundConsecutive = true;
                break;
              }
            }
            
            if (foundConsecutive) {
              aliasMatch = true;
              aliasExactMatch = false;
              aliasScore = normalizedAlias.length / textNormalized.length * 0.9;
            }
          }
          
          if (aliasMatch) {
            matched.push({
              performer,
              matchedVia: 'alias',
              matchedText: alias,
              score: aliasScore,
              isExactMatch: aliasExactMatch
            });
            break;
          }
        }
      }
      
      // Check combined name + disambiguation (e.g., "Mike Jones" for name="Mike" disambiguation="Jones")
      if (performer.disambiguation && !isMatch) {
        const combined1 = `${performer.name} ${performer.disambiguation}`.toLowerCase();
        const combined2 = `${performer.name} (${performer.disambiguation})`.toLowerCase();
        const normalizedCombined1 = combined1.replace(/\s+/g, '');
        const normalizedCombined2 = combined2.replace(/\s+/g, '');
        
        let disambigMatch = false;
        let disambigScore = 0;
        let disambigExact = false;
        
        if (textLower === combined1 || textLower === combined2) {
          disambigMatch = true;
          disambigExact = true;
          disambigScore = 1.0;
        } else if (textNormalized === normalizedCombined1 || textNormalized === normalizedCombined2) {
          disambigMatch = true;
          disambigExact = true;
          disambigScore = 1.0;
        } else if (textNormalized.includes(normalizedCombined1) || textNormalized.includes(normalizedCombined2)) {
          // Check if combined name appears as consecutive words
          const combined1Words = combined1.split(/\s+/);
          const textWords = textLower.split(/\s+/);
          
          let foundConsecutive = false;
          for (let i = 0; i <= textWords.length - combined1Words.length; i++) {
            const slice = textWords.slice(i, i + combined1Words.length);
            if (slice.join(' ') === combined1Words.join(' ')) {
              foundConsecutive = true;
              break;
            }
          }
          
          if (foundConsecutive) {
            disambigMatch = true;
            disambigScore = normalizedCombined1.length / textNormalized.length * 0.95;
          }
        }
        
        if (disambigMatch) {
          matched.push({
            performer,
            matchedVia: 'name+disambiguation',
            matchedText: `${performer.name} (${performer.disambiguation})`,
            score: disambigScore,
            isExactMatch: disambigExact
          });
        }
      }
    }
    
    // Sort by exact match first, then by score (best match first)
    return matched.sort((a, b) => {
      // Prioritize exact matches
      if (a.isExactMatch && !b.isExactMatch) return -1;
      if (!a.isExactMatch && b.isExactMatch) return 1;
      // Then sort by score
      return b.score - a.score;
    });
  };
  
  // Helper function to match studio in text
  const findStudioInText = (text) => {
    const textLower = text.toLowerCase().replace(/\s+/g, '');
    
    for (const studio of allStudios) {
      // Check studio name
      const normalizedName = studio.name.toLowerCase().replace(/\s+/g, '');
      if (textLower.includes(normalizedName)) {
        return studio;
      }
      
      // Check studio aliases
      if (studio.aliases && studio.aliases.length > 0) {
        for (const aliasObj of studio.aliases) {
          const normalizedAlias = aliasObj.alias.toLowerCase().replace(/\s+/g, '');
          if (textLower.includes(normalizedAlias)) {
            return studio;
          }
        }
      }
    }
    
    return null;
  };
  
  // Helper function to add performer with alternatives
  const addPerformerMatch = (searchText) => {
    const found = findPerformersInText(searchText);
    if (found.length > 0) {
      const bestMatch = found[0]; // Highest score
      const alternatives = found.slice(1).map(fp => ({
        id: fp.performer.id,
        name: fp.performer.name,
        disambiguation: fp.performer.disambiguation || null,
        matchedVia: fp.matchedVia,
        matchedAlias: fp.matchedVia === 'alias' ? fp.matchedText : null
      }));
      
      // Check if this performer is already in the list
      if (!matchedPerformers.find(mp => mp.id === bestMatch.performer.id)) {
        matchedPerformers.push({
          id: bestMatch.performer.id,
          name: bestMatch.performer.name,
          disambiguation: bestMatch.performer.disambiguation || null,
          matchedVia: bestMatch.matchedVia,
          matchedAlias: bestMatch.matchedVia === 'alias' ? bestMatch.matchedText : null,
          alternatives: alternatives
        });
        performers.push(bestMatch.performer.name);
      }
      return true;
    }
    return false;
  };
  
  // Helper function to add ALL performers found in text by splitting by separators first
  const addAllPerformerMatches = (searchText) => {
    // Split by & or , to identify individual performer names
    const performerNames = searchText.split(/\s*[,&]\s*/).map(p => p.trim()).filter(Boolean);
    
    let addedCount = 0;
    
    // For each name, find best match + alternatives specific to that name
    performerNames.forEach(pName => {
      const found = findPerformersInText(pName);
      
      if (found.length > 0) {
        // Group by performer ID to handle duplicate matches for same performer
        const performerGroups = {};
        found.forEach(fp => {
          if (!performerGroups[fp.performer.id]) {
            performerGroups[fp.performer.id] = [];
          }
          performerGroups[fp.performer.id].push(fp);
        });
        
        // Convert to array and sort by best score
        const uniquePerformers = Object.values(performerGroups).map(group => group[0]);
        uniquePerformers.sort((a, b) => b.score - a.score);
        
        // Best match for THIS name
        const bestMatch = uniquePerformers[0];
        
        // Alternatives are other performers that also match THIS name
        const alternatives = uniquePerformers.slice(1).map(fp => ({
          id: fp.performer.id,
          name: fp.performer.name,
          disambiguation: fp.performer.disambiguation || null,
          matchedVia: fp.matchedVia,
          matchedAlias: fp.matchedVia === 'alias' ? fp.matchedText : null
        }));
        
        // Check if this performer is already in the list
        if (!matchedPerformers.find(mp => mp.id === bestMatch.performer.id)) {
          matchedPerformers.push({
            id: bestMatch.performer.id,
            name: bestMatch.performer.name,
            disambiguation: bestMatch.performer.disambiguation || null,
            matchedVia: bestMatch.matchedVia,
            matchedAlias: bestMatch.matchedVia === 'alias' ? bestMatch.matchedText : null,
            alternatives: alternatives,
            originalName: pName  // Store the original name from filename
          });
          performers.push(bestMatch.performer.name);
          addedCount++;
        }
      } else {
        // No match found - add as unmatched
        unmatchedPerformers.push(pName);
        performers.push(pName);
      }
    });
    
    return addedCount;
  };
  
  // Strategy: Try to match performers first, then studio, then derive title
  let studio = null;
  let performers = [];
  let title = null;
  let matchedStudio = null;
  const matchedPerformers = [];
  const unmatchedPerformers = [];
  
  // Split filename by dash separators to detect structure
  // Only split on " - " (space-dash-space) to preserve dashes in names like "Q-Tip"
  const parts = nameWithoutExt.split(' - ');
  
  // Pattern 1: Studio - Performer(s) - Title (3 parts)
  if (parts.length === 3) {
    const [part1, part2, part3] = parts.map(p => p.trim());
    
    // If we haven't found studio yet and parsing studio is enabled, first part might be studio
    if (!studio && parseStudio) {
      const studioMatch = findStudioInText(part1);
      if (studioMatch) {
        matchedStudio = studioMatch;
        studio = studioMatch.name;
      } else {
        studio = part1;
      }
    }
    
    // Second part is performers - parse all of them if parsing performers is enabled
    if (performers.length === 0 && parsePerformers) {
      addAllPerformerMatches(part2);
    }
    
    // Third part is title if parsing title is enabled
    if (parseTitle) {
      title = part3;
    }
  }
  // Pattern 2: Studio - Performer(s) OR Performer(s) - Title (2 parts)
  else if (parts.length === 2) {
    const [part1, part2] = parts.map(p => p.trim());
    
    // Check if first part is studio and parsing studio is enabled
    const studioMatch = parseStudio ? findStudioInText(part1) : null;
    if (studioMatch && !studio && parseStudio) {
      matchedStudio = studioMatch;
      studio = studioMatch.name;
      
      // Second part could be performers or title
      if (performers.length === 0 && parsePerformers) {
        // Parse as performers, but keep the title tied to the parsed filename content before separator normalization
        addAllPerformerMatches(part2);
        if (parseTitle) {
          title = originalTitleCandidate;
        }
      } else if (parseTitle) {
        // Not parsing performers, so second part is the title
        title = part2;
      }
    } else {
      // First part might be performers, second is title
      if (performers.length === 0 && parsePerformers) {
        addAllPerformerMatches(part1);
      }
      if (parseTitle) {
        title = part2;
      }
    }
  }
  // Single part - try to parse it as performers or studio
  else {
    // If we already found performers/studio globally, use those
    if (performers.length > 0 || studio) {
      // Generate title from performers if no title yet and parsing title is enabled
      if (!title && performers.length > 0 && parseTitle) {
        title = performers.join(' & ');
      } else if (!title && parseTitle) {
        title = nameWithoutExt;
      }
    } else {
      // No dash separators - could be:
      // 1. Multiple performers separated by & or ,
      // 2. Single studio name
      // 3. Just a title
      
      // Try to parse as multiple performers (this will split by & or ,) if parsing performers is enabled
      const foundCount = parsePerformers ? addAllPerformerMatches(nameWithoutExt) : 0;
      
      if (foundCount > 0 && parseTitle) {
        // Found performers - keep the title tied to the parsed filename content before separator normalization
        title = originalTitleCandidate;
      } else if (foundCount === 0) {
        // No performers found - try as studio if parsing studio is enabled
        const studioMatch = parseStudio ? findStudioInText(nameWithoutExt) : null;
        if (studioMatch && parseStudio) {
          matchedStudio = studioMatch;
          studio = studioMatch.name;
          if (parseTitle) {
            title = studio;
          }
        } else if (parseTitle) {
          // Final fallback - use whole name as title
          title = nameWithoutExt;
        }
      }
    }
  }
  
  // Set unmatched studio if we have a studio but no match
  const unmatchedStudio = studio && !matchedStudio ? studio : null;

  if (parseTitle && typeof title === 'string') {
    title = normalizeParsedTitle(title);
  }
  
  // Don't automatically update scene - just return parsing results
  // User will accept/edit in modal before updating
  
  sendSuccess(res, {
    parsed: {
      studio: parseStudio ? studio : null,
      performers: parsePerformers ? performers : [],
      title: parseTitle ? title : null
    },
    matched: {
      studio: parseStudio && matchedStudio ? { id: matchedStudio.id, name: matchedStudio.name } : null,
      performers: parsePerformers ? matchedPerformers : []
    },
    unmatched: {
      studio: parseStudio ? unmatchedStudio : null,
      performers: parsePerformers ? unmatchedPerformers : []
    }
  });
}));

// POST /api/stash/performers/create - Create a new performer in both Stash and local DB
router.post('/performers/create', asyncHandler(async (req, res) => {
  console.log('👤 [Create Performer] Request received');
  console.log('   - Body:', JSON.stringify(req.body, null, 2));
  
  const { name, aliases, gender, birthdate, ethnicity, country, eyeColor, hairColor, height, measurements, fakeTits, penisLength, circumcised, tattoos, piercings, careerLength, details, url } = req.body;

  // Validate required fields - this will throw an error if validation fails
  validateRequiredFieldsDirect(req.body, ['name']);

  console.log('👤 [Create Performer] Creating performer:', name);
  if (url) {
    console.log('   - With URL:', url);
  }

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Ensure sync service is available
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  let createdStashPerformerId = null;
  let creationAttempted = false;
  try {
    // First, create performer in Stash via GraphQL
    const createMutation = `
      mutation PerformerCreate($input: PerformerCreateInput!) {
        performerCreate(input: $input) {
          id
          name
          alias_list
          gender
          birthdate
          ethnicity
          country
          eye_color
          hair_color
          height_cm
          measurements
          fake_tits
          penis_length
          circumcised
          tattoos
          piercings
          career_length
          details
          url
          urls
          stash_ids {
            endpoint
            stash_id
          }
        }
      }
    `;

    const variables = {
      input: {
        name: name,
        alias_list: aliases || [],
        gender: gender || null,
        birthdate: birthdate || null,
        ethnicity: ethnicity || null,
        country: country || null,
        eye_color: eyeColor || null,
        hair_color: hairColor || null,
        height_cm: height || null,
        measurements: measurements || null,
        fake_tits: fakeTits || null,
        penis_length: penisLength || null,
        url: url || null,
        urls: url ? [url] : [], // Also set urls array for proper URL storage
        circumcised: circumcised || null,
        tattoos: tattoos || null,
        piercings: piercings || null,
        career_length: careerLength || null,
        details: details || null
      }
    };

    console.log('   - Creating in Stash with variables:', JSON.stringify(variables, null, 2));

    creationAttempted = true;
    const data = await syncService.makeGraphQLRequest(createMutation, variables);

    console.log('   - GraphQL response data:', JSON.stringify(data, null, 2));

    if (!data || !data.performerCreate) {
      console.error('   - Failed to create performer in Stash. Response:', data);
      return sendServerError(res, 'Stash did not confirm performer creation. Check Stash before retrying.');
    }

    const stashPerformer = data.performerCreate;
    createdStashPerformerId = stashPerformer.id;
    const performerUrls = collectPerformerUrls(stashPerformer);
    console.log('   - Created in Stash:', stashPerformer.id, stashPerformer.name);

    // Now create in local database
    const localPerformer = await prisma.stashPerformer.create({
      data: {
        id: stashPerformer.id, // Use Stash ID as primary key
        name: stashPerformer.name,
        alias: stashPerformer.alias_list && stashPerformer.alias_list.length > 0 ? stashPerformer.alias_list.join(', ') : null,
        gender: stashPerformer.gender || null,
        birthdate: stashPerformer.birthdate || null,
        ethnicity: stashPerformer.ethnicity || null,
        country: stashPerformer.country || null,
        eye_color: stashPerformer.eye_color || null,
        hair_color: stashPerformer.hair_color || null,
        height: stashPerformer.height_cm ? String(stashPerformer.height_cm) : null,
        measurements: stashPerformer.measurements || null,
        fake_tits: stashPerformer.fake_tits || null,
        penis_length: stashPerformer.penis_length ? String(stashPerformer.penis_length) : null,
        circumcised: stashPerformer.circumcised || null,
        tattoos: stashPerformer.tattoos || null,
        piercings: stashPerformer.piercings || null,
        career_length: stashPerformer.career_length || null,
        details: stashPerformer.details || null,
        url: stashPerformer.url || performerUrls[0] || null,
        urls: JSON.stringify(performerUrls),
        image: null, // Will be set on next sync if available
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSyncedAt: new Date()
      }
    });

    console.log('   - Created in local DB:', localPerformer.id, localPerformer.name);

    sendSuccess(res, {
      performer: localPerformer,
      message: `Performer "${name}" created successfully`
    });

  } catch (error) {
    console.error('❌ [Create Performer] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    if (createdStashPerformerId) {
      return sendServerError(res, `Performer ${createdStashPerformerId} was created in Stash but could not be saved locally. Sync Stash and check for the performer before retrying. ${error.message}`);
    }
    if (creationAttempted) {
      return sendServerError(res, `Could not confirm whether Stash created the performer. Check Stash before retrying. ${error.message}`);
    }
    return sendServerError(res, error.message || 'Failed to create performer');
  }
}));

// POST /api/stash/studios/create - Create a new studio in both Stash and local DB
router.post('/studios/create', asyncHandler(async (req, res) => {
  console.log('🎬 [Create Studio] Request received');
  console.log('   - Body:', JSON.stringify(req.body, null, 2));
  
  const { name, url, aliases } = req.body;

  // Validate required fields
  validateRequiredFieldsDirect(req.body, ['name']);

  console.log('🎬 [Create Studio] Creating studio:', name);

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Ensure sync service is available
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  try {
    // Check if studio already exists (case-insensitive)
    const allStudios = await prisma.stashStudio.findMany({
      select: {
        id: true,
        name: true
      }
    });
    
    const nameLower = name.toLowerCase();
    const existingStudio = allStudios.find(s => s.name.toLowerCase() === nameLower);

    if (existingStudio) {
      console.log(`   - Studio "${name}" already exists with ID ${existingStudio.id}`);
      // Fetch full studio with aliases
      const fullStudio = await prisma.stashStudio.findUnique({
        where: { id: existingStudio.id },
        include: {
          aliases: true
        }
      });
      return sendSuccess(res, {
        studio: fullStudio,
        message: `Studio "${name}" already exists.`,
        wasExisting: true
      });
    }

    // Create studio in Stash via GraphQL
    const createMutation = `
      mutation StudioCreate($input: StudioCreateInput!) {
        studioCreate(input: $input) {
          id
          name
          url
          aliases
        }
      }
    `;

    const variables = {
      input: {
        name: name,
        url: url || null,
        aliases: aliases || []
      }
    };

    console.log('   - Creating in Stash with variables:', JSON.stringify(variables, null, 2));

    const data = await syncService.makeGraphQLRequest(createMutation, variables);

    console.log('   - GraphQL response data:', JSON.stringify(data, null, 2));

    if (!data || !data.studioCreate) {
      console.error('   - Failed to create studio in Stash. Response:', data);
      return sendServerError(res, 'Failed to create studio in Stash - no data returned');
    }

    const stashStudio = data.studioCreate;
    console.log('   - Created in Stash:', stashStudio.id, stashStudio.name);

    // Now create in local database
    const localStudio = await prisma.stashStudio.create({
      data: {
        id: stashStudio.id,
        name: stashStudio.name,
        url: stashStudio.url || null,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSyncedAt: new Date(),
        // Create aliases as nested records if provided
        ...(stashStudio.aliases && stashStudio.aliases.length > 0 && {
          aliases: {
            create: stashStudio.aliases.map(aliasName => ({
              alias: aliasName
            }))
          }
        })
      }
    });

    console.log('   - Created in local DB:', localStudio.id, localStudio.name);

    // Fetch the complete studio with aliases
    const fullStudio = await prisma.stashStudio.findUnique({
      where: { id: localStudio.id },
      include: {
        aliases: true
      }
    });

    sendSuccess(res, {
      studio: fullStudio,
      message: `Studio "${name}" created successfully`
    });

  } catch (error) {
    console.error('❌ [Create Studio] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    return sendServerError(res, error.message || 'Failed to create studio');
  }
}));

// POST /api/stash/tags/create - Create a new tag in both Stash and local DB
router.post('/tags/create', asyncHandler(async (req, res) => {
  console.log('🏷️ [Create Tag] Request received');
  console.log('   - Body:', JSON.stringify(req.body, null, 2));
  
  const { name, aliases, urls } = req.body;

  // Validate required fields
  validateRequiredFieldsDirect(req.body, ['name']);

  console.log('🏷️ [Create Tag] Creating tag:', name);

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Ensure sync service is available
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  try {
    const nameLower = name.toLowerCase();
    
    // Check if tag already exists by name (case-insensitive)
    // SQLite doesn't support mode: 'insensitive', so we'll do it manually
    const allTags = await prisma.stashTag.findMany({
      select: {
        id: true,
        name: true
      }
    });
    
    const existingTag = allTags.find(t => t.name.toLowerCase() === nameLower);

    if (existingTag) {
      console.log(`   - Tag "${name}" already exists with ID ${existingTag.id}`);
      // Fetch full tag with aliases
      const fullTag = await prisma.stashTag.findUnique({
        where: { id: existingTag.id },
        include: { aliases: true }
      });
      return sendSuccess(res, {
        tag: {
          ...fullTag,
          urls: JSON.parse(fullTag.urls || '[]')
        },
        message: `Tag "${name}" already exists.`,
        wasExisting: true
      });
    }

    // Check if a tag already exists with this name as an alias (case-insensitive)
    const allTagsWithAliases = await prisma.stashTag.findMany({
      include: {
        aliases: true
      }
    });
    
    const existingTagWithAlias = allTagsWithAliases.find(t => 
      t.aliases.some(a => a.alias.toLowerCase() === nameLower)
    );

    if (existingTagWithAlias) {
      console.log(`   - Tag name "${name}" already exists as alias for "${existingTagWithAlias.name}"`);
      return sendSuccess(res, {
        tag: {
          ...existingTagWithAlias,
          urls: JSON.parse(existingTagWithAlias.urls || '[]')
        },
        message: `Tag "${name}" already exists as an alias for "${existingTagWithAlias.name}". Using existing tag instead.`,
        wasExisting: true
      });
    }

    // First, create tag in Stash via GraphQL
    const createMutation = `
      mutation TagCreate($input: TagCreateInput!) {
        tagCreate(input: $input) {
          id
          name
          aliases
        }
      }
    `;

    const variables = {
      input: {
        name: name,
        aliases: aliases || []
      }
    };

    console.log('   - Creating in Stash with variables:', JSON.stringify(variables, null, 2));

    const data = await syncService.makeGraphQLRequest(createMutation, variables);

    console.log('   - GraphQL response data:', JSON.stringify(data, null, 2));

    if (!data || !data.tagCreate) {
      console.error('   - Failed to create tag in Stash. Response:', data);
      return sendServerError(res, 'Failed to create tag in Stash - no data returned');
    }

    const stashTag = data.tagCreate;
    console.log('   - Created in Stash:', stashTag.id, stashTag.name);

    // Now create in local database with aliases as separate records
    const createData = {
      id: stashTag.id,
      name: stashTag.name,
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSyncedAt: new Date()
    };

    const cleanedUrls = Array.isArray(urls)
      ? [...new Set(urls.map(u => String(u || '').trim()).filter(Boolean))]
      : [];
    if (cleanedUrls.length > 0) {
      createData.urls = JSON.stringify(cleanedUrls);
    }

    // Add aliases if they exist
    if (stashTag.aliases && stashTag.aliases.length > 0) {
      createData.aliases = {
        create: stashTag.aliases.map(alias => ({
          alias: alias
        }))
      };
    }

    const localTag = await prisma.stashTag.create({
      data: createData,
      include: {
        aliases: true
      }
    });

    console.log('   - Created in local DB:', localTag.id, localTag.name);

    // Fire-and-forget: create wiki page for the new tag
    try {
      const StashWikiService = require('../services/StashWikiService');
      const stashWikiService = new StashWikiService();
      stashWikiService.onTagCreated(localTag.id).catch(err => 
        console.error('Stash wiki tag-created hook failed:', err.message)
      );
    } catch (err) { /* wiki service optional */ }

    sendSuccess(res, {
      tag: {
        ...localTag,
        urls: JSON.parse(localTag.urls || '[]')
      },
      message: `Tag "${name}" created successfully`
    });

  } catch (error) {
    console.error('❌ [Create Tag] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    return sendServerError(res, error.message || 'Failed to create tag');
  }
}));

// Splits scraped tag names into ones that already exist locally and ones that
// still need creating. Unmatched names are passed to the update route, which
// creates them in Stash before assigning.
// Matching is done in JS because Prisma's `mode: 'insensitive'` is Postgres-only.
const matchScrapedTagNames = async (tagNames) => {
  const names = (Array.isArray(tagNames) ? tagNames : [])
    .map(tag => (typeof tag === 'string' ? tag : tag?.name || '').trim())
    .filter(Boolean);

  if (names.length === 0) return { matched: [], unmatched: [] };

  const allTags = await prisma.stashTag.findMany({ select: { id: true, name: true } });
  const byLowerName = new Map(allTags.map(tag => [tag.name.toLowerCase(), tag]));

  const matched = [];
  const unmatched = [];
  const seen = new Set();

  for (const name of names) {
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const tag = byLowerName.get(key);
    if (tag) {
      matched.push({ id: tag.id, name: tag.name });
    } else {
      unmatched.push(name);
    }
  }

  return { matched, unmatched };
};

// Stash's CircumcisedEnum only accepts CUT/UNCUT, but scrapers report free text
// ("Uncircumcised", "Intact", "Cut or Uncut: Cut", ...). Unknown values are dropped.
const normalizeCircumcised = (value) => {
  if (!value) return null;
  const normalized = String(value).trim().toLowerCase();
  if (/^(cut|circumcised|circumsized|yes)$/.test(normalized)) return 'CUT';
  if (/^(uncut|uncircumcised|uncircumsized|intact|natural|no)$/.test(normalized)) return 'UNCUT';
  console.warn(`⚠️ Unrecognised circumcised value "${value}", ignoring`);
  return null;
};

// PUT /api/stash/performers/:id - Update performer in both Stash and local DB
router.put('/performers/:id', asyncHandler(async (req, res) => {
  console.log('✏️ [Update Performer] Request received');
  console.log('   - Performer ID:', req.params.id);
  console.log('   - Body:', JSON.stringify(req.body, null, 2));

  const { id } = req.params;
  const { 
    name, alias, disambiguation, newUrls,
    gender, birthdate, death_date, ethnicity, country,
    eye_color, hair_color, height, weight, measurements,
    fake_tits, penis_length, circumcised, career_length,
    tattoos, piercings, details, url, twitter, instagram,
    image, imageUrls, tagIds, unmatchedTags
  } = req.body;

  let selectedImageUrls = [];
  if (imageUrls !== undefined) {
    try {
      selectedImageUrls = normalizeImageSources(imageUrls);
    } catch (error) {
      return sendBadRequest(res, error.message);
    }
  }

  // Name is not required for updates - the performer already has a name
  // Only validate that the performer exists
  const existingPerformer = await prisma.stashPerformer.findUnique({
    where: { id }
  });

  if (!existingPerformer) {
    return sendBadRequest(res, 'Performer not found');
  }

  // Use existing name if not provided in update
  const performerName = name || existingPerformer.name;

  console.log('✏️ [Update Performer] Updating performer:', id, performerName);

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Ensure sync service is available
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  try {
    // First, fetch current performer data from Stash to get existing URLs and aliases
    const fetchQuery = `
      query FindPerformer($id: ID!) {
        findPerformer(id: $id) {
          id
          urls
          alias_list
        }
      }
    `;

    const currentData = await syncService.makeGraphQLRequest(fetchQuery, { id });
    const existingUrls = currentData?.findPerformer?.urls || [];
    const existingAliases = currentData?.findPerformer?.alias_list || [];
    
    console.log('   - Existing URLs:', existingUrls.length);
    console.log('   - Existing aliases:', existingAliases);
    
    // Prepare new URLs to append (filter out duplicates)
    const urlsToAdd = (newUrls || [])
      .filter(url => url && url.trim() !== '')
      .filter(url => !existingUrls.includes(url));
    
    console.log('   - URLs to add:', urlsToAdd.length);
    
    // If a single 'url' field is provided (e.g., from scraper), add it to the array
    if (url && url.trim() !== '' && !existingUrls.includes(url)) {
      urlsToAdd.push(url);
      console.log('   - Added single URL to array:', url);
    }
    
    // Add twitter URL if provided (twitter/instagram are now part of urls array)
    if (twitter && twitter.trim() !== '' && !existingUrls.includes(twitter)) {
      urlsToAdd.push(twitter);
      console.log('   - Added twitter URL to array:', twitter);
    }
    
    // Add instagram URL if provided
    if (instagram && instagram.trim() !== '' && !existingUrls.includes(instagram)) {
      urlsToAdd.push(instagram);
      console.log('   - Added instagram URL to array:', instagram);
    }
    
    // Combine existing and new URLs
    const allUrls = [...existingUrls, ...new Set(urlsToAdd)];
    
    // Handle unmatched tags - create them in Stash first
    const finalTagIds = tagIds ? [...tagIds] : [];
    
    if (unmatchedTags && Array.isArray(unmatchedTags) && unmatchedTags.length > 0) {
      console.log(`   - Creating ${unmatchedTags.length} unmatched tag(s) in Stash...`);
      
      for (const tagName of unmatchedTags) {
        try {
          // Check if tag already exists in local database
          let existingTag = await prisma.stashTag.findFirst({
            where: { name: tagName }
          });
          
          if (existingTag) {
            console.log(`   - Tag "${tagName}" already exists locally (ID: ${existingTag.id})`);
            finalTagIds.push(existingTag.id);
            continue;
          }
          
          // Try to create tag in Stash via GraphQL
          const createTagMutation = `
            mutation TagCreate($input: TagCreateInput!) {
              tagCreate(input: $input) {
                id
                name
              }
            }
          `;
          
          try {
            const tagData = await syncService.makeGraphQLRequest(createTagMutation, {
              input: { name: tagName }
            });
            
            if (tagData && tagData.tagCreate) {
              const newTag = tagData.tagCreate;
              console.log(`   - Created tag "${tagName}" in Stash (ID: ${newTag.id})`);
              
              // Save to local database
              const dbTag = await prisma.stashTag.upsert({
                where: { id: newTag.id },
                create: {
                  id: newTag.id,
                  name: newTag.name
                },
                update: {
                  name: newTag.name
                }
              });
              
              finalTagIds.push(dbTag.id);
              console.log(`   - Saved tag to local database`);
            }
          } catch (createError) {
            // Tag might already exist in Stash - try to find it
            console.log(`   - Tag "${tagName}" creation failed, searching in Stash...`);
            
            const findTagQuery = `
              query FindTags($filter: FindFilterType, $tag_filter: TagFilterType) {
                findTags(filter: $filter, tag_filter: $tag_filter) {
                  tags {
                    id
                    name
                  }
                }
              }
            `;
            
            const findResult = await syncService.makeGraphQLRequest(findTagQuery, {
              tag_filter: { name: { value: tagName, modifier: "EQUALS" } },
              filter: { per_page: 1 }
            });
            
            if (findResult?.findTags?.tags?.length > 0) {
              const foundTag = findResult.findTags.tags[0];
              console.log(`   - Found existing tag "${tagName}" in Stash (ID: ${foundTag.id})`);
              
              // Save to local database
              const dbTag = await prisma.stashTag.upsert({
                where: { id: foundTag.id },
                create: {
                  id: foundTag.id,
                  name: foundTag.name
                },
                update: {
                  name: foundTag.name
                }
              });
              
              finalTagIds.push(dbTag.id);
              console.log(`   - Synced tag to local database`);
            } else {
              console.warn(`   - Could not find or create tag "${tagName}"`);
            }
          }
        } catch (tagError) {
          console.warn(`   - Error processing tag "${tagName}":`, tagError.message);
          // Continue with other tags even if one fails
        }
      }
    }
    
    console.log(`   - Final tag IDs to apply: ${finalTagIds.length} tag(s)`);
    
    // Now update performer in Stash via GraphQL
    const updateMutation = `
      mutation PerformerUpdate($input: PerformerUpdateInput!) {
        performerUpdate(input: $input) {
          id
          name
          disambiguation
          alias_list
          url
          twitter
          instagram
          urls
          gender
          birthdate
          death_date
          ethnicity
          country
          eye_color
          hair_color
          height_cm
          weight
          measurements
          fake_tits
          penis_length
          circumcised
          career_length
          tattoos
          piercings
          details
          image_path
          tags {
            id
            name
          }
        }
      }
    `;

    // Prepare variables - only include alias_list if provided
    const variables = {
      input: {
        id: id,
        name: performerName.trim(),
        urls: allUrls // Send complete URLs array (existing + new)
      }
    };

    // Only include alias_list if alias field is provided
    // APPEND new aliases to existing ones instead of replacing
    if (alias !== undefined && alias !== null) {
      const newAliases = alias.trim() !== '' 
        ? alias.split(',').map(a => a.trim()).filter(a => a !== '')
        : [];
      
      // CRITICAL: Filter out the performer's main name from existing aliases first
      // Stash rejects aliases that match the performer's name
      const cleanedExistingAliases = existingAliases.filter(alias => 
        alias.toLowerCase() !== performerName.trim().toLowerCase()
      );
      
      // Combine cleaned existing and new aliases, removing duplicates
      const allAliases = [...cleanedExistingAliases];
      for (const newAlias of newAliases) {
        // Skip if it matches the performer's main name
        if (newAlias.toLowerCase() === performerName.trim().toLowerCase()) {
          continue;
        }
        // Case-insensitive duplicate check
        if (!allAliases.some(existing => existing.toLowerCase() === newAlias.toLowerCase())) {
          allAliases.push(newAlias);
        }
      }
      
      variables.input.alias_list = allAliases;
      console.log('   - Appending aliases:', newAliases);
      console.log('   - Final alias_list (excluding main name):', allAliases);
      console.log('   - Final alias_list:', allAliases);
    } else {
      console.log('   - Preserving existing aliases (alias field not provided)');
    }

    // Add disambiguation if provided
    if (disambiguation && disambiguation.trim() !== '') {
      variables.input.disambiguation = disambiguation.trim();
    }

    // Add all optional fields if provided
    if (gender) {
      // Stash expects gender in uppercase (MALE, FEMALE, etc.)
      variables.input.gender = gender.toUpperCase();
    }
    if (birthdate) variables.input.birthdate = birthdate;
    if (death_date) variables.input.death_date = death_date;
    if (ethnicity) variables.input.ethnicity = ethnicity;
    if (country) variables.input.country = country;
    if (eye_color) variables.input.eye_color = eye_color;
    if (hair_color) variables.input.hair_color = hair_color;
    if (height) variables.input.height_cm = parseInt(height);
    if (weight) variables.input.weight = parseInt(weight);
    if (measurements) variables.input.measurements = measurements;
    if (fake_tits) variables.input.fake_tits = fake_tits;
    if (penis_length) variables.input.penis_length = parseFloat(penis_length);
    if (circumcised) {
      const normalizedCircumcised = normalizeCircumcised(circumcised);
      if (normalizedCircumcised) variables.input.circumcised = normalizedCircumcised;
    }
    if (career_length) variables.input.career_length = career_length;
    if (tattoos) variables.input.tattoos = tattoos;
    if (piercings) variables.input.piercings = piercings;
    if (details) variables.input.details = details;
    // Note: url, twitter, instagram are now added to urls array above, not set separately
    // The urls field replaces the deprecated url, twitter, and instagram fields
    if (image) {
      // If image is a proxy URL, extract the original URL
      // Format: http://localhost:3001/api/stash/gevi-image-proxy?url=<encoded_url>
      if (image.includes('/api/stash/gevi-image-proxy?url=')) {
        const urlMatch = image.match(/[?&]url=([^&]+)/);
        if (urlMatch) {
          const originalUrl = decodeURIComponent(urlMatch[1]);
          console.log(`   - Extracted original image URL from proxy: ${originalUrl}`);
          variables.input.image = originalUrl;
        } else {
          variables.input.image = image;
        }
      } else {
        variables.input.image = image;
      }
    }
    if (finalTagIds && finalTagIds.length > 0) {
      // Validate that all tag IDs exist in Stash before applying
      console.log(`   - Validating ${finalTagIds.length} tag ID(s) in Stash...`);
      const validTagIds = [];
      
      for (const tagId of finalTagIds) {
        try {
          const tagQuery = `
            query FindTag($id: ID!) {
              findTag(id: $id) {
                id
                name
              }
            }
          `;
          
          const tagResult = await syncService.makeGraphQLRequest(tagQuery, { id: tagId });
          
          if (tagResult?.findTag) {
            validTagIds.push(tagId);
            console.log(`   - ✓ Tag ${tagId} (${tagResult.findTag.name}) exists in Stash`);
          } else {
            console.warn(`   - ✗ Tag ${tagId} not found in Stash, skipping`);
          }
        } catch (tagError) {
          console.warn(`   - ✗ Tag ${tagId} validation failed, skipping:`, tagError.message);
        }
      }
      
      if (validTagIds.length > 0) {
        variables.input.tag_ids = validTagIds;
        console.log(`   - Applying ${validTagIds.length} validated tag(s)`);
      } else {
        console.log(`   - No valid tags to apply`);
      }
    }

    console.log('   - Updating in Stash with variables:', JSON.stringify(variables, null, 2));

    const data = await syncService.makeGraphQLRequest(updateMutation, variables);

    console.log('   - GraphQL response data:', JSON.stringify(data, null, 2));

    if (!data || !data.performerUpdate) {
      console.error('   - Failed to update performer in Stash. Response:', data);
      return sendServerError(res, 'Failed to update performer in Stash - no data returned');
    }

    const stashPerformer = data.performerUpdate;
    console.log('   - Updated in Stash:', stashPerformer.id, stashPerformer.name);

    // Now update in local database with all fields
    const dbUpdateData = {
      name: stashPerformer.name,
      alias: stashPerformer.alias_list && stashPerformer.alias_list.length > 0 
        ? stashPerformer.alias_list.join(', ') 
        : null,
      disambiguation: stashPerformer.disambiguation || null,
      url: stashPerformer.url || null,
      twitter: stashPerformer.twitter || null,
      instagram: stashPerformer.instagram || null,
      urls: stashPerformer.urls ? JSON.stringify(stashPerformer.urls) : null,
      gender: stashPerformer.gender || null,
      birthdate: stashPerformer.birthdate || null,
      death_date: stashPerformer.death_date || null,
      ethnicity: stashPerformer.ethnicity || null,
      country: stashPerformer.country || null,
      eye_color: stashPerformer.eye_color || null,
      hair_color: stashPerformer.hair_color || null,
      height: stashPerformer.height_cm ? String(stashPerformer.height_cm) : null,
      weight: stashPerformer.weight ? String(stashPerformer.weight) : null,
      measurements: stashPerformer.measurements || null,
      fake_tits: stashPerformer.fake_tits || null,
      image: stashPerformer.image_path || null,
      penis_length: stashPerformer.penis_length ? String(stashPerformer.penis_length) : null,
      circumcised: stashPerformer.circumcised || null,
      career_length: stashPerformer.career_length || null,
      tattoos: stashPerformer.tattoos || null,
      piercings: stashPerformer.piercings || null,
      details: stashPerformer.details || null,
      updatedAt: new Date(),
      lastSyncedAt: new Date()
    };

    const updatedPerformer = await prisma.stashPerformer.update({
      where: { id: id },
      data: dbUpdateData
    });

    console.log('   - Updated in local DB:', updatedPerformer.id, updatedPerformer.name);

    // Sync tags to local database
    if (stashPerformer.tags && Array.isArray(stashPerformer.tags)) {
      console.log(`   - Syncing ${stashPerformer.tags.length} tag(s) to local DB...`);
      
      // First, ensure all tags exist in local database
      for (const tag of stashPerformer.tags) {
        await prisma.stashTag.upsert({
          where: { id: tag.id },
          create: {
            id: tag.id,
            name: tag.name
          },
          update: {
            name: tag.name
          }
        });
      }
      
      // Delete existing performer-tag relationships
      await prisma.stashPerformerTag.deleteMany({
        where: { performerId: id }
      });
      
      // Create new performer-tag relationships
      if (stashPerformer.tags.length > 0) {
        await prisma.stashPerformerTag.createMany({
          data: stashPerformer.tags.map(tag => ({
            performerId: id,
            tagId: tag.id
          }))
        });
        console.log(`   - Synced ${stashPerformer.tags.length} tag(s) to local DB`);
      } else {
        console.log('   - No tags to sync (tags removed)');
      }
    }

    let importedImageIds = [];
    if (selectedImageUrls.length > 0) {
      try {
        importedImageIds = await importPerformerImages({
          prisma,
          graphql: (query, variables) => syncService.makeGraphQLRequest(query, variables),
          performerId: id,
          images: selectedImageUrls
        });
      } catch (error) {
        console.error('Error importing selected performer images:', error);
        return sendServerError(res, `Performer details were saved, but image import failed: ${error.message}. Retry to finish importing the selected images.`);
      }
    }

    sendSuccess(res, {
      performer: updatedPerformer,
      importedImageIds,
      message: `Performer "${performerName}" updated successfully`
    });

  } catch (error) {
    console.error('❌ [Update Performer] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    
    // Handle performer name conflict from Stash
    if (error.message && error.message.includes('already exists')) {
      // Extract the conflicting name from the error message
      const nameMatch = error.message.match(/performer with name '([^']+)' already exists/);
      const conflictingName = nameMatch ? nameMatch[1] : name;
      
      console.log('   - Name conflict detected:', conflictingName);
      
      // Search for the existing performer in Stash
      try {
        const searchQuery = `
          query FindPerformersByName($name: String!) {
            findPerformers(
              performer_filter: { name: { value: $name, modifier: EQUALS } }
            ) {
              performers {
                id
                name
                alias_list
                disambiguation
                image_path
              }
            }
          }
        `;
        
        const searchData = await syncService.makeGraphQLRequest(searchQuery, { name: conflictingName });
        const existingPerformer = searchData?.findPerformers?.performers?.[0];
        
        if (existingPerformer) {
          console.log('   - Found existing performer:', existingPerformer.id, existingPerformer.name);
          
          // Return a special conflict response
          return res.status(409).json({
            success: false,
            conflict: true,
            error: `Performer with name '${conflictingName}' already exists`,
            currentPerformer: {
              id: id,
              name: req.body.name
            },
            existingPerformer: {
              id: existingPerformer.id,
              name: existingPerformer.name,
              alias: existingPerformer.alias_list?.join(', ') || null,
              disambiguation: existingPerformer.disambiguation,
              image_path: existingPerformer.image_path
            }
          });
        }
      } catch (searchError) {
        console.error('   - Failed to search for existing performer:', searchError.message);
      }
    }
    
    // Handle case where performer doesn't exist in local DB
    if (error.code === 'P2025') {
      return sendNotFound(res, 'Performer not found in local database');
    }
    
    return sendServerError(res, error.message || 'Failed to update performer');
  }
}));

// DELETE /api/stash/performers/:id - Delete performer from both Stash and local DB
router.delete('/performers/:id', asyncHandler(async (req, res) => {
  console.log('🗑️ [Delete Performer] Request received');
  console.log('   - Performer ID:', req.params.id);

  const { id } = req.params;

  console.log('🗑️ [Delete Performer] Deleting performer:', id);

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Get sync service (but don't require it - we'll delete from DB even if Stash fails)
  const syncService = getActiveSyncService();
  
  let stashDeleted = false;
  let stashError = null;

  // Try to delete from Stash first (but don't fail if this doesn't work)
  if (syncService) {
    try {
      await syncService.ensureConfigLoaded();
      
      const deleteMutation = `
        mutation PerformerDestroy($input: PerformerDestroyInput!) {
          performerDestroy(input: $input)
        }
      `;

      const variables = {
        input: {
          id: id
        }
      };

      console.log('   - Deleting from Stash with variables:', JSON.stringify(variables, null, 2));

      const data = await syncService.makeGraphQLRequest(deleteMutation, variables);

      console.log('   - GraphQL response data:', JSON.stringify(data, null, 2));

      if (data && data.performerDestroy) {
        stashDeleted = true;
        console.log('   - Successfully deleted from Stash');
      } else {
        stashError = 'Stash did not confirm deletion';
        console.warn('   - Stash deletion uncertain:', data);
      }

    } catch (error) {
      stashError = error.message;
      console.error('   - Failed to delete from Stash:', error.message);
      console.error('   - Will proceed with local DB deletion anyway');
    }
  } else {
    stashError = 'Sync service not initialized';
    console.warn('   - Sync service not available, will only delete from local DB');
  }

  // Always try to delete from local database, regardless of Stash result
  try {
    const deletedPerformer = await prisma.stashPerformer.delete({
      where: { id: id }
    });

    console.log('   - Deleted from local DB:', deletedPerformer.id, deletedPerformer.name);

    // Prepare response message
    let message = '';
    if (stashDeleted) {
      message = `Performer "${deletedPerformer.name}" deleted successfully from both Stash and local database`;
    } else if (stashError) {
      message = `Performer "${deletedPerformer.name}" deleted from local database. Stash deletion ${stashError ? 'failed: ' + stashError : 'could not be verified'}`;
    } else {
      message = `Performer "${deletedPerformer.name}" deleted from local database`;
    }

    sendSuccess(res, {
      performer: deletedPerformer,
      message: message,
      stashDeleted: stashDeleted,
      stashError: stashError
    });

  } catch (error) {
    console.error('❌ [Delete Performer] Error deleting from local DB:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    
    // Handle case where performer doesn't exist in local DB
    if (error.code === 'P2025') {
      return sendNotFound(res, 'Performer not found in local database');
    }
    
    return sendServerError(res, error.message || 'Failed to delete performer from local database');
  }
}));

// POST /api/stash/performers/:id/sync - Sync single performer from Stash
router.post('/performers/:id/sync', asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  console.log('🔄 [Sync Performer] Syncing performer from Stash:', id);
  
  // Initialize sync service if needed
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }
  
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }
  
  try {
    // Fetch performer data from Stash
    const performerQuery = `
      query FindPerformer($id: ID!) {
        findPerformer(id: $id) {
          id
          name
          disambiguation
          alias_list
          gender
          birthdate
          death_date
          country
          ethnicity
          hair_color
          eye_color
          height_cm
          weight
          penis_length
          circumcised
          fake_tits
          career_length
          tattoos
          piercings
          url
          twitter
          instagram
          urls
          image_path
          tags {
            id
            name
          }
          scene_count
        }
      }
    `;
    
    console.log('   - Fetching from Stash API...');
    const data = await syncService.makeGraphQLRequest(performerQuery, { id });
    
    if (!data || !data.findPerformer) {
      console.log('   - Performer not found in Stash');
      return sendNotFound(res, 'Performer not found in Stash');
    }
    
    const stashPerformer = data.findPerformer;
    console.log('   - Fetched performer:', stashPerformer.name);
    
    // Update performer in local database
    const updatedPerformer = await prisma.stashPerformer.update({
      where: { id: id },
      data: {
        name: stashPerformer.name,
        disambiguation: stashPerformer.disambiguation || null,
        alias: stashPerformer.alias_list?.join(', ') || null,
        gender: stashPerformer.gender || null,
        birthdate: stashPerformer.birthdate || null,
        death_date: stashPerformer.death_date || null,
        country: stashPerformer.country || null,
        ethnicity: stashPerformer.ethnicity || null,
        hair_color: stashPerformer.hair_color || null,
        eye_color: stashPerformer.eye_color || null,
        height: stashPerformer.height_cm ? `${stashPerformer.height_cm} cm` : null,
        weight: stashPerformer.weight ? `${stashPerformer.weight} kg` : null,
        penis_length: stashPerformer.penis_length ? `${stashPerformer.penis_length} cm` : null,
        circumcised: stashPerformer.circumcised || null,
        fake_tits: stashPerformer.fake_tits || null,
        career_length: stashPerformer.career_length || null,
        tattoos: stashPerformer.tattoos || null,
        piercings: stashPerformer.piercings || null,
        url: stashPerformer.url || null,
        twitter: stashPerformer.twitter || null,
        instagram: stashPerformer.instagram || null,
        image: stashPerformer.image_path || null
      }
    });
    
    console.log('   - Updated local database');
    
    // Sync tags (delete existing relationships and recreate)
    if (stashPerformer.tags && stashPerformer.tags.length > 0) {
      console.log(`   - Syncing ${stashPerformer.tags.length} tags...`);
      
      // Delete existing tag relationships
      await prisma.stashPerformerTag.deleteMany({
        where: { performerId: id }
      });
      
      // Create new tag relationships
      for (const tag of stashPerformer.tags) {
        // Ensure tag exists in database
        await prisma.stashTag.upsert({
          where: { id: tag.id },
          create: {
            id: tag.id,
            name: tag.name
          },
          update: {
            name: tag.name
          }
        });
        
        // Create relationship
        await prisma.stashPerformerTag.create({
          data: {
            performerId: id,
            tagId: tag.id
          }
        });
      }
      
      console.log('   - Tags synced');
    }
    
    // Fetch updated performer with relationships
    const finalPerformer = await prisma.stashPerformer.findUnique({
      where: { id: id },
      include: {
        tags: {
          include: {
            tag: true
          }
        }
      }
    });
    
    console.log('✅ [Sync Performer] Successfully synced:', finalPerformer.name);
    
    sendSuccess(res, {
      performer: finalPerformer,
      message: `Successfully synced "${finalPerformer.name}" from Stash`
    });
    
  } catch (error) {
    console.error('❌ [Sync Performer] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    
    if (error.code === 'P2025') {
      return sendNotFound(res, 'Performer not found in local database');
    }
    
    return sendServerError(res, error.message || 'Failed to sync performer from Stash');
  }
}));

// POST /api/stash/performers/merge - Merge multiple performers into one
router.post('/performers/merge', asyncHandler(async (req, res) => {
  const { mainPerformerId, mergePerformerIds } = req.body;
  
  console.log('🔄 [Merge Performers] Request received');
  console.log(`   - Main performer: ${mainPerformerId}`);
  console.log(`   - Merge performers: ${mergePerformerIds?.join(', ')}`);
  
  // Validate inputs
  validateRequiredFieldsDirect({ mainPerformerId, mergePerformerIds }, ['mainPerformerId', 'mergePerformerIds']);
  
  if (!Array.isArray(mergePerformerIds) || mergePerformerIds.length === 0) {
    return sendBadRequest(res, 'mergePerformerIds must be a non-empty array');
  }
  
  if (mergePerformerIds.includes(mainPerformerId)) {
    return sendBadRequest(res, 'Cannot merge a performer into itself');
  }
  
  // Initialize sync service if needed
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }
  
  const syncService = getActiveSyncService();
  
  // Create merge service instance with sync service
  const mergeService = new PerformerMergeService(prisma, syncService);
  
  // Perform the merge
  const result = await mergeService.mergePerformers(mainPerformerId, mergePerformerIds);
  
  if (result.success) {
    console.log('✅ [Merge Performers] Merge completed successfully');
    console.log(`   - Merged ${result.mergedCount} performer(s) into ${result.mainPerformer.name}`);
    console.log(`   - Transferred ${result.transferredScenes} scene(s)`);
    
    sendSuccess(res, {
      mainPerformer: result.mainPerformer,
      mergedCount: result.mergedCount,
      transferredScenes: result.transferredScenes,
      message: `Successfully merged ${result.mergedCount} performer(s) into "${result.mainPerformer.name}"`
    });
  } else {
    console.error('❌ [Merge Performers] Merge failed:', result.error);
    return sendServerError(res, result.error || 'Failed to merge performers');
  }
}));

// POST /api/stash/groups/create - Create a new group/movie in both Stash and local DB
router.post('/groups/create', asyncHandler(async (req, res) => {
  console.log('🎬 [Create Group] Request received');
  console.log('   - Body:', JSON.stringify(req.body, null, 2));
  
  const { 
    name, 
    aliases, 
    duration, 
    date, 
    rating, 
    director, 
    synopsis, 
    studioId,
    front_image,
    back_image,
    url,
    geviUrl,
    sceneId,
    sceneIndex
  } = req.body;

  // Validate required fields
  validateRequiredFieldsDirect(req.body, ['name']);

  console.log('🎬 [Create Group] Creating group:', name);

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Ensure sync service is available
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  try {
    // First, create group in Stash via GraphQL
    const createMutation = `
      mutation GroupCreate($input: GroupCreateInput!) {
        groupCreate(input: $input) {
          id
          name
          aliases
          duration
          date
          rating100
          director
          synopsis
          studio {
            id
            name
          }
          urls
          front_image_path
          back_image_path
        }
      }
    `;

    const variables = {
      input: {
        name: name,
        aliases: aliases || null,
        duration: duration ? parseInt(duration) : null,
        date: date || null,
        rating100: rating ? parseInt(rating) : null,
        director: director || null,
        synopsis: synopsis || null,
        studio_id: studioId || null,
        urls: url ? [url] : []
      }
    };

    console.log('   - Creating in Stash with variables:', JSON.stringify(variables, null, 2));

    const data = await syncService.makeGraphQLRequest(createMutation, variables);

    console.log('   - GraphQL response data:', JSON.stringify(data, null, 2));

    if (!data || !data.groupCreate) {
      console.error('   - Failed to create group in Stash. Response:', data);
      return sendServerError(res, 'Failed to create group in Stash - no data returned');
    }

    const stashGroup = data.groupCreate;
    console.log('   - Created in Stash:', stashGroup.id, stashGroup.name);

    // Now create in local database
    const localGroup = await prisma.stashGroup.create({
      data: {
        id: stashGroup.id, // Use Stash ID as primary key
        name: stashGroup.name,
        aliases: stashGroup.aliases || null,
        duration: stashGroup.duration || null,
        date: stashGroup.date || null,
        rating: stashGroup.rating100 || null,
        director: stashGroup.director || null,
        synopsis: stashGroup.synopsis || null,
        studioId: stashGroup.studio?.id || studioId || null,
        url: url || (stashGroup.urls && stashGroup.urls.length > 0 ? stashGroup.urls[0] : null),
        geviUrl: geviUrl || null, // Store GEVI URL
        frontImage: front_image || stashGroup.front_image_path || null,
        backImage: back_image || stashGroup.back_image_path || null,
        createdAt: new Date(),
        updatedAt: new Date()
      }
    });

    console.log('   - Created in local DB:', localGroup.id, localGroup.name);

    // Return group with studio info if available
    const groupWithStudio = await prisma.stashGroup.findUnique({
      where: { id: localGroup.id },
      include: {
        studio: true
      }
    });

    sendSuccess(res, {
      group: groupWithStudio,
      message: `Group "${name}" created successfully`
    });

  } catch (error) {
    console.error('❌ [Create Group] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    return sendServerError(res, error.message || 'Failed to create group');
  }
}));

// POST /api/stash/groups/:id/add-scene - Add a scene to an existing group/movie
router.post('/groups/:id/add-scene', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { sceneId, sceneIndex = 0 } = req.body;

  console.log(`\n=== ADD SCENE TO GROUP ===`);
  console.log(`Group ID: ${id}`);
  console.log(`Scene ID: ${sceneId}`);
  console.log(`Scene Index: ${sceneIndex}`);

  validateRequiredFieldsDirect(req.body, ['sceneId']);

  try {
    // First, verify the group exists
    const group = await prisma.stashGroup.findUnique({
      where: { id: id }
    });

    if (!group) {
      return sendBadRequest(res, `Group with ID ${id} not found`);
    }

    // Verify the scene exists
    const scene = await prisma.stashScene.findUnique({
      where: { id: sceneId }
    });

    if (!scene) {
      return sendBadRequest(res, `Scene with ID ${sceneId} not found`);
    }

    // Check if the relationship already exists
    const existingRelation = await prisma.stashGroupScene.findFirst({
      where: {
        groupId: id,
        sceneId: sceneId
      }
    });

    if (existingRelation) {
      return sendBadRequest(res, 'Scene is already linked to this group');
    }

    // Create the relationship in the database
    const groupScene = await prisma.stashGroupScene.create({
      data: {
        groupId: id,
        sceneId: sceneId,
        sceneIndex: parseInt(sceneIndex)
      }
    });

    console.log('✅ Scene linked to group in database');
    refreshGroupPerformersInBackground(prisma, [id]);

    // Also update in Stash via GraphQL if we have the IDs
    if (group.id && scene.id) {
      const syncService = getActiveSyncService();
      
      // In Stash, we update the SCENE with its movie assignments, not the group
      const mutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            title
            movies {
              movie { id name }
              scene_index
            }
          }
        }
      `;

      // Get all groups this scene is part of (including the one we just added)
      const sceneGroups = await prisma.stashGroupScene.findMany({
        where: { sceneId: sceneId },
        include: { group: true }
      });

      const moviesInput = sceneGroups.map(sg => ({
        movie_id: sg.groupId,
        scene_index: sg.sceneIndex
      }));

      const variables = {
        input: {
          id: scene.id,
          movies: moviesInput
        }
      };

      try {
        await syncService.makeGraphQLRequest(mutation, variables);
        console.log('✅ Scene updated with group assignment in Stash');
      } catch (stashError) {
        console.error('⚠️  Warning: Failed to update Stash, but database was updated:', stashError.message);
        // Continue anyway since database update succeeded
      }
    }

    sendSuccess(res, {
      groupScene,
      message: 'Scene linked to group successfully'
    });

  } catch (error) {
    console.error('❌ [Add Scene to Group] Error:', error);
    console.error('   - Error message:', error.message);
    console.error('   - Error stack:', error.stack);
    return sendServerError(res, error.message || 'Failed to add scene to group');
  }
}));

// DELETE /api/stash/groups/:groupId/scenes/:sceneId - Unlink a scene from a group
router.delete('/groups/:groupId/scenes/:sceneId', asyncHandler(async (req, res) => {
  const { groupId, sceneId } = req.params;

  console.log(`\n=== UNLINK SCENE FROM GROUP ===`);
  console.log(`Group ID: ${groupId}`);
  console.log(`Scene ID: ${sceneId}`);

  // Verify the group exists
  const group = await prisma.stashGroup.findUnique({
    where: { id: groupId }
  });

  if (!group) {
    return sendBadRequest(res, `Group with ID ${groupId} not found`);
  }

  // Verify the scene exists
  const scene = await prisma.stashScene.findUnique({
    where: { id: sceneId }
  });

  if (!scene) {
    return sendBadRequest(res, `Scene with ID ${sceneId} not found`);
  }

  // Check if the relationship exists
  const existingRelation = await prisma.stashGroupScene.findFirst({
    where: {
      groupId: groupId,
      sceneId: sceneId
    }
  });

  if (!existingRelation) {
    return sendBadRequest(res, 'Scene is not linked to this group');
  }

  // Delete the relationship from the database using compound key
  await prisma.stashGroupScene.delete({
    where: {
      groupId_sceneId: {
        groupId: groupId,
        sceneId: sceneId
      }
    }
  });

  console.log('✅ Scene unlinked from group in database');
  refreshGroupPerformersInBackground(prisma, [groupId]);

  // Also update in Stash via GraphQL if we have the IDs
  if (group.id && scene.id) {
    const syncService = getActiveSyncService();
    
    // In Stash, we update the SCENE with its movie assignments, not the group
    const mutation = `
      mutation SceneUpdate($input: SceneUpdateInput!) {
        sceneUpdate(input: $input) {
          id
          title
          movies {
            movie { id name }
            scene_index
          }
        }
      }
    `;

    // Get remaining groups this scene is part of (after deletion)
    const remainingGroups = await prisma.stashGroupScene.findMany({
      where: { sceneId: sceneId },
      include: { group: true }
    });

    const moviesInput = remainingGroups.map(sg => ({
      movie_id: sg.groupId,
      scene_index: sg.sceneIndex
    }));

    const variables = {
      input: {
        id: scene.id,
        movies: moviesInput
      }
    };

    try {
      await syncService.makeGraphQLRequest(mutation, variables);
      console.log('✅ Scene updated with remaining group assignments in Stash');
    } catch (stashError) {
      console.error('⚠️  Warning: Failed to update Stash, but database was updated:', stashError.message);
      // Continue anyway since database update succeeded
    }
  }

  sendSuccess(res, {
    message: 'Scene unlinked from group successfully'
  });
}));

// PATCH /api/stash/groups/:groupId/scenes/:sceneId/scene-number
router.patch('/groups/:groupId/scenes/:sceneId/scene-number', asyncHandler(async (req, res) => {
  const graphql = await getStashGraphqlOrNull();
  if (!graphql) {
    return res.status(503).json({ success: false, error: 'Stash is not configured or reachable' });
  }

  try {
    const relation = await updateSceneNumber({
      prisma,
      graphql,
      groupId: req.params.groupId,
      sceneId: req.params.sceneId,
      sceneNumber: req.body?.sceneNumber
    });
    sendSuccess(res, { sceneNumber: relation.sceneIndex }, 'Movie scene number updated');
  } catch (error) {
    if (error instanceof SceneNumberUpdateError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    throw error;
  }
}));

// POST /api/stash/groups/:id/apply-matched-scenes - Apply action codes from matched scenes after user acceptance
router.post('/groups/:id/apply-matched-scenes', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { matchedScenes, tagsToCreate } = req.body;

  console.log('🎬 [Apply Matched Scenes] Processing action codes for group:', id);
  console.log(`   - Received ${matchedScenes?.length || 0} matched scenes`);
  console.log(`   - Tags to create:`, tagsToCreate);

  validateRequiredFieldsDirect(req.body, ['matchedScenes']);

  if (!Array.isArray(matchedScenes) || matchedScenes.length === 0) {
    return sendBadRequest(res, 'matchedScenes must be a non-empty array');
  }

  const results = {
    totalScenes: matchedScenes.length,
    processedScenes: 0,
    totalPerformers: 0,
    appliedActionCodes: 0,
    importedPerformers: 0,
    createdPerformers: 0,
    addedSceneUrls: 0,
    createdTags: 0,
    errors: []
  };

  for (const match of matchedScenes) {
    if (!match.sceneId || !match.performers || !Array.isArray(match.performers)) {
      console.log(`   ⚠️  Skipping invalid match (sceneId: ${match.sceneId}, performers: ${match.performers?.length})`);
      continue;
    }

    console.log(`\n   🎭 Processing scene ${match.sceneId} with ${match.performers.length} performers`);
    
    // Apply scene number and tags from matched scene metadata
    try {
      // Update scene number in the group-scene pivot table
      if (match.sceneNumber) {
        await prisma.stashGroupScene.updateMany({
          where: {
            sceneId: match.sceneId,
            groupId: id
          },
          data: {
            sceneIndex: match.sceneNumber
          }
        });
        console.log(`      ✅ Updated scene number to ${match.sceneNumber}`);
      }
      
      // Get scene index (for tagsToCreate lookup)
      const sceneIndex = matchedScenes.indexOf(match);
      
      // Create tags if user checked them
      const tagsToCreateForScene = tagsToCreate?.[sceneIndex] || {};
      const tagNamesToCreate = Object.keys(tagsToCreateForScene).filter(name => tagsToCreateForScene[name]);
      
      if (tagNamesToCreate.length > 0) {
        console.log(`      🏷️  Creating ${tagNamesToCreate.length} new tags`);
        
        for (const tagName of tagNamesToCreate) {
          // Check if tag already exists
          let tag = await prisma.stashTag.findFirst({
            where: { name: tagName }
          });
          
          if (!tag) {
            // Create the tag
            tag = await prisma.stashTag.create({
              data: { name: tagName }
            });
            console.log(`      ✅ Created tag: ${tagName}`);
            results.createdTags++;
          }
          
          // Link tag to scene if not already linked
          const existingLink = await prisma.stashSceneTag.findFirst({
            where: {
              sceneId: match.sceneId,
              tagId: tag.id
            }
          });
          
          if (!existingLink) {
            await prisma.stashSceneTag.create({
              data: {
                sceneId: match.sceneId,
                tagId: tag.id
              }
            });
          }
        }
      }
      
      // Apply matched tags if provided
      if (match.matchedTags && Array.isArray(match.matchedTags) && match.matchedTags.length > 0) {
        console.log(`      🏷️  Applying ${match.matchedTags.length} matched tags`);
        
        // Get existing scene tags
        const existingTags = await prisma.stashSceneTag.findMany({
          where: { sceneId: match.sceneId }
        });
        const existingTagIds = new Set(existingTags.map(st => st.tagId));
        
        // Add new tags that don't already exist
        for (const tag of match.matchedTags) {
          if (!existingTagIds.has(tag.id)) {
            await prisma.stashSceneTag.create({
              data: {
                sceneId: match.sceneId,
                tagId: tag.id
              }
            });
          }
        }
        
        console.log(`      ✅ Applied ${match.matchedTags.length} tags`);
      }
    } catch (error) {
      console.error(`      ❌ Failed to update scene metadata:`, error.message);
      results.errors.push({ sceneId: match.sceneId, error: error.message });
    }

    // Add the GEVI scene's own page URL to the scene (app + Stash)
    if (match.episodeUrl) {
      try {
        if (!getActiveSyncService()) await initializeStashSyncService();
        const urlSyncService = getActiveSyncService();
        await urlSyncService?.ensureConfigLoaded?.();
        const added = await geviSceneImport.addSceneUrl({
          prisma,
          syncService: urlSyncService,
          sceneId: match.sceneId,
          url: match.episodeUrl
        });
        if (added) {
          results.addedSceneUrls++;
          console.log(`      🔗 Added GEVI scene URL: ${match.episodeUrl}`);
        }
      } catch (error) {
        console.error(`      ❌ Failed to add GEVI scene URL:`, error.message);
        results.errors.push({ sceneId: match.sceneId, error: `Adding GEVI scene URL failed: ${error.message}` });
      }
    }

    // Scenes that had no performers at scrape time get the GEVI performers attached first
    // (performers missing from the library are created in Stash)
    let importedPerformers = [];
    const resolvedChoices = Array.isArray(match.performerImports)
      ? geviSceneImport.resolvePerformerChoices(match.performerImports)
      : null;
    const performersToImport = resolvedChoices
      ? resolvedChoices.performersToImport
      : (Array.isArray(match.performersToImport) ? match.performersToImport : []);
    const performersToCreate = resolvedChoices
      ? resolvedChoices.performersToCreate
      : (Array.isArray(match.performersToCreate) ? match.performersToCreate : []);
    if (match.importPerformers && (performersToImport.length > 0 || performersToCreate.length > 0)) {
      try {
        if (!getActiveSyncService()) await initializeStashSyncService();
        const syncService = getActiveSyncService();
        if (!syncService) throw new Error('Stash sync service not initialized');
        await syncService.ensureConfigLoaded?.();
        importedPerformers = await geviSceneImport.importScenePerformers({
          prisma,
          syncService,
          sceneId: match.sceneId,
          performers: performersToImport,
          performersToCreate
        });
        const createdCount = importedPerformers.filter(p => p.created).length;
        results.importedPerformers += importedPerformers.length;
        results.createdPerformers += createdCount;
        console.log(`      ✅ Imported ${importedPerformers.length} performers (${createdCount} new): ${importedPerformers.map(p => p.name).join(', ')}`);
      } catch (error) {
        console.error(`      ❌ Failed to import performers:`, error.message);
        results.errors.push({ sceneId: match.sceneId, error: `Performer import failed: ${error.message}` });
      }
    }

    if (importedPerformers.length > 0) {
      const performersWithCodes = importedPerformers
        .filter(p => p.actionCode)
        .map(p => ({ id: p.id, name: p.name, actionCode: p.actionCode }));
      results.totalPerformers += importedPerformers.length;
      try {
        if (performersWithCodes.length > 0) {
          const tagResult = await actionCodeService.applyActionCodeTagsForPerformers(match.sceneId, performersWithCodes, prisma);
          results.appliedActionCodes += tagResult.totalApplied;
          if (tagResult.missingTags && tagResult.missingTags.length > 0) {
            results.errors.push({ sceneId: match.sceneId, missingTags: tagResult.missingTags });
          }
        }
        results.processedScenes++;
      } catch (error) {
        console.error(`      ❌ Failed to apply action code tags:`, error.message);
        results.errors.push({ sceneId: match.sceneId, error: error.message });
      }
      continue;
    }

    // Get scene with performers
    const dbScene = await prisma.stashScene.findUnique({
      where: { id: match.sceneId },
      include: {
        performers: {
          include: {
            performer: true
          }
        }
      }
    });

    if (!dbScene) {
      console.log(`   ⚠️  Scene ${match.sceneId} not found in database`);
      results.errors.push({ sceneId: match.sceneId, error: 'Scene not found' });
      continue;
    }

    // Build array of performers with IDs and action codes
    const performersWithCodes = [];

    for (const geviPerformer of match.performers) {
      const performerName = typeof geviPerformer === 'string' ? geviPerformer : geviPerformer.name;
      const actionCode = typeof geviPerformer === 'object' ? geviPerformer.actionCode : null;

      if (!actionCode) {
        console.log(`      ⚠️  No action code for performer: ${performerName}`);
        continue;
      }

      console.log(`      - Performer: ${performerName}, Action Code: ${actionCode}`);

      // Find matching performer in database scene with flexible matching
      // Remove parentheses and normalize for better matching
      const normalizedGevi = performerName
        .replace(/[()]/g, ' ')  // Replace parentheses with spaces
        .replace(/\s+/g, ' ')    // Collapse multiple spaces
        .trim()
        .toLowerCase();
      
      const geviParts = normalizedGevi.split(' ').filter(p => p.length > 0);
      
      const dbPerformer = dbScene.performers.find(sp => {
        const dbName = sp.performer.name.toLowerCase();
        const normalizedDb = dbName
          .replace(/[()]/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        const dbParts = normalizedDb.split(' ').filter(p => p.length > 0);
        
        // Exact match after normalization
        if (normalizedDb === normalizedGevi) {
          return true;
        }
        
        // Check if all GEVI name parts appear in DB name
        const allGeviPartsInDb = geviParts.every(part => 
          dbParts.some(dbPart => dbPart.includes(part) || part.includes(dbPart))
        );
        
        // Check if all DB name parts appear in GEVI name
        const allDbPartsInGevi = dbParts.every(part => 
          geviParts.some(geviPart => geviPart.includes(part) || part.includes(geviPart))
        );
        
        // Match if significant overlap (at least 2 parts match, or all parts of shorter name match)
        const matchingParts = geviParts.filter(part => 
          dbParts.some(dbPart => dbPart.includes(part) || part.includes(dbPart))
        ).length;
        
        const minParts = Math.min(geviParts.length, dbParts.length);
        const hasSignificantOverlap = matchingParts >= Math.min(2, minParts);
        
        return allGeviPartsInDb || allDbPartsInGevi || hasSignificantOverlap;
      });

      if (dbPerformer) {
        performersWithCodes.push({
          id: dbPerformer.performerId,
          name: dbPerformer.performer.name,
          actionCode: actionCode
        });
        results.totalPerformers++;
        console.log(`      ✅ Matched "${performerName}" to "${dbPerformer.performer.name}"`);
      } else {
        console.log(`      ⚠️  Could not find matching DB performer for: ${performerName}`);
        results.errors.push({ sceneId: match.sceneId, performer: performerName, error: 'Performer not found' });
      }
    }

    // Apply action code tags using the service
    if (performersWithCodes.length > 0) {
      try {
        const tagResult = await actionCodeService.applyActionCodeTagsForPerformers(
          match.sceneId,
          performersWithCodes,
          prisma
        );

        console.log(`      ✅ Applied ${tagResult.totalApplied} tags from ${performersWithCodes.length} action codes`);
        results.appliedActionCodes += tagResult.totalApplied;
        results.processedScenes++;

        if (tagResult.missingTags && tagResult.missingTags.length > 0) {
          console.warn(`      ⚠️  Warning: ${tagResult.missingTags.length} tags not found in database`);
          results.errors.push({ sceneId: match.sceneId, missingTags: tagResult.missingTags });
        }

        // Log details for each performer
        for (const result of tagResult.performerResults) {
          if (result.appliedTags.length > 0) {
            console.log(`      ✅ ${result.performerName}: ${result.appliedTags.join(', ')}`);
          }
          if (result.missingTags.length > 0) {
            console.log(`      ⚠️  ${result.performerName}: Missing tags - ${result.missingTags.join(', ')}`);
          }
        }
      } catch (error) {
        console.error(`      ❌ Failed to apply action code tags:`, error.message);
        results.errors.push({ sceneId: match.sceneId, error: error.message });
      }
    }
  }

  console.log(`\n✅ [Apply Matched Scenes] Complete:`);
  console.log(`   - Processed: ${results.processedScenes}/${results.totalScenes} scenes`);
  console.log(`   - Total performers: ${results.totalPerformers}`);
  console.log(`   - Applied action codes: ${results.appliedActionCodes}`);
  console.log(`   - Created tags: ${results.createdTags}`);
  console.log(`   - Errors: ${results.errors.length}`);

  refreshGroupPerformersInBackground(prisma, [req.params.id]);
  sendSuccess(res, {
    message: 'Action codes applied successfully',
    results
  });
}));

// POST /api/stash/groups/:id/search-gevi - Search GEVI for movies by group title
router.post('/groups/:id/search-gevi', asyncHandler(async (req, res) => {
  const { id } = req.params;

  console.log('🔍 [GEVI Movie Search] Searching for group:', id);

  // Get the group from database
  const group = await prisma.stashGroup.findUnique({
    where: { id },
    include: {
      studio: true
    }
  });

  if (!group) {
    return sendBadRequest(res, 'Group not found');
  }

  if (!group.name || !group.name.trim()) {
    return sendBadRequest(res, 'Group has no title to search');
  }

  console.log('   - Group title:', group.name);

  try {
    // Strip text within parentheses from title for better matching
    // This ignores extra info like year, studio, etc. that's often in parentheses
    const searchTitle = group.name.replace(/\([^)]*\)/g, '').trim();
    console.log('   - Search title (parentheses stripped):', searchTitle);
    
    // Search GEVI for movies matching the group title
    let movies = await geviScraper.searchMovie(searchTitle);

    // If no results and group has aliases, try searching with each alias
    if ((!movies || movies.length === 0) && group.aliases) {
      console.log('   - No results with primary title, trying aliases...');
      const aliases = group.aliases.split(',').map(a => a.trim()).filter(a => a.length > 0);
      
      for (const alias of aliases) {
        console.log(`   - Trying alias: "${alias}"`);
        movies = await geviScraper.searchMovie(alias);
        
        if (movies && movies.length > 0) {
          console.log(`   - ✓ Found ${movies.length} movies using alias "${alias}"`);
          break;
        }
      }
    }

    if (!movies || movies.length === 0) {
      console.log('   - No movies found');
      return sendSuccess(res, {
        group: {
          id: group.id,
          name: group.name
        },
        movies: []
      });
    }

    console.log(`   - Found ${movies.length} movies`);
    
    sendSuccess(res, {
      group: {
        id: group.id,
        name: group.name
      },
      movies: movies
    });

  } catch (error) {
    console.error('❌ Error searching GEVI:', error);
    return sendServerError(res, error.message || 'Failed to search GEVI');
  }
}));

// POST /api/stash/groups/:id/scrape-generic - Scrape movie using any registered scraper
router.post('/groups/:id/scrape-generic', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { url, scraperName } = req.body;
  
  console.log(`🔍 [Generic Movie Scrape] Starting scrape for group: ${id}`);
  console.log(`   - URL: ${url}`);
  console.log(`   - Scraper: ${scraperName || 'auto-detect'}`);
  
  // Validate URL provided
  if (!url || !url.trim()) {
    return sendBadRequest(res, 'URL is required');
  }
  
  // Fetch group data
  const group = await prisma.stashGroup.findUnique({
    where: { id }
  });
  
  if (!group) {
    return sendBadRequest(res, 'Group not found');
  }
  
  // Save the URL to the group immediately when scraping begins
  console.log(`   - Saving URL to group: ${url}`);
  await prisma.stashGroup.update({
    where: { id },
    data: { url }
  });
  console.log(`   - ✅ URL saved to group`);
  
  // Use global scraper registry
  const registry = await getScraperRegistry();
  
  // Get the appropriate scraper
  let scraper;
  if (scraperName) {
    // Find scraper by name
    scraper = registry.getAllScrapers().find(s => s.siteName === scraperName);
    if (!scraper) {
      return sendBadRequest(res, `Unknown scraper: ${scraperName}`);
    }
    if (!scraper.canHandle(url)) {
      return sendBadRequest(res, `Scraper "${scraperName}" cannot handle URL: ${url}`);
    }
  } else {
    // Auto-detect scraper from URL
    scraper = registry.getScraperForUrl(url);
    if (!scraper) {
      return sendBadRequest(res, 'No scraper available for this URL');
    }
  }
  
  console.log(`   - Using scraper: ${scraper.siteName}`);
  
  // Check if scraper supports movie scraping
  if (!scraper.scrapeMovie && !scraper.scrape) {
    return sendBadRequest(res, `Scraper "${scraper.siteName}" does not support movie scraping`);
  }
  
  // Fetch scenes linked to this group to get performers for matching
  const groupScenes = await prisma.stashGroupScene.findMany({
    where: { groupId: id },
    include: {
      scene: {
        include: {
          performers: {
            include: {
              performer: true
            }
          }
        }
      }
    }
  });
  
  console.log(`   - Found ${groupScenes.length} scenes linked to this group`);
  
  // Collect all unique performers from linked scenes
  const scenePerformers = [];
  if (groupScenes.length > 0) {
    const performerSet = new Set();
    groupScenes.forEach(gs => {
      gs.scene.performers.forEach(sp => {
        if (!performerSet.has(sp.performer.name)) {
          performerSet.add(sp.performer.name);
          scenePerformers.push({ name: sp.performer.name });
        }
      });
    });
    console.log(`   - Collected ${scenePerformers.length} unique performers from linked scenes`);
  }
  
  // Scrape the URL
  let scrapeResult;
  try {
    // Use scrapeMovie if available, otherwise fall back to scrape
    if (scraper.scrapeMovie) {
      scrapeResult = await scraper.scrapeMovie(url);
    } else {
      // Pass scene performers to scraper for matching
      scrapeResult = await scraper.scrape(url, scenePerformers);
    }
  } catch (error) {
    console.error(`❌ [Generic Movie Scrape] Scrape failed:`, error);
    return sendServerError(res, `Failed to scrape: ${error.message}`);
  }
  
  // Check if scrape was successful
  if (!scrapeResult || !scrapeResult.success) {
    const errorMsg = scrapeResult?.error || 'Unknown scrape error';
    console.error(`❌ [Generic Movie Scrape] Scrape unsuccessful:`, errorMsg);
    return sendServerError(res, errorMsg);
  }
  
  const metadata = scrapeResult.scraped;
  
  if (!metadata) {
    console.error(`❌ [Generic Movie Scrape] No metadata returned from scraper`);
    return sendServerError(res, 'No metadata returned from scraper');
  }
  
  console.log(`   - Scraped metadata:`, JSON.stringify(metadata, null, 2));
  
  // Match studio and tags against database
  let matchedStudio = null;
  let matchedTags = { matched: [], unmatched: [] };
  
  if (metadata.studio) {
    matchedStudio = await geviScraper.matchStudio(metadata.studio, prisma);
  }

  if (metadata.tags && metadata.tags.length > 0) {
    matchedTags = await geviScraper.matchTags(metadata.tags, prisma);
  }
  
  console.log(`   - Matched studio: ${matchedStudio ? matchedStudio.name : 'none'}`);
  console.log(`   - Matched tags: ${matchedTags.matched.length}`);
  console.log(`   - Unmatched tags:`, matchedTags.unmatched);
  
  // Match scenes if allScenes is provided (like GEVI movie scraping)
  let matchedScenes = [];
  if (metadata.allScenes && metadata.allScenes.length > 0 && groupScenes.length > 0) {
    console.log(`   - Attempting to match ${metadata.allScenes.length} scraped scenes with ${groupScenes.length} database scenes`);
    
    // Add groups array with sceneIndex to each scene for position matching
    const dbScenes = groupScenes.map(gs => ({
      ...gs.scene,
      groups: [{
        groupId: gs.groupId,
        sceneIndex: gs.sceneIndex
      }]
    }));
    
    console.log(`   - DB scenes with scene numbers:`, dbScenes.map(s => ({ 
      id: s.id, 
      title: s.title, 
      sceneIndex: s.groups[0].sceneIndex 
    })));
    
    matchedScenes = await geviScraper.matchMovieScenes(metadata.allScenes, dbScenes);
    
    console.log(`   - Matched ${matchedScenes.length} scenes`);
    
    // Match tags for each scene
    for (const scene of matchedScenes) {
      if (scene.tags && scene.tags.length > 0) {
        const sceneTags = await geviScraper.matchTags(scene.tags, prisma);
        scene.matchedTags = sceneTags.matched;
        scene.unmatchedTags = sceneTags.unmatched;
      } else {
        scene.matchedTags = [];
        scene.unmatchedTags = [];
      }
    }
  } else if (groupScenes.length > 0 && metadata.movies && metadata.movies.length > 0 && metadata.movies[0].sceneNumber) {
    // Single scene was matched by scraper (AEBN with specific scene)
    // Create a matched scene entry for the review modal
    console.log(`   - Single scene matched by scraper (scene number: ${metadata.movies[0].sceneNumber})`);
    
    const dbScene = groupScenes[0].scene; // Should only be one scene linked
    
    // Match tags for this scene
    let sceneMatchedTags = { matched: [], unmatched: [] };
    if (metadata.tags && metadata.tags.length > 0) {
      sceneMatchedTags = await geviScraper.matchTags(metadata.tags, prisma);
    }
    
    matchedScenes = [{
      sceneId: dbScene.id,
      sceneNumber: metadata.movies[0].sceneNumber,
      title: metadata.title,
      details: metadata.details,
      performers: metadata.performers,
      tags: metadata.tags,
      matchedTags: sceneMatchedTags.matched,
      unmatchedTags: sceneMatchedTags.unmatched,
      date: metadata.date,
      image: metadata.image,
      episodeUrl: metadata.movies[0].url,
      confidence: 100, // Direct match via performers
      updates: {
        title: metadata.title,
        details: metadata.details,
        performers: metadata.performers,
        tags: metadata.tags,
        date: metadata.date,
        image: metadata.image
      }
    }];
    
    console.log(`   - Created matched scene entry for scene ${dbScene.id}`);
  }
  
  // Image URL is used directly from scraper
  if (metadata.image) {
    console.log(`   - Image URL: ${metadata.image}`);
  }

  // Full scraped scene list with lengths, annotated with any local scene it matched
  const localScenesById = new Map(groupScenes.map(gs => [gs.scene.id, gs.scene]));
  const scrapedByNumber = new Map((metadata.allScenes || []).map(s => [s.sceneNumber, s]));
  matchedScenes.forEach(match => {
    const scraped = scrapedByNumber.get(match.sceneNumber);
    const local = localScenesById.get(match.sceneId);
    match.duration = scraped?.duration || null;
    match.durationSeconds = scraped?.durationSeconds || null;
    match.quality = scraped?.quality || null;
    match.dbSceneTitle = match.dbSceneTitle || local?.title || null;
    match.dbSceneDuration = local?.duration || null;
  });
  const sceneList = (metadata.allScenes || []).map(scene => {
    const match = matchedScenes.find(m => m.sceneNumber === scene.sceneNumber);
    return {
      sceneNumber: scene.sceneNumber,
      title: scene.title,
      duration: scene.duration || null,
      durationSeconds: scene.durationSeconds || null,
      quality: scene.quality || null,
      performers: scene.performers || [],
      image: scene.image || null,
      match: match ? {
        sceneId: match.sceneId,
        title: match.dbSceneTitle,
        duration: match.dbSceneDuration,
        method: match.matchMethod || null,
        confidence: match.confidence || null
      } : null
    };
  });
  
  // Return scraped data with matches
  sendSuccess(res, {
    scraped: metadata,
    matched: {
      studio: matchedStudio,
      tags: matchedTags.matched
    },
    unmatched: {
      studio: matchedStudio ? null : metadata.studio,
      tags: matchedTags.unmatched
    },
    matchedScenes: matchedScenes, // Include matched scenes like GEVI
    sceneList,
    source: scraper.siteName,
    sourceUrl: url
  });
}));

// PUT /api/stash/groups/:id - Update group with scraped GEVI metadata
router.put('/groups/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { name, date, duration, director, synopsis, studio, front_image, back_image, geviUrl, urls } = req.body;

  console.log('📝 [Group Update] Updating group:', id);
  console.log('   - URLs provided:', urls);

  // Initialize sync service if not already done
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Ensure sync service is available
  const syncService = getActiveSyncService();
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  // Get the group from database
  const group = await prisma.stashGroup.findUnique({
    where: { id }
  });

  if (!group) {
    return sendBadRequest(res, 'Group not found');
  }

  try {
    // Prepare update data for Stash GraphQL
    const updateInput = {
      id: id,
    };

    if (name) updateInput.name = name;
    if (date) updateInput.date = date;
    if (duration) updateInput.duration = parseInt(duration, 10);
    if (director) updateInput.director = director;
    if (synopsis) updateInput.synopsis = synopsis;
    if (front_image) updateInput.front_image = front_image;
    if (back_image) updateInput.back_image = back_image;
    
    // Handle URLs - append to existing URLs
    if (urls && Array.isArray(urls) && urls.length > 0) {
      // Fetch existing URLs from Stash
      const fetchQuery = `
        query FindMovie($id: ID!) {
          findMovie(id: $id) {
            id
            urls
          }
        }
      `;
      
      const currentData = await syncService.makeGraphQLRequest(fetchQuery, { id });
      const existingUrls = currentData?.findMovie?.urls || [];
      
      console.log(`   - Existing URLs in Stash: ${existingUrls.length}`);
      console.log(`   - New URLs to add: ${urls.length}`);
      
      // Merge URLs, removing duplicates
      const allUrls = [...existingUrls];
      for (const newUrl of urls) {
        if (newUrl && !allUrls.includes(newUrl)) {
          allUrls.push(newUrl);
        }
      }
      
      updateInput.urls = allUrls;
      console.log(`   - Total URLs after merge: ${allUrls.length}`);
    }

    // Handle studio
    if (studio) {
      const studioName = typeof studio === 'string' ? studio : studio.name;
      if (studioName && studioName.trim()) {
        // Find or create studio in Stash
        const existingStudio = await prisma.stashStudio.findFirst({
          where: { name: studioName }
        });

        if (existingStudio) {
          updateInput.studio_id = existingStudio.id;
        } else {
          // Create new studio in Stash
        const createStudioMutation = `
          mutation StudioCreate($input: StudioCreateInput!) {
            studioCreate(input: $input) {
              id
              name
            }
          }
        `;

        try {
          const studioData = await syncService.makeGraphQLRequest(createStudioMutation, {
            input: { name: studioName }
          });

          if (studioData && studioData.studioCreate) {
            const newStudio = studioData.studioCreate;
            updateInput.studio_id = newStudio.id;
            
            // Save to local database
            await prisma.stashStudio.upsert({
              where: { id: newStudio.id },
              update: { name: newStudio.name },
              create: { id: newStudio.id, name: newStudio.name }
            });
          }
        } catch (studioError) {
          // Studio might already exist - search for it in local database
          console.warn(`   - ⚠️  Studio creation failed (likely already exists): ${studioError.message}`);
          
          const existingStudio = await prisma.stashStudio.findFirst({
            where: { name: studioName }
          });
          
          if (existingStudio) {
            console.log(`   - ✅ Found existing studio in local database: ${existingStudio.name} (ID: ${existingStudio.id})`);
            updateInput.studio_id = existingStudio.id;
          } else {
            console.warn(`   - ⚠️  Studio not found in local database either, continuing without studio`);
            // Continue without studio
          }
        }
        }
      }
    }

    // Update group in Stash via GraphQL
    const updateMutation = `
      mutation MovieUpdate($input: MovieUpdateInput!) {
        movieUpdate(input: $input) {
          id
          name
          date
          duration
          director
          synopsis
          urls
          front_image_path
          back_image_path
          studio {
            id
            name
          }
        }
      }
    `;

    const stashData = await syncService.makeGraphQLRequest(updateMutation, {
      input: updateInput
    });

    if (!stashData || !stashData.movieUpdate) {
      console.error('❌ Failed to update group in Stash. Response:', stashData);
      return sendServerError(res, 'Failed to update group in Stash');
    }

    const updatedMovie = stashData.movieUpdate;

    // Update local database
    const dbUpdateData = {};
    if (name) dbUpdateData.name = name;
    if (date) dbUpdateData.date = date;
    if (duration) dbUpdateData.duration = parseInt(duration, 10);
    if (director) dbUpdateData.director = director;
    if (synopsis) dbUpdateData.synopsis = synopsis;
    if (front_image) dbUpdateData.frontImage = front_image;
    if (back_image) dbUpdateData.backImage = back_image;
    if (geviUrl) dbUpdateData.geviUrl = geviUrl;
    
    // Handle studio as relation
    if (updatedMovie.studio) {
      dbUpdateData.studio = {
        connect: { id: updatedMovie.studio.id }
      };
    }
    
    // Save URLs as JSON string in local database (use 'url' field)
    if (updatedMovie.urls && updatedMovie.urls.length > 0) {
      dbUpdateData.url = JSON.stringify(updatedMovie.urls);
      console.log(`   - Saved ${updatedMovie.urls.length} URLs to local database`);
    } else if (urls && Array.isArray(urls) && urls.length === 0) {
      // Empty array was sent - preserve existing URL (don't overwrite)
      console.log(`   - Empty URLs array provided, preserving existing URL`);
      // Don't update the url field
    }

    const updatedGroup = await prisma.stashGroup.update({
      where: { id },
      data: dbUpdateData,
      include: {
        studio: true
      }
    });

    console.log('✅ Group updated successfully:', updatedGroup.name);

    sendSuccess(res, {
      group: updatedGroup,
      stashMovie: updatedMovie
    });

  } catch (error) {
    console.error('❌ Error updating group:', error);
    return sendServerError(res, error.message || 'Failed to update group');
  }
}));

// PATCH /api/stash/groups/:id - Edit group fields in Stash (groupUpdate), then mirror locally.
// Unlike PUT (scrape merge), present-but-blank fields are cleared and urls/tagIds replace the lists.
router.patch('/groups/:id', asyncHandler(async (req, res) => {
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }
  const syncService = getActiveSyncService();
  if (!syncService) {
    return sendServerError(res, 'Stash sync service not initialized');
  }
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  try {
    await editStashGroup({
      prisma,
      graphql: (query, variables) => syncService.makeGraphQLRequest(query, variables),
      id: req.params.id,
      body: req.body || {}
    });
  } catch (error) {
    if (error instanceof GroupEditError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    console.error('❌ Error editing group in Stash:', error);
    return sendServerError(res, `Failed to update group in Stash: ${error.message}`);
  }

  const group = await prisma.stashGroup.findUnique({
    where: { id: req.params.id },
    include: { studio: true, tags: { include: { tag: true } } }
  });
  sendSuccess(res, group, 'Group updated in Stash');
}));

// Stash GraphQL for best-effort mirroring; null when Stash isn't configured/reachable.
async function getStashGraphqlOrNull() {
  try {
    if (!stashSyncService && !stashSyncServiceOptimized) {
      await initializeStashSyncService();
    }
    const syncService = getActiveSyncService();
    if (!syncService) return null;
    await syncService.ensureConfigLoaded();
    return (query, variables) => syncService.makeGraphQLRequest(query, variables);
  } catch (error) {
    console.warn('⚠️ Stash GraphQL unavailable:', error.message);
    return null;
  }
}

// Performers kept on a group after their scenes leave it are mirrored to Stash so they survive a resync
setGroupPerformerGraphqlProvider(getStashGraphqlOrNull);
router.use('/library', require('./stash/imageLibrary')(getStashGraphqlOrNull, prisma));

const groupPerformerList = (groupId) => prisma.stashGroupPerformer.findMany({
  where: { groupId },
  include: { performer: { select: { id: true, name: true, image: true, gender: true } } },
  orderBy: { performer: { name: 'asc' } }
});

// POST /api/stash/groups/:id/performers { performerIds } - Manually attach performers to a group
router.post('/groups/:id/performers', asyncHandler(async (req, res) => {
  const graphql = await getStashGraphqlOrNull();
  let result;
  try {
    result = await addManualGroupPerformers(prisma, req.params.id, req.body?.performerIds, graphql);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, error: error.message });
    throw error;
  }
  sendSuccess(res, { performers: await groupPerformerList(req.params.id), mirroredToStash: result.mirrored });
}));

// DELETE /api/stash/groups/:id/performers/:performerId - Detach a manually attached performer
router.delete('/groups/:id/performers/:performerId', asyncHandler(async (req, res) => {
  const graphql = await getStashGraphqlOrNull();
  let result;
  try {
    result = await removeGroupPerformer(prisma, req.params.id, req.params.performerId, graphql);
  } catch (error) {
    if (error.status) return res.status(error.status).json({ success: false, error: error.message });
    throw error;
  }
  sendSuccess(res, {
    performers: await groupPerformerList(req.params.id),
    mirroredToStash: result.mirrored,
    remaining: result.remaining
  });
}));

// POST /api/stash/group-performers/reconcile - Re-derive scene performers for all groups and restore manual ones from Stash
router.post('/group-performers/reconcile', asyncHandler(async (req, res) => {
  const graphql = await getStashGraphqlOrNull();
  sendSuccess(res, await reconcileAllGroupPerformers(prisma, graphql));
}));

// ---------------------------------------------------------------------------
// Group scene splitting (full movie -> one scene per AEBN scene length)
// ---------------------------------------------------------------------------

const splitBlackFrameStore = new (require('../services/stashBlackFrameStore').BlackFrameStore)();

const splitDeps = async () => ({
  prisma,
  graphql: await getStashGraphqlOrNull(),
  geviScraper,
  actionCodeService,
  blackFrameStore: splitBlackFrameStore,
  ffmpegPath: require('../config/ffmpegConfig').ffmpegPath || 'ffmpeg',
  ffprobePath: require('../config/ffmpegConfig').ffprobePath || 'ffprobe',
  scrapeAebn: async (url) => {
    const registry = await getScraperRegistry();
    const aebn = registry.getAllScrapers().find(s => s.siteName === 'AEBN') || new (require('../services/scrapers/AebnScraper'))();
    return aebn.scrape(url, []);
  }
});

const sendSplitError = (res, error) => {
  if (error instanceof groupSceneSplit.SplitError) {
    return res.status(error.status).json({ success: false, error: error.message, code: error.code });
  }
  throw error;
};

// POST /api/stash/groups/:id/split/preview { sceneId, aebnUrl?, geviUrl?, offset? } - Cut points + per-scene metadata
router.post('/groups/:id/split/preview', asyncHandler(async (req, res) => {
  try {
    const plan = await groupSceneSplit.buildSplitPlan(await splitDeps(), {
      groupId: req.params.id,
      sceneId: String(req.body?.sceneId || ''),
      aebnUrl: req.body?.aebnUrl || null,
      geviUrl: req.body?.geviUrl || null,
      offset: Number(req.body?.offset) || 0
    });
    sendSuccess(res, plan);
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// POST /api/stash/groups/:id/split { sceneId, segments, studioId?, originalAction?, forceTranscode? } - Start a split job
router.post('/groups/:id/split', asyncHandler(async (req, res) => {
  try {
    const job = await groupSceneSplit.startSplitJob(await splitDeps(), req.params.id, req.body || {});
    sendSuccess(res, groupSceneSplit.getJob(job.id));
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// POST /api/stash/groups/:id/split/convert { sceneId } - Convert a non-MP4-compatible clip to MP4 before splitting
router.post('/groups/:id/split/convert', asyncHandler(async (req, res) => {
  try {
    sendSuccess(res, await groupSceneSplit.startConversion(await splitDeps(), req.params.id, req.body || {}));
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// GET /api/stash/groups/:id/split/convert/:sceneId - Conversion progress
router.get('/groups/:id/split/convert/:sceneId', asyncHandler(async (req, res) => {
  try {
    const conversion = await groupSceneSplit.getConversion(await splitDeps(), req.params.id, req.params.sceneId);
    if (!conversion) return sendNotFound(res, 'Conversion not found');
    sendSuccess(res, conversion);
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// POST /api/stash/groups/:id/split/convert/:sceneId/cancel - Stop a conversion or delete the converted file
router.post('/groups/:id/split/convert/:sceneId/cancel', asyncHandler(async (req, res) => {
  try {
    sendSuccess(res, groupSceneSplit.cancelConversion(req.params.sceneId));
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// GET /api/stash/groups/:id/split/convert/:sceneId/video - Stream the converted MP4 (Range requests) for the preview
router.get('/groups/:id/split/convert/:sceneId/video', asyncHandler(async (req, res) => {
  let filePath;
  try {
    filePath = await groupSceneSplit.getConvertedFile(await splitDeps(), req.params.id, req.params.sceneId);
  } catch (error) {
    return sendSplitError(res, error);
  }
  if (!filePath) return sendNotFound(res, 'Converted file not found');
  res.type('video/mp4');
  res.sendFile(filePath, { dotfiles: 'allow', acceptRanges: true, cacheControl: false }, (err) => {
    // Seeking aborts in-flight range requests; only report errors nothing has been sent for
    if (err && !res.headersSent) sendNotFound(res, 'Converted file could not be read');
  });
}));

// POST /api/stash/groups/:id/split/black-frames { sceneId, cuts?, window?, fullScan? } - Start a blackdetect scan for cut suggestions
router.post('/groups/:id/split/black-frames', asyncHandler(async (req, res) => {
  try {
    sendSuccess(res, await groupSceneSplit.startBlackScan(await splitDeps(), req.params.id, req.body || {}));
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// GET /api/stash/group-split-black-scans/:scanId - Black-frame scan progress and intervals
router.get('/group-split-black-scans/:scanId', asyncHandler(async (req, res) => {
  const scan = groupSceneSplit.getBlackScan(req.params.scanId);
  if (!scan) return sendNotFound(res, 'Black-frame scan not found');
  sendSuccess(res, scan);
}));

// POST /api/stash/group-split-black-scans/:scanId/cancel
router.post('/group-split-black-scans/:scanId/cancel', asyncHandler(async (req, res) => {
  try {
    sendSuccess(res, groupSceneSplit.cancelBlackScan(req.params.scanId));
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// GET /api/stash/groups/:id/black-frames?sceneIds=1,2 - The group's running clip scan plus stored results per scene
router.get('/groups/:id/black-frames', asyncHandler(async (req, res) => {
  const sceneIds = String(req.query.sceneIds || '').split(',').map(s => s.trim()).filter(Boolean);
  sendSuccess(res, await groupSceneSplit.getGroupBlackFrames({ blackFrameStore: splitBlackFrameStore }, req.params.id, sceneIds));
}));

// GET /api/stash/groups/:id/split-jobs - Recent split jobs for a group (in-memory, newest first)
router.get('/groups/:id/split-jobs', asyncHandler(async (req, res) => {
  sendSuccess(res, groupSceneSplit.listJobs(req.params.id));
}));

// GET /api/stash/group-split-jobs/:jobId - Split job progress
router.get('/group-split-jobs/:jobId', asyncHandler(async (req, res) => {
  const job = groupSceneSplit.getJob(req.params.jobId);
  if (!job) return sendNotFound(res, 'Split job not found');
  sendSuccess(res, job);
}));

// POST /api/stash/group-split-jobs/:jobId/cancel - Cancel while files are still being cut
router.post('/group-split-jobs/:jobId/cancel', asyncHandler(async (req, res) => {
  try {
    sendSuccess(res, groupSceneSplit.cancelJob(req.params.jobId));
  } catch (error) {
    return sendSplitError(res, error);
  }
}));

// GET /api/stash/group-edit/lookup?type=studio|tag|performer&q= - Lightweight id/name search for the group editor
router.get('/group-edit/lookup', asyncHandler(async (req, res) => {
  const type = ['studio', 'performer'].includes(req.query.type) ? req.query.type : 'tag';
  const query = String(req.query.q || '').trim().toLowerCase();
  const limit = Math.min(parseInt(req.query.limit, 10) || 20, 50);

  const rows = type === 'studio'
    ? await prisma.stashStudio.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } })
    : type === 'performer'
      ? await prisma.stashPerformer.findMany({ select: { id: true, name: true, disambiguation: true }, orderBy: { name: 'asc' } })
      : await prisma.stashTag.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } });

  // Filtered in JS so matching is case-insensitive on both SQLite and PostgreSQL
  const matches = query
    ? rows
      .filter(row => row.name.toLowerCase().includes(query))
      .sort((a, b) => Number(!a.name.toLowerCase().startsWith(query)) - Number(!b.name.toLowerCase().startsWith(query)))
    : rows;
  sendSuccess(res, matches.slice(0, limit));
}));

// POST /api/stash/groups/merge - Merge multiple groups into one
router.post('/groups/merge', asyncHandler(async (req, res) => {
  const { primaryGroupId, mergeGroupIds, mergedData = {} } = req.body;
  try {
    validateGroupMerge(primaryGroupId, mergeGroupIds);
    if (!getActiveSyncService()) {
      await initializeStashSyncService();
    }
    const syncService = getActiveSyncService();
    if (!syncService) return sendServerError(res, 'Stash sync service not initialized');
    await syncService.ensureConfigLoaded();
    const result = await mergeStashGroups({
      prisma,
      graphql: (query, variables) => syncService.makeGraphQLRequest(query, variables),
      primaryGroupId,
      mergeGroupIds,
      mergedData
    });
    sendSuccess(res, {
      ...result,
      message: `Successfully merged ${result.mergedCount} movie(s) into the primary movie`
    });
  } catch (error) {
    console.error('Error merging movies:', error);
    if (error instanceof GroupEditError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    return sendServerError(res, error.message || 'Failed to merge groups');
  }
}));

// DELETE /api/stash/groups/:id - Delete group from both Stash and local database
router.delete('/groups/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  console.log('🗑️  [Delete Group] Starting deletion for group:', id);

  // Initialize sync service if needed
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  // Get sync service
  const syncService = getActiveSyncService();
  
  if (!syncService) {
    console.error('   - Sync service not initialized');
    return sendServerError(res, 'Stash sync service not initialized');
  }

  // Ensure Stash URL is configured
  try {
    await syncService.ensureConfigLoaded();
  } catch (error) {
    console.error('   - Stash not configured:', error.message);
    return sendServerError(res, 'Stash server not configured. Please configure in Settings.');
  }

  // Get the group from database to verify it exists
  const group = await prisma.stashGroup.findUnique({
    where: { id },
    include: {
      scenes: true
    }
  });

  if (!group) {
    return sendBadRequest(res, 'Group not found');
  }

  console.log(`   - Found group: ${group.name}`);
  console.log(`   - Group has ${group.scenes.length} scene(s) linked`);

  try {
    // Delete from Stash first via GraphQL
    const deleteMutation = `
      mutation GroupDestroy($input: GroupDestroyInput!) {
        groupDestroy(input: $input)
      }
    `;

    const variables = {
      input: {
        id: id
      }
    };

    console.log(`   - Deleting group from Stash...`);
    console.log(`   - GraphQL Variables:`, JSON.stringify(variables, null, 2));
    
    let stashResult;
    try {
      stashResult = await syncService.makeGraphQLRequest(deleteMutation, variables);
      console.log(`   - GraphQL Response:`, JSON.stringify(stashResult, null, 2));
    } catch (graphqlError) {
      console.error(`   - ❌ GraphQL Error:`, graphqlError);
      // If group doesn't exist in Stash, continue with local deletion
      if (graphqlError.message && graphqlError.message.includes('not found')) {
        console.warn(`   - ⚠️  Group not found in Stash (may have been deleted manually), continuing with local deletion...`);
        stashResult = { groupDestroy: true }; // Proceed with local deletion
      } else {
        throw graphqlError; // Re-throw other errors
      }
    }
    
    if (!stashResult || stashResult.groupDestroy === false) {
      console.error(`   - ⚠️  Failed to delete from Stash:`, stashResult);
      return sendServerError(res, 'Failed to delete group from Stash');
    }

    console.log(`   - ✅ Deleted group from Stash (or already deleted)`);

    // Delete from local database
    // First delete related records (cascade should handle this, but being explicit)
    await prisma.stashGroupScene.deleteMany({
      where: { groupId: id }
    });

    console.log(`   - Deleted ${group.scenes.length} scene link(s) from local database`);

    // Delete the group itself
    await prisma.stashGroup.delete({
      where: { id }
    });

    console.log(`   - ✅ Deleted group from local database`);

    sendSuccess(res, {
      message: `Group "${group.name}" deleted successfully from both Stash and local database`
    });

  } catch (error) {
    console.error('❌ Error deleting group:', error);
    console.error('   - Error stack:', error.stack);
    return sendServerError(res, error.message || 'Failed to delete group');
  }
}));

// Try a performer's primary name then each alias until GEVI returns results.
async function searchGeviPerformerWithAliases(performer) {
  const namesToTry = [performer.name];
  if (performer.alias) {
    const aliases = performer.alias.split(',').map((a) => a.trim()).filter(Boolean);
    namesToTry.push(...aliases);
  }
  for (const name of namesToTry) {
    if (!name) continue;
    const results = await geviScraper.searchPerformer(name);
    if (results && results.length > 0) {
      if (name !== performer.name) {
        console.log(`   ✅ [GEVI] Found performer results using alias: "${name}"`);
      }
      return results;
    }
  }
  return [];
}

async function searchGeviMoviesForScene(sceneWithPerformers) {
  const allPerformers = (sceneWithPerformers?.performers || [])
    .map((entry) => entry?.performer || entry || {})
    .filter(Boolean);

  if (!allPerformers.length) {
    return { movies: [], firstPerformer: null, secondPerformer: null, allPerformers: [] };
  }

  const hasPunctuation = (name) => /['".,;:!?\-()[\]{}]/.test(name);
  const firstPerformer = allPerformers.find((performer) => !hasPunctuation(performer.name)) || allPerformers[0];

  let firstPerformerResults = [];
  try {
    firstPerformerResults = await searchGeviPerformerWithAliases(firstPerformer);
  } catch (error) {
    console.warn('⚠️ [Scrape All] GEVI movie search failed to find performer matches:', error.message);
    return {
      movies: [],
      firstPerformer: firstPerformer.name,
      secondPerformer: allPerformers[1]?.name || null,
      allPerformers: allPerformers.map((performer) => performer.name)
    };
  }

  if (!firstPerformerResults || firstPerformerResults.length === 0) {
    return {
      movies: [],
      firstPerformer: firstPerformer.name,
      secondPerformer: allPerformers[1]?.name || null,
      allPerformers: allPerformers.map((performer) => performer.name)
    };
  }

  const allMoviesMap = new Map();

  for (let matchIdx = 0; matchIdx < firstPerformerResults.length; matchIdx++) {
    const performerPage = firstPerformerResults[matchIdx];
    console.log(`\n   - [Movie Match ${matchIdx + 1}/${firstPerformerResults.length}] Using performer: ${performerPage.name} (${performerPage.url})`);

    let browser = null;
    try {
      const puppeteer = require('puppeteer');
      browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });

      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
      await page.goto('https://gayeroticvideoindex.com', { waitUntil: 'networkidle2', timeout: 30000 });

      try {
        const enterButtonClicked = await page.evaluate(() => {
          const buttons = Array.from(document.querySelectorAll('button, a, input[type="submit"]'));
          const enterButton = buttons.find((element) => 
            element.textContent?.trim().toLowerCase() === 'enter' ||
            element.value?.toLowerCase() === 'enter'
          );

          if (enterButton) {
            enterButton.click();
            return true;
          }

          return false;
        });

        if (enterButtonClicked) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
        }
      } catch (error) {
        console.log(`   - ℹ️  Enter button not required or already dismissed:`, error.message);
      }

      await page.goto(performerPage.url, { waitUntil: 'networkidle2', timeout: 30000 });
      await new Promise((resolve) => setTimeout(resolve, 2000));

      const moviesTabClicked = await page.evaluate(() => {
        const selectors = [
          'button[sectionid="movies"]',
          'button[data-sectionid="movies"]',
          '[sectionid="movies"]',
          'a[href="#movies"]',
          'a[href="#moviesDT"]',
          'button:contains("Movies")'
        ];

        for (const selector of selectors) {
          try {
            const element = document.querySelector(selector);
            if (element) {
              element.click();
              return true;
            }
          } catch (e) {}
        }

        const buttons = Array.from(document.querySelectorAll('button, a'));
        const moviesButton = buttons.find((element) => 
          element.textContent?.trim().toLowerCase() === 'movies' ||
          element.getAttribute('sectionid') === 'movies'
        );

        if (moviesButton) {
          moviesButton.click();
          return true;
        }

        return false;
      });

      if (!moviesTabClicked) {
        console.log(`   - ⚠️  Could not find Movies tab, page may already be showing movies`);
      }

      await new Promise((resolve) => setTimeout(resolve, 2000));

      const otherPerformers = allPerformers.filter((performer) => performer.id !== firstPerformer.id);
      const moviesByPerformer = new Map();

      for (let i = 0; i < otherPerformers.length; i++) {
        const performer = otherPerformers[i];
        console.log(`   - [${i + 1}/${otherPerformers.length}] Searching for: ${performer.name}`);

        await page.evaluate(() => {
          const searchBox = document.querySelector('#moviesDT_filter input[type="search"]');
          if (searchBox) {
            searchBox.value = '';
            searchBox.dispatchEvent(new Event('input', { bubbles: true }));
          }
        });

        await new Promise((resolve) => setTimeout(resolve, 500));
        await page.waitForSelector('#moviesDT_filter input[type="search"]', { timeout: 10000 });
        await page.type('#moviesDT_filter input[type="search"]', performer.name);
        await page.keyboard.press('Enter');
        await new Promise((resolve) => setTimeout(resolve, 3000));

        const performerMovies = await page.evaluate(() => {
          const results = [];
          const rows = document.querySelectorAll('#moviesDT tbody tr');

          rows.forEach((row) => {
            const cells = row.querySelectorAll('td');
            const firstCell = cells[0];
            if (firstCell && firstCell.classList.contains('dataTables_empty')) {
              return;
            }

            let foundLink = null;
            let foundTitle = null;

            for (let i = 0; i < cells.length; i++) {
              const link = cells[i].querySelector('a[href*="video/"]');
              if (link) {
                const href = link.getAttribute('href');
                if (href && !href.includes('company/') && !href.includes('performer/')) {
                  foundLink = link;
                  foundTitle = link.textContent.trim();
                  break;
                }
              }
            }

            if (foundLink && foundTitle) {
              let url = foundLink.getAttribute('href');
              if (url && !url.startsWith('http')) {
                url = 'https://gayeroticvideoindex.com/' + (url.startsWith('/') ? url.substring(1) : url);
              }

              if (url) {
                results.push({ title: foundTitle, url });
              }
            }
          });

          return results;
        });

        performerMovies.forEach((movie) => {
          if (!moviesByPerformer.has(movie.url)) {
            moviesByPerformer.set(movie.url, {
              title: movie.title,
              url: movie.url,
              matchedPerformers: [],
              foundVia: performerPage.name
            });
          }
          moviesByPerformer.get(movie.url).matchedPerformers.push(performer.name);
        });
      }

      moviesByPerformer.forEach((movieData, url) => {
        if (!allMoviesMap.has(url)) {
          allMoviesMap.set(url, movieData);
        } else {
          const existing = allMoviesMap.get(url);
          movieData.matchedPerformers.forEach((performerName) => {
            if (!existing.matchedPerformers.includes(performerName)) {
              existing.matchedPerformers.push(performerName);
            }
          });
        }
      });
    } catch (error) {
      console.error(`   - ❌ Error searching with ${performerPage.name}:`, error.message);
    } finally {
      if (browser) {
        try {
          await browser.close();
        } catch (closeError) {
          console.error('Error closing browser:', closeError.message);
        }
      }
    }
  }

  const movies = Array.from(allMoviesMap.values()).sort((a, b) => b.matchedPerformers.length - a.matchedPerformers.length);

  for (const movie of movies) {
    let existingMovie = await prisma.stashGroup.findFirst({ where: { geviUrl: movie.url } });

    if (!existingMovie) {
      const titleBeforeColon = movie.title.split(':')[0].trim();
      const titleBeforeParentheses = titleBeforeColon.split('(')[0].trim();
      const cleanTitle = titleBeforeParentheses.toLowerCase().replace(/\s+/g, ' ').trim();

      const allMovies = await prisma.stashGroup.findMany({ select: { id: true, name: true, geviUrl: true } });
      existingMovie = allMovies.find((candidate) => {
        const dbTitleBeforeColon = candidate.name.split(':')[0].trim();
        const dbTitleBeforeParentheses = dbTitleBeforeColon.split('(')[0].trim();
        const cleanDbTitle = dbTitleBeforeParentheses.toLowerCase().replace(/\s+/g, ' ').trim();
        return cleanDbTitle === cleanTitle;
      });
    }

    if (existingMovie) {
      movie.existingMovieId = existingMovie.id;
      movie.existingMovieName = existingMovie.name;
    }
  }

  return {
    movies,
    firstPerformer: firstPerformerResults[0]?.name || firstPerformer.name,
    secondPerformer: allPerformers[1]?.name || null,
    allPerformers: allPerformers.map((performer) => performer.name)
  };
}

// POST /api/stash/scenes/:id/scrape-all - Kick off the multi-source scrape workflow
router.post('/scenes/:id/scrape-all', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const scene = await prisma.stashScene.findUnique({
    where: { id },
    select: { id: true, title: true }
  });

  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }

  await initializeStashSyncService();

  if (!stashSyncService) {
    return sendServerError(res, 'Stash sync service is not available');
  }

  let stashBoxes = [];
  try {
    const stashBoxConfig = await stashSyncService.getConfiguration();
    stashBoxes = stashBoxConfig?.stashBoxes || [];
  } catch (error) {
    console.warn('⚠️ Failed to load stash-box configuration for scrape-all:', error.message);
  }

  if (stashBoxes.length === 0) {
    console.log('ℹ️ [Scrape All] No stash-box sources configured; continuing with scraper and GEVI sources.');
  }

  const resultsBySource = {};
  const fallbackUsage = {};

  const sceneWithPerformers = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      performers: {
        include: {
          performer: true
        }
      },
      studioObject: {
        select: {
          id: true,
          name: true,
          scraperName: true,
          url: true
        }
      }
    }
  });

  // Collect scene URLs for custom scraper matching
  const sceneUrls = [];
  if (sceneWithPerformers?.url) sceneUrls.push(sceneWithPerformers.url);
  if (sceneWithPerformers?.episodeUrls) {
    try {
      const parsedUrls = typeof sceneWithPerformers.episodeUrls === 'string'
        ? JSON.parse(sceneWithPerformers.episodeUrls)
        : sceneWithPerformers.episodeUrls;
      if (Array.isArray(parsedUrls)) {
        parsedUrls.forEach(urlItem => {
          if (typeof urlItem === 'string') {
            sceneUrls.push(urlItem);
          } else if (urlItem?.url) {
            sceneUrls.push(urlItem.url);
          }
        });
      }
    } catch (e) {
      console.warn('   - Failed to parse episodeUrls for scrape-all:', e.message);
    }
  }

  const registry = await getScraperRegistry();

  const normalizeYamlScrapeResult = (scrapedData, sourceUrl) => ({
    url: sourceUrl,
    sourceUrl,
    title: scrapedData.title || sceneWithPerformers?.title,
    date: scrapedData.date,
    details: scrapedData.details,
    performers: (scrapedData.performers || []).map(p => ({
      name: typeof p === 'string' ? p : p.name,
      url: typeof p === 'string' ? null : p.url
    })),
    studio: scrapedData.studio,
    image: scrapedData.image || scrapedData.coverImage || null,
    tags: (scrapedData.tags || []).map(t => typeof t === 'string' ? t : t.name)
  });

  // Try custom YAML scrapers first
  if (sceneUrls.length > 0) {
    console.log(`🔍 [Scrape All] Checking custom YAML scrapers for ${sceneUrls.length} URL(s)`);

    for (const scraper of registry.scrapers) {
      // Only process YAML scrapers (which have sceneUrlPatterns from config)
      // Skip stash-native and code-based scrapers
      if (!scraper.sceneUrlPatterns || scraper.sceneUrlPatterns.length === 0) {
        continue;
      }
      
      // Check if this scraper can handle any of the scene URLs
      const matchingUrl = sceneUrls.find(url => scraper.canHandle(url));
      if (!matchingUrl) continue;
      
      try {
        console.log(`   ✅ [${scraper.siteName}] Matched URL: ${matchingUrl}`);
        const scrapeResult = await scraper.scrape(matchingUrl);
        
        if (scrapeResult?.success && scrapeResult?.scraped) {
          resultsBySource[scraper.siteName] = [normalizeYamlScrapeResult(scrapeResult.scraped, matchingUrl)];
          fallbackUsage[scraper.siteName] = false;
          console.log(`   ✅ [${scraper.siteName}] Successfully scraped scene`);
        } else {
          console.log(`   ⚠️ [${scraper.siteName}] Scrape returned no data`);
        }
      } catch (error) {
        console.error(`   ❌ [${scraper.siteName}] Error during scrape-all:`, error.message);
        resultsBySource[scraper.siteName] = [];
        fallbackUsage[scraper.siteName] = false;
      }
    }
  }

  // If the studio has a linked YAML scraper, also run its performer and/or title search.
  const studioScraperName = sceneWithPerformers?.studioObject?.scraperName;
  if (studioScraperName) {
    const studioScraper = registry.scrapers.find(s => s.siteName === studioScraperName);

    if (!studioScraper) {
      console.warn(`⚠️ [Scrape All] Studio scraper "${studioScraperName}" not found in registry`);
    } else {
      const studioPerformers = (sceneWithPerformers?.performers || [])
        .map(sp => sp?.performer)
        .filter(Boolean)
        .map(p => ({ id: p.id, name: p.name, alias: p.alias }));

      const existingResults = resultsBySource[studioScraperName] || [];
      const searchHits = [];
      const seenUrls = new Set(existingResults.map(r => r.url).filter(Boolean));
      const addHits = (hits) => {
        (Array.isArray(hits) ? hits : []).forEach(hit => {
          if (hit?.url && !seenUrls.has(hit.url)) {
            seenUrls.add(hit.url);
            searchHits.push(hit);
          }
        });
      };

      if (studioPerformers.length > 0 && typeof studioScraper.searchScenes === 'function') {
        try {
          console.log(`🔎 [Scrape All] Performer search via ${studioScraperName} (${studioPerformers.length} performer(s))`);
          addHits(await studioScraper.searchScenes(studioPerformers));
        } catch (error) {
          console.warn(`   ⚠️ [${studioScraperName}] Performer search failed: ${error.message}`);
        }
      }

      if (sceneWithPerformers?.title && typeof studioScraper.searchByTitle === 'function') {
        try {
          // Only pass the studio URL when the scraper has no search URL of its own,
          // otherwise it would override a {title} search endpoint.
          const configuredSearchUrl = studioScraper.config?.sceneByFragment?.[0]?.studioSearchUrl;
          const titleSearchUrl = configuredSearchUrl ? null : (sceneWithPerformers.studioObject?.url || null);

          console.log(`🔎 [Scrape All] Title search via ${studioScraperName}: "${sceneWithPerformers.title}"`);
          addHits(await studioScraper.searchByTitle(sceneWithPerformers.title, titleSearchUrl));
        } catch (error) {
          console.warn(`   ⚠️ [${studioScraperName}] Title search failed: ${error.message}`);
        }
      }

      // Fully scrape the top hits so results carry complete metadata
      const topHits = searchHits.slice(0, 5);
      const searchResults = [];

      for (const hit of topHits) {
        try {
          const scrapeResult = await studioScraper.scrape(hit.url);
          if (scrapeResult?.success && scrapeResult?.scraped) {
            searchResults.push(normalizeYamlScrapeResult(scrapeResult.scraped, hit.url));
          }
        } catch (error) {
          console.warn(`   ⚠️ [${studioScraperName}] Failed to scrape ${hit.url}: ${error.message}`);
          searchResults.push({
            url: hit.url,
            sourceUrl: hit.url,
            title: hit.title,
            date: hit.date,
            image: hit.image,
            studio: hit.studio,
            performers: [],
            tags: []
          });
        }
      }

      if (searchResults.length > 0) {
        resultsBySource[studioScraperName] = [...existingResults, ...searchResults];
        fallbackUsage[studioScraperName] = existingResults.length === 0;
        console.log(`   ✅ [${studioScraperName}] Search produced ${searchResults.length} result(s)`);
      } else {
        resultsBySource[studioScraperName] = existingResults;
        fallbackUsage[studioScraperName] = true;
      }
    }
  }

  // Collect any known GEVI URL saved on the scene so we can skip the performer search.
  const knownGeviUrl = (() => {
    const direct = sceneWithPerformers?.geviUrl;
    if (direct && direct.includes('gayeroticvideoindex.com')) return direct;
    try {
      const episodes = sceneWithPerformers?.episodeUrls
        ? (typeof sceneWithPerformers.episodeUrls === 'string'
            ? JSON.parse(sceneWithPerformers.episodeUrls)
            : sceneWithPerformers.episodeUrls)
        : [];
      return (Array.isArray(episodes) ? episodes : [])
        .map((u) => (typeof u === 'string' ? u : u?.url || ''))
        .find((u) => u && u.includes('gayeroticvideoindex.com')) || null;
    } catch {
      return null;
    }
  })();

  const searchTerms = collectScenePerformerSearchTerms(sceneWithPerformers);
  const performerEntries = (sceneWithPerformers?.performers || []).map((entry) => entry?.performer || entry || {});

  // Title-only scenes: search GEVI and AEBN for the title as a movie (runs alongside stash-box lookups)
  const titleOnlyScene = sceneTitleMovieSearch.isTitleOnlyScene({
    title: sceneWithPerformers?.title,
    performerCount: performerEntries.length,
    urlCount: sceneUrls.filter(Boolean).length + (knownGeviUrl ? 1 : 0)
  });
  let titleSearchPromise = null;
  if (titleOnlyScene) {
    console.log(`🔎 [Scrape All] Title-only scene; searching GEVI and AEBN movies for "${sceneWithPerformers.title}"`);
    let aebnScraper = null;
    const getAebnScraper = async () => {
      if (!aebnScraper) {
        const registry = await getScraperRegistry();
        aebnScraper = registry.getAllScrapers().find(s => s.siteName === 'AEBN') || new (require('../services/scrapers/AebnScraper'))();
      }
      return aebnScraper;
    };
    titleSearchPromise = sceneTitleMovieSearch.searchMoviesByTitle(sceneWithPerformers.title, {
      searchGevi: (q) => geviScraper.searchMovie(q),
      scrapeGevi: (url) => geviScraper.movieFromUrl(url),
      searchAebn: async (q) => (await getAebnScraper()).searchMovies(q),
      scrapeAebn: async (url, sceneNumber) => (await getAebnScraper()).scrape(url, [], sceneNumber || null),
      matchPerformers: (list) => geviScraper.matchPerformers(list, prisma),
      matchGroups: (movies) => geviScraper.matchGroups(movies, prisma),
      proxyGeviImage: (img) => `/api/stash/gevi-image-proxy?url=${encodeURIComponent(img)}`,
      log: (message) => console.log(`   [Scrape All] ${message}`)
    }).catch((error) => {
      console.warn('⚠️ [Scrape All] Title movie search failed:', error.message);
      return null;
    });
  }

  for (const box of stashBoxes) {
    const endpoint = box.endpoint;
    if (!endpoint) {
      continue;
    }

    try {
      const scrapedScenes = await stashSyncService.scrapeSingleScene(
        { scene_id: scene.id.toString() },
        { stash_box_endpoint: endpoint }
      );

      const normalizedResults = Array.isArray(scrapedScenes) ? scrapedScenes : [];

      if (normalizedResults.length === 0 && performerEntries.length > 0) {
        console.log(`🔁 [Scrape All] Falling back to performer search for ${box.name || endpoint}`);
        const performerQuery = buildStashBoxSingleQuery(performerEntries);
        const searchQueries = [...new Set([buildStashBoxSearchQuery(searchTerms, searchTerms.flatMap((name) => collectStashBoxAliasTerms(name))), performerQuery].filter(Boolean))];

        const filteredFallbackResults = await findMatchingStashBoxSceneResults(
          stashSyncService,
          searchQueries,
          { stash_box_endpoint: endpoint },
          performerEntries
        );

        resultsBySource[endpoint] = filteredFallbackResults;
        fallbackUsage[endpoint] = filteredFallbackResults.length > 0 || true;
      } else {
        const filteredResults = normalizedResults.filter((scene) => matchesAllScenePerformers(scene, performerEntries));
        resultsBySource[endpoint] = filteredResults;
        fallbackUsage[endpoint] = false;
      }
    } catch (error) {
      console.error(`❌ [Scrape All] Failed for ${box.name || endpoint}:`, error.message);
      resultsBySource[endpoint] = [];
      fallbackUsage[endpoint] = false;
    }
  }

  const sources = StashScrapeAllService.buildScrapeAllSources(stashBoxes, resultsBySource, fallbackUsage);

  // Add custom YAML scraper sources to the results
  Object.entries(resultsBySource).forEach(([scraperName, results]) => {
    // Skip stash box endpoints (they're already in sources from buildScrapeAllSources)
    const isStashBox = stashBoxes.some(box => box.endpoint === scraperName);
    if (isStashBox) return;
    
    // This is a custom YAML scraper result
    sources.push({
      id: `custom-${scraperName.toLowerCase().replace(/\s+/g, '-')}`,
      name: scraperName,
      endpoint: scraperName,
      configured: true,
      resultCount: Array.isArray(results) ? results.length : 0,
      hasResults: Array.isArray(results) && results.length > 0,
      usedFallback: fallbackUsage[scraperName] || false,
      results: Array.isArray(results) ? results : []
    });
    
    console.log(`   📌 Added custom scraper "${scraperName}" with ${Array.isArray(results) ? results.length : 0} result(s) to scrape-all response`);
  });

  let geviSeedPerformers = [];
  let geviSeedUrls = [];

  if (performerEntries.length === 0) {
    for (const sourceResults of Object.values(resultsBySource)) {
      for (const sceneResult of Array.isArray(sourceResults) ? sourceResults : []) {
        const performerCandidates = collectPerformerNameCandidates(sceneResult);
        performerCandidates.forEach((performerName) => {
          if (!geviSeedPerformers.some((entry) => entry.name === performerName)) {
            geviSeedPerformers.push({ name: performerName });
          }
        });

        const geviUrl = extractGeviUrlFromValue(sceneResult);
        if (geviUrl && !geviSeedUrls.includes(geviUrl)) {
          geviSeedUrls.push(geviUrl);
        }
      }
    }
  }

  const effectiveGeviSearchEntries = performerEntries.length >= 2
    ? performerEntries
    : geviSeedPerformers.length >= 2
      ? geviSeedPerformers
      : [];

  if (knownGeviUrl) {
    // Fast path: scrape the known GEVI episode URL directly.
    try {
      console.log(`🔎 [Scrape All] Using known GEVI URL for scene ${scene.id}: ${knownGeviUrl}`);
      const scrapeResult = await geviScraper.scrapeScene(knownGeviUrl);
      const fullMetadata = scrapeResult?.metadata || scrapeResult?.scraped || null;

      if (fullMetadata) {
        let matchedPerformers = { matched: [], unmatched: [] };
        if (Array.isArray(fullMetadata.performers) && fullMetadata.performers.length > 0) {
          matchedPerformers = await geviScraper.matchPerformers(fullMetadata.performers, prisma);
        }

        let matchedGroups = { matched: [], unmatched: [] };
        if (Array.isArray(fullMetadata.movies) && fullMetadata.movies.length > 0) {
          matchedGroups = await geviScraper.matchGroups(fullMetadata.movies, prisma);
        }

        const enrichedScene = {
          ...fullMetadata,
          url: fullMetadata.url || knownGeviUrl,
          image: fullMetadata.image
            ? `/api/stash/gevi-image-proxy?url=${encodeURIComponent(fullMetadata.image)}`
            : null,
          matchedPerformers,
          matched: {
            performers: matchedPerformers.matched,
            groups: matchedGroups.matched,
            studio: null
          },
          unmatched: {
            performers: matchedPerformers.unmatched,
            groups: matchedGroups.unmatched
          },
          source: 'GEVI'
        };

        sources.push({
          id: 'gevi-direct',
          name: 'GEVI (saved URL)',
          endpoint: 'gevi-direct',
          configured: true,
          resultCount: 1,
          hasResults: true,
          usedFallback: false,
          results: [enrichedScene]
        });
      }
    } catch (error) {
      console.warn(`⚠️ [Scrape All] Failed to scrape known GEVI URL ${knownGeviUrl}:`, error.message);
    }
  } else if (effectiveGeviSearchEntries.length >= 2) {
    try {
      console.log(`🔎 [Scrape All] Adding GEVI performer search for scene ${scene.id}`);
      const firstEntry = effectiveGeviSearchEntries[0];
      const firstEntryObj = {
        name: firstEntry?.name || firstEntry?.performer?.name || '',
        alias: firstEntry?.alias || firstEntry?.performer?.alias || ''
      };
      const geviResults = await searchGeviPerformerWithAliases(firstEntryObj);

      if (geviResults && geviResults.length > 0) {
        let performerPage = null;
        let scenesByUrl = new Map();
        const testEntry = effectiveGeviSearchEntries[1];
        const testPerformer = {
          name: testEntry?.name || testEntry?.performer?.name || '',
          alias: testEntry?.alias || testEntry?.performer?.alias || ''
        };

        for (const candidate of geviResults) {
          const testScenes = await geviScraper.searchScenesWithPerformers(candidate.url, testPerformer);
          if (testScenes.length > 0) {
            performerPage = candidate;
            for (const candidateScene of testScenes) {
              scenesByUrl.set(candidateScene.url, {
                ...candidateScene,
                matchedPerformers: [testPerformer.name]
              });
            }
            break;
          }
        }

        if (performerPage) {
          const remainingPerformers = effectiveGeviSearchEntries.slice(2).map((entry) => ({
            name: entry?.name || entry?.performer?.name || '',
            alias: entry?.alias || entry?.performer?.alias || ''
          })).filter((entry) => entry.name);
          for (const performerEntry of remainingPerformers) {
            const performerScenes = await geviScraper.searchScenesWithPerformers(performerPage.url, performerEntry);
            for (const candidateScene of performerScenes) {
              if (scenesByUrl.has(candidateScene.url)) {
                const existing = scenesByUrl.get(candidateScene.url);
                existing.matchedPerformers.push(performerEntry.name);
              } else {
                scenesByUrl.set(candidateScene.url, {
                  ...candidateScene,
                  matchedPerformers: [performerEntry.name]
                });
              }
            }
          }

          const geviScenes = Array.from(scenesByUrl.values()).sort((a, b) => b.matchedPerformers.length - a.matchedPerformers.length);
          const geviResultsWithImages = await Promise.all(geviScenes.map(async (geviScene) => {
            let enrichedScene = { ...geviScene };

            if (enrichedScene.url) {
              try {
                const fullResult = await geviScraper.scrapeScene(enrichedScene.url);
                const fullMetadata = fullResult?.metadata || fullResult?.scraped || null;

                if (fullMetadata) {
                  let matchedPerformers = { matched: [], unmatched: [] };
                  if (Array.isArray(fullMetadata.performers) && fullMetadata.performers.length > 0) {
                    matchedPerformers = await geviScraper.matchPerformers(fullMetadata.performers, prisma);
                  }

                  let matchedGroups = { matched: [], unmatched: [] };
                  if (Array.isArray(fullMetadata.movies) && fullMetadata.movies.length > 0) {
                    matchedGroups = await geviScraper.matchGroups(fullMetadata.movies, prisma);
                  }

                  enrichedScene = {
                    ...enrichedScene,
                    ...fullMetadata,
                    title: fullMetadata.title || enrichedScene.title || '',
                    date: fullMetadata.date || enrichedScene.date || '',
                    details: fullMetadata.details || enrichedScene.details || '',
                    studio: fullMetadata.studio || enrichedScene.studio || '',
                    performers: fullMetadata.performers || enrichedScene.performers || [],
                    image: fullMetadata.image || enrichedScene.image || null,
                    url: fullMetadata.url || enrichedScene.url || '',
                    episodeUrls: fullMetadata.episodeUrls || enrichedScene.episodeUrls || [],
                    urls: fullMetadata.urls || (fullMetadata.url ? [fullMetadata.url] : enrichedScene.urls || []),
                    matchedPerformers,
                    matched: {
                      performers: matchedPerformers.matched,
                      groups: matchedGroups.matched,
                      studio: null
                    },
                    unmatched: {
                      performers: matchedPerformers.unmatched,
                      groups: matchedGroups.unmatched
                    },
                    source: 'GEVI'
                  };
                }
              } catch (error) {
                console.warn(`⚠️ [Scrape All] Failed to enrich GEVI scene ${enrichedScene.url}:`, error.message);
              }
            }

            if (enrichedScene.image) {
              return {
                ...enrichedScene,
                image: `/api/stash/gevi-image-proxy?url=${encodeURIComponent(enrichedScene.image)}`
              };
            }

            return enrichedScene;
          }));

          if (geviResultsWithImages.length > 0) {
            sources.push({
              id: 'gevi-performer-search',
              name: 'GEVI Performer Search',
              endpoint: 'gevi-performer-search',
              configured: true,
              resultCount: geviResultsWithImages.length,
              hasResults: geviResultsWithImages.length > 0,
              usedFallback: false,
              results: geviResultsWithImages
            });
          }
        } else {
          try {
            const movieSearch = await searchGeviMoviesForScene({
              performers: effectiveGeviSearchEntries.length > 0 ? effectiveGeviSearchEntries : sceneWithPerformers?.performers || []
            });
            if (movieSearch.movies && movieSearch.movies.length > 0) {
              const geviMovieResults = (await Promise.all(movieSearch.movies.map(async (movie) => {
                let imageUrl = null;
                let movieDetails = null;

                try {
                  movieDetails = await geviScraper.movieFromUrl(movie.url);
                  imageUrl = movieDetails?.front_image || movieDetails?.back_image || null;
                } catch (error) {
                  console.warn(`⚠️ [Scrape All] Failed to enrich GEVI movie result ${movie.url}:`, error.message);
                }

                const proxiedImage = imageUrl
                  ? `/api/stash/gevi-image-proxy?url=${encodeURIComponent(imageUrl)}`
                  : null;

                const movieGroupMatch = await geviScraper.matchGroups([{ name: movie.title, url: movie.url }], prisma);

                return {
                  id: movie.url,
                  title: movie.title,
                  name: movie.title,
                  source: 'GEVI',
                  sourceUrl: movie.url,
                  url: movie.url,
                  image: proxiedImage,
                  studio: movieDetails?.studio || null,
                  date: movieDetails?.date || null,
                  director: movieDetails?.director || null,
                  synopsis: movieDetails?.synopsis || null,
                  scenes: movieDetails?.scenes || [],
                  scraped: {
                    title: movie.title,
                    name: movie.title,
                    url: movie.url,
                    image: proxiedImage,
                    studio: movieDetails?.studio || null,
                    date: movieDetails?.date || null,
                    director: movieDetails?.director || null,
                    details: movieDetails?.synopsis || null,
                    scenes: movieDetails?.scenes || [],
                    movies: [{
                      ...movie,
                      name: movie.title,
                      url: movie.url,
                      image: proxiedImage,
                      studio: movieDetails?.studio || null,
                      date: movieDetails?.date || null,
                      director: movieDetails?.director || null,
                      synopsis: movieDetails?.synopsis || null,
                      front_image: imageUrl,
                      back_image: movieDetails?.back_image || null
                    }],
                    performers: [],
                    tags: [],
                    source: 'GEVI'
                  },
                  matched: {
                    performers: [],
                    tags: [],
                    studio: null,
                    groups: movieGroupMatch.matched
                  },
                  unmatched: {
                    performers: [],
                    tags: [],
                    groups: movieGroupMatch.unmatched
                  }
                };
              }))).filter((movieResult) => {
                const breakdowns = Array.isArray(movieResult?.scenes) ? movieResult.scenes : [];
                if (breakdowns.length === 0) {
                  return true;
                }

                if (performerEntries.length === 0) {
                  return true;
                }

                return breakdowns.some((scene) => matchesAllScenePerformers(scene, performerEntries));
              });

              sources.push({
                id: 'gevi-movie-search',
                name: 'GEVI Movie Search',
                endpoint: 'gevi-movie-search',
                configured: true,
                resultCount: geviMovieResults.length,
                hasResults: geviMovieResults.length > 0,
                usedFallback: true,
                results: geviMovieResults
              });
            }
          } catch (error) {
            console.warn('⚠️ [Scrape All] GEVI movie search fallback failed:', error.message);
          }
        }
      }
    } catch (error) {
      console.warn('⚠️ [Scrape All] GEVI performer search failed:', error.message);
    }
  } else if (geviSeedUrls.length > 0) {
    try {
      console.log(`🔎 [Scrape All] Scraping GEVI directly from stash-box result URLs for scene ${scene.id}`);
      const directGeviResults = (await Promise.all(geviSeedUrls.map(async (geviUrl) => {
        try {
          const scrapeResult = await geviScraper.scrapeScene(geviUrl);
          const metadata = scrapeResult?.metadata || scrapeResult?.scraped || null;

          if (!metadata) {
            return null;
          }

          const matchedPerformers = Array.isArray(metadata.performers) && metadata.performers.length > 0
            ? await geviScraper.matchPerformers(metadata.performers, prisma)
            : { matched: [], unmatched: [] };

          return {
            id: geviUrl,
            title: metadata.title || metadata.name || 'GEVI result',
            name: metadata.title || metadata.name || 'GEVI result',
            source: 'GEVI',
            sourceUrl: geviUrl,
            url: geviUrl,
            image: metadata.image || null,
            performers: metadata.performers || [],
            details: metadata.details || null,
            scraped: {
              ...metadata,
              source: 'GEVI'
            },
            matched: {
              performers: matchedPerformers.matched || [],
              tags: [],
              studio: null,
              groups: []
            },
            unmatched: {
              performers: matchedPerformers.unmatched || [],
              tags: []
            }
          };
        } catch (error) {
          console.warn(`⚠️ [Scrape All] Failed direct GEVI scrape for ${geviUrl}:`, error.message);
          return null;
        }
      }))).filter(Boolean);

      if (directGeviResults.length > 0) {
        sources.push({
          id: 'gevi-direct-url-scrape',
          name: 'GEVI Direct URL Scrape',
          endpoint: 'gevi-direct-url-scrape',
          configured: true,
          resultCount: directGeviResults.length,
          hasResults: directGeviResults.length > 0,
          usedFallback: true,
          results: directGeviResults
        });
      }
    } catch (error) {
      console.warn('⚠️ [Scrape All] Direct GEVI URL scrape failed:', error.message);
    }
  }

  const titleSearch = titleSearchPromise ? await titleSearchPromise : null;
  if (titleSearch) {
    sources.unshift(...titleSearch.sources);
  }

  sendSuccess(res, {
    message: titleSearch
      ? `Searched GEVI and AEBN for "${titleSearch.query}" as a movie title; compared ${sources.length} source(s).`
      : `Compared ${sources.length} source(s).`,
    sceneId: scene.id,
    titleSearch: titleSearch ? { query: titleSearch.query, sceneNumber: titleSearch.sceneNumber } : null,
    sources,
    totalResults: sources.reduce((total, source) => total + source.resultCount, 0)
  });
}));

// POST /api/stash/scenes/:id/scrape-gevi - Scrape scene metadata from GEVI
router.post('/scenes/:id/scrape-gevi', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { url } = req.body;

  console.log('🔍 [GEVI Scrape] Starting scrape for scene:', id);
  console.log('   - URL:', url);

  // Validate URL provided
  if (!url || !url.trim()) {
    return sendBadRequest(res, 'URL is required');
  }

  // Scrape the GEVI page
  const scrapeResult = await geviScraper.scrapeScene(url);

  if (!scrapeResult.success) {
    return sendServerError(res, scrapeResult.error || 'Failed to scrape GEVI');
  }

  const { metadata } = scrapeResult;

  console.log('   - Scraped metadata:', JSON.stringify(metadata, null, 2));

  // Match performers, studio, and movies/groups against database
  let matchedPerformers = { matched: [], unmatched: [] };
  let matchedStudio = null;
  let matchedGroups = { matched: [], unmatched: [] };

  if (metadata.performers && metadata.performers.length > 0) {
    matchedPerformers = await geviScraper.matchPerformers(metadata.performers, prisma);
  }

  if (metadata.studio) {
    matchedStudio = await geviScraper.matchStudio(metadata.studio, prisma);
  }

  if (metadata.movies && metadata.movies.length > 0) {
    matchedGroups = await geviScraper.matchGroups(metadata.movies, prisma);
  }

  console.log('   - Matched performers:', matchedPerformers.matched.length);
  console.log('   - Unmatched performers:', matchedPerformers.unmatched);
  console.log('   - Matched studio:', matchedStudio ? matchedStudio.name : 'none');
  console.log('   - Matched groups:', matchedGroups.matched.length);
  console.log('   - Unmatched groups:', matchedGroups.unmatched);

  // Proxy the image URL if present
  if (metadata.image) {
    const originalImage = metadata.image;
    metadata.image = `/api/stash/gevi-image-proxy?url=${encodeURIComponent(originalImage)}`;
    console.log('   - Proxied image URL:', metadata.image);
  }

  // Return scraped data with matches
  sendSuccess(res, {
    scraped: metadata,
    matched: {
      studio: matchedStudio,
      performers: matchedPerformers.matched,
      groups: matchedGroups.matched
    },
    unmatched: {
      studio: matchedStudio ? null : metadata.studio,
      performers: matchedPerformers.unmatched,
      groups: matchedGroups.unmatched
    },
    source: 'GEVI',
    sourceUrl: url
  });
}));

// POST /api/stash/gevi/movie - Fetch full movie details from URL (GEVI or YAML scraper)
router.post('/gevi/movie', asyncHandler(async (req, res) => {
  const { url, groupId } = req.body;

  console.log('🎬 [Movie] Fetching movie details from:', url);

  // Validate URL provided
  if (!url || !url.trim()) {
    return sendBadRequest(res, 'URL is required');
  }

  let movie = null;
  let source = 'gevi';

  // Check if this URL can be handled by a YAML scraper
  const registry = await getScraperRegistry();
  const scraper = registry.getScraperForUrl(url);
  
  if (scraper && scraper.scrapeMovie) {
    console.log(`   - Using YAML scraper: ${scraper.siteName}`);
    source = 'yaml';
    
    const result = await scraper.scrapeMovie(url);
    if (result.success) {
      movie = result.movie;
      console.log('   - Movie details fetched from YAML scraper:', movie.name);
    } else {
      return sendServerError(res, `Failed to fetch movie details: ${result.error}`);
    }
  } else {
    // Fall back to GEVI scraper
    console.log('   - Using GEVI scraper');
    movie = await geviScraper.movieFromUrl(url);
    
    if (!movie) {
      return sendServerError(res, 'Failed to fetch movie details from GEVI');
    }
    
    console.log('   - Movie details fetched from GEVI:', movie.name);
  }

  if (!movie) {
    return sendServerError(res, 'Failed to fetch movie details');
  }

  // If groupId is provided, try to match scenes
  let matchedScenes = [];
  console.log(`   - groupId provided: ${groupId}`);
  console.log(`   - movie.scenes length: ${movie.scenes?.length}`);
  
  if (groupId && movie.scenes && movie.scenes.length > 0) {
    console.log(`   - Attempting to match scenes for group ${groupId}`);
    
    // Fetch scenes associated with this group
    const groupScenes = await prisma.stashGroupScene.findMany({
      where: { groupId },
      include: {
        scene: {
          include: {
            performers: {
              include: {
                performer: true
              }
            }
          }
        }
      }
    });

    console.log(`   - Found ${groupScenes.length} scenes in database for this group`);

    if (groupScenes.length > 0) {
      // Include the scene's number in this group so scenes without performers can be matched by position
      const dbScenes = groupScenes.map(gs => ({
        ...gs.scene,
        groups: [{ groupId: gs.groupId, sceneIndex: gs.sceneIndex }]
      }));
      matchedScenes = await geviScraper.matchMovieScenes(movie.scenes, dbScenes);
      await geviSceneImport.annotatePerformerImports(
        matchedScenes,
        dbScenes,
        performers => geviScraper.matchPerformers(performers, prisma)
      );
      if (!getActiveSyncService()) {
        await initializeStashSyncService().catch(err => console.warn('   - Stash sync service unavailable:', err.message));
      }
      const syncService = getActiveSyncService();
      console.log(`   - Matched ${matchedScenes.length} scenes`);
      console.log(`   - Matched scenes details:`, JSON.stringify(matchedScenes, null, 2));
      
      // Update matched scenes with GEVI details if they don't have any
      for (const match of matchedScenes) {
        console.log(`\n   🔄 Processing matched scene ${match.sceneId}`);
        console.log(`      - Match scene number: ${match.sceneNumber}`);
        const dbScene = dbScenes.find(s => s.id === match.sceneId);
        if (dbScene) {
          console.log(`      - Found DB scene: ${dbScene.title || dbScene.id}`);
          console.log(`      - Current details: "${dbScene.details?.substring(0, 50)}..."`);
          console.log(`      - Current geviUrl: "${dbScene.geviUrl}"`);
          console.log(`      - Match details: "${match.details?.substring(0, 50)}..."`);
          console.log(`      - Match episodeUrl: "${match.episodeUrl}"`);
          
          const localUpdates = {};
          const stashUpdates = {};
          let needsUpdate = false;
          
          // Update details if empty
          if (!dbScene.details || dbScene.details.trim() === '') {
            localUpdates.details = match.details || '';
            stashUpdates.details = match.details || '';
            needsUpdate = true;
            console.log(`      ✓ Will update details`);
          } else {
            console.log(`      ✗ Skipping details (already has: "${dbScene.details.substring(0, 30)}...")`);
          }
          
          // Update GEVI URL if empty
          if ((!dbScene.geviUrl || dbScene.geviUrl.trim() === '') && match.episodeUrl) {
            localUpdates.geviUrl = match.episodeUrl;
            needsUpdate = true;
            console.log(`      ✓ Will update GEVI URL: ${match.episodeUrl}`);
          } else {
            console.log(`      ✗ Skipping GEVI URL (already has: "${dbScene.geviUrl}")`);
          }
          
          // Build URLs array for Stash - include existing URL, GEVI episode URL, and any AEBN/external URLs
          const urlsToAdd = [];
          if (dbScene.url) urlsToAdd.push(dbScene.url);
          if (match.episodeUrl && !urlsToAdd.includes(match.episodeUrl)) {
            urlsToAdd.push(match.episodeUrl);
          }
          
          // Add AEBN and other external URLs from the movie page
          if (movie.externalUrls && Array.isArray(movie.externalUrls)) {
            for (const extUrl of movie.externalUrls) {
              if (!urlsToAdd.includes(extUrl)) {
                urlsToAdd.push(extUrl);
                console.log(`      ✓ Adding external URL: ${extUrl}`);
              }
            }
          }
          
          if (urlsToAdd.length > 0) {
            needsUpdate = true;
          }
          
          console.log(`      - needsUpdate: ${needsUpdate}`);
          
          // Perform update if needed
          if (needsUpdate) {
            try {
              if (!syncService) throw new Error('Stash sync service not initialized');
              await syncService.ensureConfigLoaded?.();
              for (const sceneUrl of urlsToAdd) {
                await geviSceneImport.addSceneUrl({
                  prisma,
                  syncService,
                  sceneId: match.sceneId,
                  url: sceneUrl
                });
              }

              // Update local database
              await prisma.stashScene.update({
                where: { id: match.sceneId },
                data: localUpdates
              });
              console.log(`   - ✅ Updated local database for scene ${match.sceneId}`);
              
              // Update Stash via GraphQL
              const mutation = `
                mutation SceneUpdate($input: SceneUpdateInput!) {
                  sceneUpdate(input: $input) {
                    id
                    details
                    urls
                  }
                }
              `;
              
              const variables = {
                input: {
                  id: match.sceneId,
                  ...stashUpdates
                }
              };
              
              console.log(`   - Sending GraphQL mutation for scene ${match.sceneId}:`, JSON.stringify(variables, null, 2));
              
              const result = await syncService.makeGraphQLRequest(mutation, variables);
              const sceneUpdate = result?.sceneUpdate || result?.data?.sceneUpdate;
              
              if (!sceneUpdate) {
                console.error(`   - ❌ Invalid response from Stash:`, result);
                throw new Error('Invalid response from Stash');
              }
              
              console.log(`   - ✅ Updated Stash for scene ${match.sceneId}:`, sceneUpdate);
              
            } catch (error) {
              console.error(`   - ❌ Failed to update scene ${match.sceneId}:`, error.message);
              if (error.response) {
                console.error(`   - GraphQL errors:`, error.response.errors);
              }
            }
          }
          
          // Update scene index (scene number) in the group-scene pivot table
          // Always update even if one exists, as it may be wrong
          console.log(`      - Checking scene index update: sceneNumber=${match.sceneNumber}, groupId=${groupId}`);
          if (match.sceneNumber !== undefined && match.sceneNumber !== null && groupId) {
            try {
              console.log(`      - Attempting to update scene index to ${match.sceneNumber} for scene ${match.sceneId} in group ${groupId}`);
              await prisma.stashGroupScene.update({
                where: {
                  groupId_sceneId: {
                    groupId: groupId,
                    sceneId: match.sceneId
                  }
                },
                data: {
                  sceneIndex: match.sceneNumber
                }
              });
              console.log(`      ✅ Updated scene index to ${match.sceneNumber} for scene ${match.sceneId}`);
            } catch (error) {
              console.error(`      ⚠️  Failed to update scene index:`, error.message);
              console.error(`      - Error details:`, error);
            }
          } else {
            console.log(`      ⚠️  Skipping scene index update - sceneNumber: ${match.sceneNumber}, groupId: ${groupId}`);
          }
          
          // NOTE: Action code application has been moved to the acceptance workflow
          // Action codes are now applied via POST /api/stash/groups/:id/apply-matched-scenes
          // This ensures users can review scrape results before applying changes
          
          /* COMMENTED OUT: Auto-apply action codes during scrape
          // Update performer action codes if performers data is available
          if (match.performers && Array.isArray(match.performers) && match.performers.length > 0) {
            console.log(`\n   🎭 Updating action codes for ${match.performers.length} performers`);
            
            // Build array of performers with IDs and action codes
            const performersWithCodes = [];
            
            for (const geviPerformer of match.performers) {
              // Handle both object and string formats
              const performerName = typeof geviPerformer === 'string' ? geviPerformer : geviPerformer.name;
              const actionCode = typeof geviPerformer === 'object' ? geviPerformer.actionCode : null;
              
              if (!actionCode) {
                console.log(`      ⚠️  No action code for performer: ${performerName}`);
                continue;
              }
              
              console.log(`      - Performer: ${performerName}, Action Code: ${actionCode}`);
              
              // Find matching performer in database scene
              const dbPerformer = dbScene.performers.find(sp => 
                sp.performer.name.toLowerCase() === performerName.toLowerCase() ||
                sp.performer.name.toLowerCase().includes(performerName.toLowerCase()) ||
                performerName.toLowerCase().includes(sp.performer.name.toLowerCase())
              );
              
              if (dbPerformer) {
                performersWithCodes.push({
                  id: dbPerformer.performerId,
                  name: dbPerformer.performer.name,
                  actionCode: actionCode
                });
              } else {
                console.log(`      ⚠️  Could not find matching DB performer for: ${performerName}`);
              }
            }
            
            // Apply action code tags using the service
            if (performersWithCodes.length > 0) {
              try {
                const tagResult = await actionCodeService.applyActionCodeTagsForPerformers(
                  match.sceneId,
                  performersWithCodes,
                  prisma
                );
                
                console.log(`      ✅ Applied ${tagResult.totalApplied} tags from ${performersWithCodes.length} action codes`);
                
                if (tagResult.missingTags && tagResult.missingTags.length > 0) {
                  console.warn(`      ⚠️  Warning: ${tagResult.missingTags.length} tags not found in database`);
                }
                
                // Log details for each performer
                for (const result of tagResult.performerResults) {
                  if (result.appliedTags.length > 0) {
                    console.log(`      ✅ ${result.performerName}: ${result.appliedTags.join(', ')}`);
                  }
                  if (result.missingTags.length > 0) {
                    console.log(`      ⚠️  ${result.performerName}: Missing tags - ${result.missingTags.join(', ')}`);
                  }
                }
              } catch (error) {
                console.error(`      ❌ Failed to apply action code tags:`, error.message);
              }
            }
          }
          */
        }
      }
    } else {
      console.log(`   - No scenes found in database for group ${groupId}`);
    }
  } else {
    console.log(`   - Scene matching skipped (groupId: ${groupId}, movie.scenes: ${movie.scenes?.length})`);
  }

  // Extract and match compilations from MATCHED scenes only
  let matchedCompilations = { matched: [], unmatched: [] };
  if (matchedScenes && matchedScenes.length > 0 && movie.scenes && movie.scenes.length > 0) {
    const allCompilations = [];
    
    // Collect all compilations from matched scenes (including duplicates by URL for different scenes)
    for (const matchedScene of matchedScenes) {
      // Find the corresponding movie scene by scene number
      const movieScene = movie.scenes.find(s => s.sceneNumber === matchedScene.sceneNumber);
      
      if (movieScene && movieScene.compilations && movieScene.compilations.length > 0) {
        console.log(`   - Scene ${matchedScene.sceneNumber} has ${movieScene.compilations.length} compilations`);
        for (const comp of movieScene.compilations) {
          // Add ALL compilations with scene tracking (don't dedupe yet)
          allCompilations.push({
            ...comp,
            sceneNumber: matchedScene.sceneNumber,
            sceneId: matchedScene.sceneId
          });
        }
      }
    }
    
    console.log(`   - Found ${allCompilations.length} total compilations from ${matchedScenes.length} matched scenes`);
    
    // Match compilations against database movies
    if (allCompilations.length > 0) {
      matchedCompilations = await geviScraper.matchCompilations(allCompilations, prisma);
      console.log(`   - Matched ${matchedCompilations.matched.length} compilations`);
      console.log(`   - Unmatched ${matchedCompilations.unmatched.length} compilations`);
    }
  }

  // Return movie data
  const responseData = {
    movie,
    matchedScenes,
    compilations: matchedCompilations,
    source: 'GEVI',
    sourceUrl: url
  };
  
  console.log(`   - Sending response with matchedScenes length: ${matchedScenes.length}`);
  console.log(`   - Sending response with compilations: ${matchedCompilations.matched.length} matched, ${matchedCompilations.unmatched.length} unmatched`);
  
  sendSuccess(res, responseData);
}));

// POST /api/stash/compilations/create - Create a new compilation movie from GEVI and link to scene
router.post('/compilations/create', asyncHandler(async (req, res) => {
  const { geviUrl, sceneId, name } = req.body;

  console.log('🎬 [Create Compilation] Creating new compilation from GEVI');
  console.log(`   - GEVI URL: ${geviUrl}`);
  console.log(`   - Scene ID: ${sceneId}`);
  console.log(`   - Name (from scene): ${name}`);

  // Validate inputs
  if (!geviUrl || !name) {
    console.log('   - ❌ Validation failed: Missing geviUrl or name');
    return sendBadRequest(res, 'GEVI URL and name are required');
  }

  try {
    console.log('   - ✅ Validation passed, entering try block');
    
    // Initialize sync service if needed
    await initializeStashSyncService();
    console.log('   - 🔄 Sync service initialized');
    
    // Get active sync service
    const activeSyncService = getActiveSyncService();
    console.log('   - Got sync service:', activeSyncService ? 'Available' : 'NULL');
    
    if (!activeSyncService) {
      console.log('   - ❌ Sync service not available');
      return sendServerError(res, 'Stash sync service is not available. Please check your Stash connection settings.');
    }

    // Extract alias from the original name (text in parentheses)
    // Example: "Hard Luck (ChocolateCream)" -> alias = "ChocolateCream"
    let aliasFromOriginalName = null;
    const aliasMatch = name.match(/\(([^)]+)\)$/);
    if (aliasMatch) {
      aliasFromOriginalName = aliasMatch[1].trim();
      console.log(`   - Extracted alias from original name: ${aliasFromOriginalName}`);
    }

    // Scrape the compilation movie from GEVI
    console.log('   - 🌐 Starting GEVI scrape...');
    const movie = await geviScraper.movieFromUrl(geviUrl);
    console.log('   - 🌐 GEVI scrape completed');
    
    if (!movie) {
      console.log('   - ❌ No movie data returned from GEVI');
      return sendServerError(res, 'Failed to scrape movie from GEVI');
    }

    console.log(`   - Scraped movie name: ${movie.name}`);

    // Get or create studio first (if studio exists)
    let studioId = null;
    if (movie.studio) {
      try {
        studioId = await getOrCreateStudio(movie.studio, activeSyncService);
        console.log(`   - Studio ID: ${studioId}`);
      } catch (studioError) {
        console.error(`   - ⚠️  Failed to get/create studio:`, studioError);
        // Continue without studio
      }
    }

    // Create group in Stash via GraphQL
    const createMutation = `
      mutation GroupCreate($input: GroupCreateInput!) {
        groupCreate(input: $input) {
          id
          name
          aliases
          date
          duration
          director
          synopsis
          urls
        }
      }
    `;

    // Build aliases string
    // If we have an alias from the original name, use the full original name as alias
    // This preserves the full title like "Hard Luck (ChocolateCream)"
    let aliasesString = null;
    if (aliasFromOriginalName) {
      aliasesString = name; // Store the full original name with parentheses as alias
      console.log(`   - Setting aliases: ${aliasesString}`);
    }

    const createVariables = {
      input: {
        name: movie.name || name,
        aliases: aliasesString,
        date: movie.date || null,
        duration: movie.duration || null,
        director: movie.director || null,
        synopsis: movie.synopsis || null,
        studio_id: studioId,
        urls: [geviUrl]
      }
    };

    console.log(`   - Creating group in Stash with variables:`, JSON.stringify(createVariables, null, 2));
    
    const createResult = await activeSyncService.makeGraphQLRequest(createMutation, createVariables);
    
    // makeGraphQLRequest returns the data directly (already unwrapped)
    if (!createResult || !createResult.groupCreate) {
      console.error(`   - ❌ Invalid response from Stash:`, JSON.stringify(createResult, null, 2));
      throw new Error('Failed to create group in Stash - invalid response');
    }

    const stashGroup = createResult.groupCreate;
    console.log(`   - ✅ Created group in Stash with ID: ${stashGroup.id}`);
    if (stashGroup.aliases) {
      console.log(`   - ✅ Aliases saved to Stash: ${stashGroup.aliases}`);
    }

    // Get Stash URL for constructing group URL
    const stashUrl = await getStashUrl();
    console.log(`   - Stash URL: ${stashUrl}`);

    // Create group in local database
    console.log(`   - Creating group in local database...`);
    const localGroup = await prisma.stashGroup.create({
      data: {
        id: stashGroup.id,
        name: stashGroup.name || name,
        aliases: stashGroup.aliases || aliasesString || null,
        date: stashGroup.date || null,
        duration: stashGroup.duration || null,
        director: stashGroup.director || null,
        synopsis: stashGroup.synopsis || null,
        studioId: studioId,
        geviUrl: geviUrl,
        url: `${stashUrl}/movies/${stashGroup.id}`
      }
    });

    console.log(`   - ✅ Created group in local database with ID: ${localGroup.id}`);
    if (localGroup.aliases) {
      console.log(`   - ✅ Saved aliases: ${localGroup.aliases}`);
    }

    // Link scene to the new compilation if sceneId provided
    if (sceneId) {
      console.log(`   - Scene ID provided: ${sceneId}, linking scene to group...`);
      
      // Verify scene exists first
      const sceneExists = await prisma.stashScene.findUnique({
        where: { id: sceneId }
      });
      
      if (!sceneExists) {
        console.warn(`   - ⚠️  Scene ${sceneId} not found in database, skipping scene linking`);
      } else {
        // Get existing groups for this scene first
        const existingSceneGroups = await prisma.stashGroupScene.findMany({
          where: { sceneId: sceneId },
          select: { groupId: true, sceneIndex: true }
        });

        console.log(`   - Scene has ${existingSceneGroups.length} existing group(s)`);

        // Build groups array with existing groups + new group
        const allGroups = [
          ...existingSceneGroups.map(sg => ({
            group_id: sg.groupId,
            scene_index: sg.sceneIndex
          })),
          {
            group_id: stashGroup.id,
            scene_index: sceneIndex || null  // Use provided scene index or null
          }
        ];

        // Update scene to add this group (scene-centric approach)
        const updateSceneMutation = `
          mutation SceneUpdate($input: SceneUpdateInput!) {
            sceneUpdate(input: $input) {
              id
              groups {
                group {
                  id
                  name
                }
              }
            }
          }
        `;

        const updateSceneVariables = {
          input: {
            id: sceneId,
            groups: allGroups
          }
        };

        console.log(`   - Updating scene ${sceneId} with ${allGroups.length} group(s) in Stash`);

        const updateSceneResult = await activeSyncService.makeGraphQLRequest(updateSceneMutation, updateSceneVariables);

        // makeGraphQLRequest returns the data directly (already unwrapped)
        if (!updateSceneResult || !updateSceneResult.sceneUpdate) {
          console.error(`   - ⚠️  Failed to add scene to group in Stash:`, updateSceneResult);
        } else {
          console.log(`   - ✅ Scene now belongs to ${updateSceneResult.sceneUpdate.groups.length} group(s) in Stash`);
        }

        // Link in local database (check if link already exists)
        const existingLink = await prisma.stashGroupScene.findUnique({
          where: {
            groupId_sceneId: {
              groupId: stashGroup.id,
              sceneId: sceneId
            }
          }
        });

        if (!existingLink) {
          await prisma.stashGroupScene.create({
            data: {
              groupId: stashGroup.id,
              sceneId: sceneId
            }
          });
          console.log(`   - ✅ Linked scene to group in local database`);
        } else {
          console.log(`   - ℹ️  Scene already linked to group in local database`);
        }
      }
    }

    // Return the created group
    sendSuccess(res, {
      group: {
        id: localGroup.id,
        name: localGroup.name,
        stashId: localGroup.id,
        date: localGroup.date,
        duration: localGroup.duration,
        director: localGroup.director,
        synopsis: localGroup.synopsis,
        geviUrl: localGroup.geviUrl,
        url: localGroup.url
      }
    });

  } catch (error) {
    console.error('❌ [Create Compilation] Error caught:');
    console.error('   - Message:', error.message);
    console.error('   - Stack:', error.stack);
    console.error('   - Full error:', error);
    return sendServerError(res, `Failed to create compilation: ${error.message}`);
  }
}));

// Link scene to existing compilation/group
router.post('/compilations/link-scene', asyncHandler(async (req, res) => {
  const { groupId, sceneId } = req.body;

  console.log('🔗 [Link Scene to Compilation] Linking scene to existing group');
  console.log(`   - Group ID: ${groupId}`);
  console.log(`   - Scene ID: ${sceneId}`);

  // Validate inputs
  if (!groupId || !sceneId) {
    console.log('   - ❌ Validation failed: Missing groupId or sceneId');
    return sendBadRequest(res, 'Group ID and Scene ID are required');
  }

  try {
    console.log('   - ✅ Validation passed, entering try block');
    
    // Initialize sync service if needed
    await initializeStashSyncService();
    console.log('   - 🔄 Sync service initialized');
    
    // Get active sync service
    const activeSyncService = getActiveSyncService();
    console.log('   - Got sync service:', activeSyncService ? 'Available' : 'NULL');
    
    if (!activeSyncService) {
      console.log('   - ❌ Sync service not available');
      return sendServerError(res, 'Stash sync service is not available. Please check your Stash connection settings.');
    }

    // Verify group exists in database
    const group = await prisma.stashGroup.findUnique({
      where: { id: groupId }
    });

    if (!group) {
      console.log(`   - ❌ Group ${groupId} not found in database`);
      return sendBadRequest(res, `Group ${groupId} not found`);
    }

    console.log(`   - ✅ Found group: ${group.name}`);

    // Verify scene exists in database
    const scene = await prisma.stashScene.findUnique({
      where: { id: sceneId }
    });

    if (!scene) {
      console.log(`   - ❌ Scene ${sceneId} not found in database`);
      return sendBadRequest(res, `Scene ${sceneId} not found`);
    }

    console.log(`   - ✅ Found scene: ${scene.title}`);

    // Check if link already exists
    const existingLink = await prisma.stashGroupScene.findFirst({
      where: {
        groupId: groupId,
        sceneId: sceneId
      }
    });

    if (existingLink) {
      console.log(`   - ⚠️  Scene ${sceneId} is already linked to group ${groupId}`);
      return sendSuccess(res, {
        message: 'Scene is already linked to this group',
        alreadyLinked: true
      });
    }

    // Link scene to group in Stash via GraphQL
    // We need to update the SCENE, not the group, because scenes belong to groups
    const updateSceneMutation = `
      mutation SceneUpdate($input: SceneUpdateInput!) {
        sceneUpdate(input: $input) {
          id
          groups {
            group {
              id
              name
            }
            scene_index
          }
        }
      }
    `;

    // Get all existing groups for this scene
    const existingSceneGroups = await prisma.stashGroupScene.findMany({
      where: { sceneId: sceneId },
      select: { groupId: true, sceneIndex: true }
    });

    // Add the new group to the list
    const allGroups = [
      ...existingSceneGroups.map(sg => ({
        group_id: sg.groupId,
        scene_index: sg.sceneIndex
      })),
      {
        group_id: groupId,
        scene_index: null  // No specific index for now
      }
    ];

    console.log(`   - Existing groups for scene: ${existingSceneGroups.length}`);
    console.log(`   - Total groups after adding: ${allGroups.length}`);

    const updateSceneVariables = {
      input: {
        id: sceneId,
        groups: allGroups
      }
    };

    console.log(`   - Linking scene ${sceneId} to group ${groupId} in Stash`);

    const updateSceneResult = await activeSyncService.makeGraphQLRequest(updateSceneMutation, updateSceneVariables);

    // makeGraphQLRequest returns the data directly (already unwrapped)
    if (!updateSceneResult || !updateSceneResult.sceneUpdate) {
      console.error(`   - ⚠️  Failed to link scene to group in Stash:`, updateSceneResult);
      return sendServerError(res, 'Failed to link scene to group in Stash');
    }

    console.log(`   - ✅ Linked scene to group in Stash`);
    console.log(`   - Scene now belongs to ${updateSceneResult.sceneUpdate.groups.length} group(s)`);

    // Create link in local database
    await prisma.stashGroupScene.create({
      data: {
        groupId: groupId,
        sceneId: sceneId
      }
    });

    console.log(`   - ✅ Linked scene to group in local database`);

    // Return success
    sendSuccess(res, {
      message: `Successfully linked scene ${scene.title} to group ${group.name}`,
      group: {
        id: group.id,
        name: group.name
      },
      scene: {
        id: scene.id,
        title: scene.title
      }
    });

  } catch (error) {
    console.error('❌ [Link Scene to Compilation] Error caught:');
    console.error('   - Message:', error.message);
    console.error('   - Stack:', error.stack);
    console.error('   - Full error:', error);
    return sendServerError(res, `Failed to link scene to compilation: ${error.message}`);
  }
}));

// Helper function to get or create studio
async function getOrCreateStudio(studioName, syncService) {
  if (typeof studioName !== 'string') {
    studioName = studioName.name || studioName;
  }

  const studioNameLower = studioName.toLowerCase();

  // Search for existing studio by name or alias (case-insensitive)
  const studios = await prisma.stashStudio.findMany({
    include: { aliases: true }
  });
  
  const existing = studios.find(s => {
    if (s.name.toLowerCase() === studioNameLower) return true;
    return s.aliases.some(a => a.alias.toLowerCase() === studioNameLower);
  });

  if (existing) {
    return existing.id;
  }

  // Create in Stash
  const createMutation = `
    mutation StudioCreate($input: StudioCreateInput!) {
      studioCreate(input: $input) {
        id
        name
      }
    }
  `;

  const createVariables = {
    input: {
      name: studioName
    }
  };

  try {
    const result = await syncService.makeGraphQLRequest(createMutation, createVariables);

    // makeGraphQLRequest returns the data directly (already unwrapped)
    if (!result || !result.studioCreate) {
      throw new Error('Failed to create studio in Stash');
    }

    // Create in local database
    const studio = await prisma.stashStudio.create({
      data: {
        id: result.studioCreate.id,
        name: studioName,
        url: `${await getStashUrl()}/studios/${result.studioCreate.id}`
      }
    });

    return studio.id;
  } catch (error) {
    // If studio already exists in Stash, search for it by name
    if (error.message && error.message.includes('already exists')) {
      console.log(`   - Studio "${studioName}" already exists in Stash, searching for it...`);
      
      // Search for the studio in local database again (might have been created by another process)
      const existing = await prisma.stashStudio.findFirst({
        where: {
          name: studioName
        }
      });
      
      if (existing) {
        return existing.id;
      }
      
      // If not in local DB, we need to fetch it from Stash
      // For now, just return null and continue without studio
      console.warn(`   - Studio "${studioName}" exists in Stash but not in local database`);
      return null;
    }
    
    // Re-throw other errors
    throw error;
  }
}

// Helper function to get Stash URL
async function getStashUrl() {
  const settings = await prisma.settings.findMany();
  const stashUrl = settings.find(s => s.key === 'stashUrl')?.value;
  return stashUrl || 'http://localhost:9999';
}

async function enrichGeviMovieWithScenes(movie) {
  if (!movie?.url) {
    return movie;
  }

  try {
    const movieDetails = await geviScraper.movieFromUrl(movie.url);
    if (movieDetails?.scenes?.length > 0) {
      return {
        ...movie,
        scenes: movieDetails.scenes,
        synopsis: movieDetails.synopsis || movie.synopsis || null,
        front_image: movieDetails.front_image || movie.front_image || null,
        back_image: movieDetails.back_image || movie.back_image || null,
        studio: movieDetails.studio || movie.studio || null,
        externalUrls: movieDetails.externalUrls || movie.externalUrls || []
      };
    }
  } catch (error) {
    console.warn(`⚠️ [GEVI] Failed to enrich movie result ${movie.url}:`, error.message);
  }

  return movie;
}

// POST /api/stash/scenes/:id/search-gevi - Search GEVI using scene performers
router.post('/scenes/:id/search-gevi', asyncHandler(async (req, res) => {
  const { id } = req.params;

  console.log('🔍 [GEVI Search] Starting search for scene:', id);

  // Get the scene with performers
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });

  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }

  if (!scene.performers || scene.performers.length < 2) {
    return sendBadRequest(res, 'Scene must have at least 2 performers to search GEVI');
  }

  const allPerformers = scene.performers.map(sp => sp.performer);
  
  // Choose performer without punctuation for better GEVI search results
  const hasPunctuation = (name) => /['".,;:!?\-()[\]{}]/.test(name);
  const firstPerformer = allPerformers.find(p => !hasPunctuation(p.name)) || allPerformers[0];

  console.log(`   - Scene has ${allPerformers.length} performers:`, allPerformers.map(p => p.name).join(', '));
  console.log('   - Primary search performer:', firstPerformer.name);

  // Search GEVI for the first performer, falling back to aliases if the primary name yields nothing
  const firstPerformerResults = await searchGeviPerformerWithAliases(firstPerformer);

  if (!firstPerformerResults || firstPerformerResults.length === 0) {
    return sendServerError(res, `No results found for performer: ${firstPerformer.name}`);
  }

  console.log(`   - Found ${firstPerformerResults.length} matches for first performer`);

  // Try each matching performer until we find one with episodes
  let performerPage = null;
  let scenesByUrl = new Map(); // Map of scene URL to {title, url, matchedPerformers[]}
  
  // Get a test performer (first one that isn't the primary search performer)
  const testPerformer = allPerformers.find(p => p.id !== firstPerformer.id);
  
  for (let matchIndex = 0; matchIndex < firstPerformerResults.length; matchIndex++) {
    const candidatePerformer = firstPerformerResults[matchIndex];
    console.log(`   - Trying match ${matchIndex + 1}/${firstPerformerResults.length}: ${candidatePerformer.name} (${candidatePerformer.url})`);
    
    // Test this performer by searching for another performer
    // Use a quick test with the test performer to see if this page has episodes
    console.log(`   - Testing with performer: ${testPerformer.name}`);
    
    const testScenes = await geviScraper.searchScenesWithPerformers(candidatePerformer.url, testPerformer);
    
    if (testScenes.length > 0) {
      console.log(`   - ✅ Found ${testScenes.length} episodes on this performer page`);
      performerPage = candidatePerformer;
      
      // Add test results to our collection
      for (const scene of testScenes) {
        scenesByUrl.set(scene.url, {
          ...scene,
          matchedPerformers: [testPerformer.name]
        });
      }
      
      break; // Found a working performer page, stop searching
    } else {
      console.log(`   - ⚠️  No episodes found on this performer page, trying next match...`);
    }
  }

  if (!performerPage) {
    return sendServerError(res, `No performer pages with episodes found for: ${firstPerformer.name}`);
  }

  console.log(`   - Using performer: ${performerPage.name} (${performerPage.url})`);
  
  // Filter out the performers we've already searched
  const remainingPerformers = allPerformers.filter(p => 
    p.id !== firstPerformer.id && p.id !== testPerformer.id
  );
  
  console.log(`   - Searching for ${remainingPerformers.length} remaining performers in episodes...`);
  console.log(`   - (Already searched: ${firstPerformer.name}, ${testPerformer.name})`);

  // Search for remaining performers
  for (let i = 0; i < remainingPerformers.length; i++) {
    const performer = remainingPerformers[i];
    console.log(`   - [${i + 1}/${remainingPerformers.length}] Searching for: ${performer.name}`);

    // Search for scenes with this performer on the performer's page
    // Pass the performer object (not just the name string)
    const performerScenes = await geviScraper.searchScenesWithPerformers(performerPage.url, performer);

    console.log(`   - Found ${performerScenes.length} scenes with ${performer.name}`);

    // Add to our collection, tracking which performers matched
    for (const scene of performerScenes) {
      if (scenesByUrl.has(scene.url)) {
        // Scene already found, add this performer to the match list
        const existing = scenesByUrl.get(scene.url);
        existing.matchedPerformers.push(performer.name);
      } else {
        // New scene, start tracking
        scenesByUrl.set(scene.url, {
          ...scene,
          matchedPerformers: [performer.name]
        });
      }
    }
  }

  // Convert map to array and sort by number of matched performers (descending)
  let scenes = Array.from(scenesByUrl.values()).sort((a, b) => {
    return b.matchedPerformers.length - a.matchedPerformers.length;
  });

  console.log(`   - Total unique scenes found: ${scenes.length}`);
  console.log(`   - Match distribution:`);
  
  // Log distribution of matches
  const matchCounts = {};
  scenes.forEach(scene => {
    const count = scene.matchedPerformers.length;
    matchCounts[count] = (matchCounts[count] || 0) + 1;
  });
  
  Object.keys(matchCounts).sort((a, b) => b - a).forEach(count => {
    console.log(`   - ${matchCounts[count]} scene(s) with ${count} matching performer(s)`);
  });

  // Proxy image URLs for any scenes that have images
  const scenesWithProxiedImages = scenes.map(scene => {
    if (scene.image) {
      return {
        ...scene,
        image: `/api/stash/gevi-image-proxy?url=${encodeURIComponent(scene.image)}`
      };
    }
    return scene;
  });

  sendSuccess(res, {
    firstPerformer: {
      ...performerPage,
      name: firstPerformer.name
    },
    searchedPerformers: allPerformers.slice(1).map(p => p.name),
    scenes: scenesWithProxiedImages,
    totalScenes: scenes.length,
    performersSearched: allPerformers.length - 1
  });
}));

// POST /api/stash/scenes/:id/search-gevi-by-title - Search GEVI using studio URL and scene title
router.post('/scenes/:id/search-gevi-by-title', asyncHandler(async (req, res) => {
  const { id } = req.params;

  console.log('🔍 [GEVI Title Search] Starting search for scene:', id);

  // Get the scene with studio
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      studioObject: true
    }
  });

  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }

  if (!scene.title) {
    return sendBadRequest(res, 'Scene must have a title to search GEVI');
  }

  if (!scene.studioObject) {
    return sendBadRequest(res, 'Scene must have a studio to search GEVI by title');
  }

  if (!scene.studioObject.geviUrl) {
    return sendBadRequest(res, 'Studio must have a GEVI URL set to search by title');
  }

  console.log('   - Studio:', scene.studioObject.name);
  console.log('   - Studio GEVI URL:', scene.studioObject.geviUrl);
  console.log('   - Scene Title:', scene.title);

  // Search for scenes on the studio's GEVI page by title
  const sceneResults = await geviScraper.searchScenesByTitleOnStudio(scene.studioObject.geviUrl, scene.title);

  if (!sceneResults || sceneResults.length === 0) {
    return sendServerError(res, `No results found for title "${scene.title}" on studio page`);
  }

  console.log(`   - Found ${sceneResults.length} matching scenes on studio page`);

  // Proxy the image URLs through our server to handle CORS
  const scenesWithProxiedImages = sceneResults.map(scene => {
    if (scene.image) {
      return {
        ...scene,
        image: `/api/stash/gevi-image-proxy?url=${encodeURIComponent(scene.image)}`
      };
    }
    return scene;
  });

  sendSuccess(res, {
    studio: {
      name: scene.studioObject.name,
      geviUrl: scene.studioObject.geviUrl
    },
    searchTitle: scene.title,
    scenes: scenesWithProxiedImages
  });
}));

// POST /api/stash/scenes/:id/search-gevi-movies - Open GEVI performer page for movie search
router.post('/scenes/:id/search-gevi-movies', asyncHandler(async (req, res) => {
  const { id } = req.params;

  console.log('🎬 [GEVI Movie Search] Starting movie search for scene:', id);

  // Get the scene with performers
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });

  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }

  if (!scene.performers || scene.performers.length < 2) {
    return sendBadRequest(res, 'Scene must have at least 2 performers to search GEVI movies');
  }

  const allPerformers = scene.performers.map(sp => sp.performer);
  
  // Choose performer without punctuation for better GEVI search results
  const hasPunctuation = (name) => /['".,;:!?\-()[\]{}]/.test(name);
  const firstPerformer = allPerformers.find(p => !hasPunctuation(p.name)) || allPerformers[0];

  console.log(`   - Scene has ${allPerformers.length} performers:`, allPerformers.map(p => p.name).join(', '));
  console.log('   - Primary search performer:', firstPerformer.name);

  // Search GEVI for the first performer, falling back to aliases if the primary name yields nothing
  const firstPerformerResults = await searchGeviPerformerWithAliases(firstPerformer);

  if (!firstPerformerResults || firstPerformerResults.length === 0) {
    return sendServerError(res, `No results found for performer: ${firstPerformer.name}`);
  }

  console.log(`✅ Found ${firstPerformerResults.length} performers matching "${firstPerformer.name}"`);
  console.log(`   - Found ${firstPerformerResults.length} matches for first performer`);

  // We'll aggregate results from all performer matches
  const allMoviesMap = new Map(); // Map of movie URL to {title, url, matchedPerformers[], foundVia}

  // Try searching with each performer match
  for (let matchIdx = 0; matchIdx < firstPerformerResults.length; matchIdx++) {
    const performerPage = firstPerformerResults[matchIdx];
    console.log(`\n   - [Match ${matchIdx + 1}/${firstPerformerResults.length}] Using performer: ${performerPage.name} (${performerPage.url})`);

    let browser = null;
    try {
      // Launch Puppeteer browser
      const puppeteer = require('puppeteer');
      
      browser = await puppeteer.launch({
        headless: true,  // Run in headless mode
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      });

      const page = await browser.newPage();
      await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
      
      console.log(`   - Loading GEVI homepage...`);
      await page.goto('https://gayeroticvideoindex.com', { 
        waitUntil: 'networkidle2',
        timeout: 30000
      });

      console.log(`   - Looking for Enter button...`);
      
      // Wait for and click the Enter button
      try {
        // Try multiple possible selectors for the Enter button
        const enterButtonClicked = await page.evaluate(() => {
          // Look for various possible selectors
          const selectors = [
            'button:contains("Enter")',
            'a:contains("Enter")',
            'input[type="submit"][value*="Enter"]',
            'button[type="submit"]',
            '.enter-button',
            '#enter-button',
            '[onclick*="enter"]'
          ];

          // Try text-based search first (most reliable)
          const buttons = Array.from(document.querySelectorAll('button, a, input[type="submit"]'));
          const enterButton = buttons.find(el => 
            el.textContent.trim().toLowerCase() === 'enter' ||
            el.value?.toLowerCase() === 'enter'
          );

          if (enterButton) {
            enterButton.click();
            return true;
          }

          // Fallback to selector search
          for (const selector of selectors) {
            try {
              const element = document.querySelector(selector);
              if (element) {
                element.click();
                return true;
              }
            } catch (e) {}
          }

          return false;
        });

        if (enterButtonClicked) {
          console.log(`   - ✅ Clicked Enter button`);
          // Wait for any navigation/modal close
          await new Promise(resolve => setTimeout(resolve, 2000));
        } else {
          console.log(`   - ℹ️  No Enter button found, proceeding...`);
        }
      } catch (error) {
        console.log(`   - ℹ️  Enter button not required or already dismissed:`, error.message);
      }

      console.log(`   - Navigating to performer page...`);
      await page.goto(performerPage.url, { 
        waitUntil: 'networkidle2',
        timeout: 30000
      });

      console.log(`   - Page loaded, looking for Movies tab...`);
      
      // Wait for the page to be fully loaded
      await new Promise(resolve => setTimeout(resolve, 2000));

      // Click on the Movies tab/button
      // The Movies tab is a button with sectionid="movies"
      // Click on the Movies tab/button
      // The Movies tab is a button with sectionid="movies"
      const moviesTabClicked = await page.evaluate(() => {
        // Look for various possible selectors
        const selectors = [
          'button[sectionid="movies"]',           // Primary: button with sectionid
          'button[data-sectionid="movies"]',      // Alternate data attribute
          '[sectionid="movies"]',                 // Any element with sectionid
          'a[href="#movies"]',                    // Fallback: link
          'a[href="#moviesDT"]',                  // Fallback: DataTable link
          'button:contains("Movies")'             // Fallback: text search
        ];

        for (const selector of selectors) {
          try {
            // Try direct selector
            const element = document.querySelector(selector);
            if (element) {
              element.click();
              console.log('Clicked Movies tab using selector:', selector);
              return true;
            }
          } catch (e) {}
        }

        // Final fallback: find by text content
        const buttons = Array.from(document.querySelectorAll('button, a'));
        const moviesButton = buttons.find(el => 
          el.textContent.trim().toLowerCase() === 'movies' ||
          el.getAttribute('sectionid') === 'movies'
        );

        if (moviesButton) {
          moviesButton.click();
          console.log('Clicked Movies tab via text/attribute search');
          return true;
        }

        return false;
      });

      if (moviesTabClicked) {
        console.log(`   - ✅ Clicked Movies tab`);
      } else {
        console.log(`   - ⚠️  Could not find Movies tab, page may already be showing movies`);
      }

      // Wait for the movies table and search box to appear
      await new Promise(resolve => setTimeout(resolve, 2000));

      // Filter out the first performer since we're already on their page
      const otherPerformers = allPerformers.filter(p => p.id !== firstPerformer.id);
      
      console.log(`   - Searching for ${otherPerformers.length} other performers in movies table...`);
      console.log(`   - (Skipping ${firstPerformer.name} since we're already on their page)`);

      // Search for each other performer
      const moviesByPerformer = new Map(); // Map of movie URL to {title, url, matchedPerformers[]}

      for (let i = 0; i < otherPerformers.length; i++) {
        const performer = otherPerformers[i];
        console.log(`   - [${i + 1}/${otherPerformers.length}] Searching for: ${performer.name}`);

        // Clear the search box
        await page.evaluate(() => {
          const searchBox = document.querySelector('#moviesDT_filter input[type="search"]');
          if (searchBox) {
            searchBox.value = '';
            searchBox.dispatchEvent(new Event('input', { bubbles: true }));
          }
        });

        await new Promise(resolve => setTimeout(resolve, 500));

        // Wait for the search input to be available
        await page.waitForSelector('#moviesDT_filter input[type="search"]', { timeout: 10000 });

        // Type the performer's name into the search box
        await page.type('#moviesDT_filter input[type="search"]', performer.name);

        // Press Enter to search
        await page.keyboard.press('Enter');

        // Wait for search results to load
        await new Promise(resolve => setTimeout(resolve, 3000));

        // Extract movie results for this performer
        const performerMovies = await page.evaluate((performerName) => {
          const results = [];
          const rows = document.querySelectorAll('#moviesDT tbody tr');
          
          rows.forEach((row, index) => {
            const cells = row.querySelectorAll('td');
            
            // Skip empty data rows
            const firstCell = cells[0];
            if (firstCell && firstCell.classList.contains('dataTables_empty')) {
              return;
            }
            
            // Look for the movie link
            let foundLink = null;
            let foundTitle = null;
            
            for (let i = 0; i < cells.length; i++) {
              const link = cells[i].querySelector('a[href*="video/"]');
              if (link) {
                const href = link.getAttribute('href');
                if (href && !href.includes('company/') && !href.includes('performer/')) {
                  foundLink = link;
                  foundTitle = link.textContent.trim();
                  break;
                }
              }
            }
            
            if (foundLink && foundTitle) {
              let url = foundLink.getAttribute('href');
              
              // Make URL absolute if it's relative
              if (url && !url.startsWith('http')) {
                url = 'https://gayeroticvideoindex.com/' + (url.startsWith('/') ? url.substring(1) : url);
              }
              
              if (url) {
                results.push({ title: foundTitle, url });
              }
            }
          });
          
          return results;
        }, performer.name);

        console.log(`     - Found ${performerMovies.length} movie(s) for ${performer.name}`);

        // Add to our map, tracking which performers are in each movie
        performerMovies.forEach(movie => {
          if (!moviesByPerformer.has(movie.url)) {
            moviesByPerformer.set(movie.url, {
              title: movie.title,
              url: movie.url,
              matchedPerformers: [],
              foundVia: performerPage.name // Track which performer match found this
            });
          }
          moviesByPerformer.get(movie.url).matchedPerformers.push(performer.name);
        });
      }

      // Merge results into the main allMoviesMap
      moviesByPerformer.forEach((movieData, url) => {
        if (!allMoviesMap.has(url)) {
          allMoviesMap.set(url, movieData);
        } else {
          // Movie already found via different performer match - merge matched performers
          const existing = allMoviesMap.get(url);
          movieData.matchedPerformers.forEach(p => {
            if (!existing.matchedPerformers.includes(p)) {
              existing.matchedPerformers.push(p);
            }
          });
        }
      });

      console.log(`   - Found ${moviesByPerformer.size} unique movie(s) via ${performerPage.name}`);
      console.log(`✅ Search completed for ${performerPage.name}`);    } catch (error) {
      console.error(`   - ❌ Error searching with ${performerPage.name}:`, error.message);
    } finally {
      // Close the browser
      if (browser) {
        await browser.close();
      }
    }
  } // End of for loop through performer matches

  // Convert map to array and sort by number of matched performers (descending)
  const movies = Array.from(allMoviesMap.values()).sort((a, b) => {
    return b.matchedPerformers.length - a.matchedPerformers.length;
  });

  console.log(`\n📊 FINAL RESULTS: Found ${movies.length} unique movie(s) across all performer matches`);
  
  // Check if movies exist in database by matching on geviUrl or name
  for (const movie of movies) {
    // Try to find existing movie by GEVI URL (most accurate)
    let existingMovie = await prisma.stashGroup.findFirst({
      where: { geviUrl: movie.url }
    });

    // If not found by URL, try fuzzy match on name
    if (!existingMovie) {
      // For matching, only use the part before the colon and before parentheses
      // This handles cases like:
      // - "Hard Luck: The Series" vs "Hard Luck"
      // - "Hard Luck (ChocolateCream)" vs "Hard Luck"
      const titleBeforeColon = movie.title.split(':')[0].trim();
      const titleBeforeParentheses = titleBeforeColon.split('(')[0].trim();
      const cleanTitle = titleBeforeParentheses
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
      
      const allMovies = await prisma.stashGroup.findMany({
        select: { id: true, name: true, geviUrl: true }
      });

      existingMovie = allMovies.find(m => {
        // Also only compare the part before the colon and parentheses in the database title
        const dbTitleBeforeColon = m.name.split(':')[0].trim();
        const dbTitleBeforeParentheses = dbTitleBeforeColon.split('(')[0].trim();
        const cleanDbTitle = dbTitleBeforeParentheses
          .toLowerCase()
          .replace(/\s+/g, ' ')
          .trim();
        return cleanDbTitle === cleanTitle;
      });
      
      if (existingMovie) {
        console.log(`     🎯 Matched movie by title prefix: "${movie.title}" -> "${existingMovie.name}"`);
      }
    }

    if (existingMovie) {
      movie.existingMovieId = existingMovie.id;
      movie.existingMovieName = existingMovie.name;
      console.log(`     ✓ "${movie.title}" matches existing movie: ${existingMovie.name} (ID: ${existingMovie.id})`);
    }
  }

  movies.forEach((movie, idx) => {
    const matchStatus = movie.existingMovieId ? '✓ IN DB' : '✗ NEW';
    console.log(`     ${idx + 1}. [${matchStatus}] "${movie.title}" - ${movie.matchedPerformers.length} performer(s): ${movie.matchedPerformers.join(', ')}`);
  });
  console.log(`✅ Search completed across all performer matches`);

  const enrichedMovies = await Promise.all(movies.map(enrichGeviMovieWithScenes));

  sendSuccess(res, {
    firstPerformer: {
      name: firstPerformerResults[0].name,
      url: firstPerformerResults[0].url
    },
    secondPerformer: allPerformers.length > 1 ? allPerformers[1].name : null,
    allPerformers: allPerformers.map(p => p.name),
    movies: enrichedMovies
  });
}));

// POST /api/stash/scenes/:id/search-gevi-movies-by-title - Search studio's GEVI page for movies by title
router.post('/scenes/:id/search-gevi-movies-by-title', asyncHandler(async (req, res) => {
  const { id } = req.params;

  console.log('🎬 [GEVI Movie Search by Title] Starting movie search for scene:', id);

  // Get the scene with studio info
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      studioObject: true
    }
  });

  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }

  if (!scene.studioObject || !scene.studioObject.geviUrl) {
    return sendBadRequest(res, 'Studio must have a GEVI URL set to search by title');
  }

  if (!scene.title) {
    return sendBadRequest(res, 'Scene must have a title to search');
  }

  const studioGeviUrl = scene.studioObject.geviUrl;
  const sceneTitle = scene.title;

  console.log(`   - Studio: ${scene.studioObject.name}`);
  console.log(`   - Studio GEVI URL: ${studioGeviUrl}`);
  console.log(`   - Scene title: ${sceneTitle}`);

  // Strip common scene number patterns from title for movie search
  // Movies typically don't include "Scene X" in their titles
  let searchTitle = sceneTitle
    .replace(/\s*[-–—:]\s*Scene\s+\d+\s*$/i, '')  // Remove "- Scene 2" at end
    .replace(/\s*[-–—:]\s*Part\s+\d+\s*$/i, '')   // Remove "- Part 2" at end
    .replace(/\s*[-–—:]\s*Episode\s+\d+\s*$/i, '') // Remove "- Episode 2" at end
    .replace(/\s*\(\s*Scene\s+\d+\s*\)\s*$/i, '')  // Remove "(Scene 2)" at end
    .replace(/\s*#\d+\s*$/i, '')                    // Remove "#2" at end
    .trim();

  console.log(`   - Search title (scene number stripped): "${searchTitle}"`);

  // Launch Puppeteer browser
  const puppeteer = require('puppeteer');
  
  const browser = await puppeteer.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const page = await browser.newPage();
  await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36');
  
  console.log(`   - Loading GEVI homepage...`);
  await page.goto('https://gayeroticvideoindex.com', { 
    waitUntil: 'networkidle2',
    timeout: 30000
  });

  console.log(`   - Looking for Enter button...`);
  
  // Wait for and click the Enter button if present
  try {
    const enterButtonClicked = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll('button, a, input[type="submit"]'));
      const enterButton = buttons.find(el => 
        el.textContent.trim().toLowerCase() === 'enter' ||
        el.value?.toLowerCase() === 'enter'
      );

      if (enterButton) {
        enterButton.click();
        return true;
      }
      return false;
    });

    if (enterButtonClicked) {
      console.log(`   - ✅ Clicked Enter button`);
      await new Promise(resolve => setTimeout(resolve, 2000));
    } else {
      console.log(`   - ℹ️  No Enter button found, proceeding...`);
    }
  } catch (error) {
    console.log(`   - ℹ️  Enter button handling:`, error.message);
  }

  console.log(`   - Navigating to studio page...`);
  await page.goto(studioGeviUrl, { 
    waitUntil: 'networkidle2',
    timeout: 30000
  });

  console.log(`   - Page loaded, looking for Movies tab...`);
  
  await new Promise(resolve => setTimeout(resolve, 2000));

  // Click on the Movies tab
  const moviesTabClicked = await page.evaluate(() => {
    const selectors = [
      'button[sectionid="movies"]',
      '[sectionid="movies"]',
      'a[href="#movies"]',
      'a[href="#moviesDT"]'
    ];

    for (const selector of selectors) {
      try {
        const element = document.querySelector(selector);
        if (element) {
          element.click();
          return true;
        }
      } catch (e) {}
    }

    const buttons = Array.from(document.querySelectorAll('button, a'));
    const moviesButton = buttons.find(el => 
      el.textContent.trim().toLowerCase() === 'movies' ||
      el.getAttribute('sectionid') === 'movies'
    );

    if (moviesButton) {
      moviesButton.click();
      return true;
    }

    return false;
  });

  if (moviesTabClicked) {
    console.log(`   - ✅ Clicked Movies tab`);
  } else {
    console.log(`   - ⚠️  Could not find Movies tab`);
  }

  await new Promise(resolve => setTimeout(resolve, 2000));

  console.log(`   - Searching for title: "${sceneTitle}"`);

  // Clear the search box
  console.log(`   - Clearing search box...`);
  await page.evaluate(() => {
    const searchBox = document.querySelector('#moviesDT_filter input[type="search"]');
    if (searchBox) {
      searchBox.value = '';
      searchBox.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });

  await new Promise(resolve => setTimeout(resolve, 500));

  // Wait for and type into the search input
  console.log(`   - Waiting for search input...`);
  await page.waitForSelector('#moviesDT_filter input[type="search"]', { timeout: 10000 });
  
  console.log(`   - Typing title into search box: "${sceneTitle}"`);
  await page.type('#moviesDT_filter input[type="search"]', sceneTitle, { delay: 50 });
  
  console.log(`   - Pressing Enter to search...`);
  await page.keyboard.press('Enter');

  console.log(`   - Waiting for search results...`);
  await new Promise(resolve => setTimeout(resolve, 3000));

  // Extract movie results
  const movies = await page.evaluate(() => {
    const results = [];
    const rows = document.querySelectorAll('#moviesDT tbody tr');
    
    rows.forEach((row) => {
      const cells = row.querySelectorAll('td');
      
      if (cells[0] && cells[0].classList.contains('dataTables_empty')) {
        return;
      }
      
      if (cells.length >= 2) {
        const titleCell = cells[1];
        const link = titleCell.querySelector('a');
        
        if (link && link.href) {
          const title = link.textContent.trim();
          const url = link.href;
          
          results.push({
            title: title,
            url: url
          });
        }
      }
    });
    
    return results;
  });

  await browser.close();

  console.log(`   - Found ${movies.length} movie(s) matching title`);

  // Check against local database
  const localMovies = await prisma.stashGroup.findMany({
    select: {
      id: true,
      name: true,
      geviUrl: true
    }
  });

  for (const movie of movies) {
    const existingMovie = localMovies.find(m => {
      if (m.geviUrl === movie.url) return true;
      
      // For matching, only use the part before the colon and before parentheses
      const dbTitleBeforeColon = m.name.split(':')[0].trim();
      const dbTitleBeforeParentheses = dbTitleBeforeColon.split('(')[0].trim();
      const cleanDbTitle = dbTitleBeforeParentheses
        .toLowerCase()
        .replace(/[^\w\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      
      const titleBeforeColon = movie.title.split(':')[0].trim();
      const titleBeforeParentheses = titleBeforeColon.split('(')[0].trim();
      const cleanTitle = titleBeforeParentheses
        .toLowerCase()
        .replace(/[^\w\s]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      
      return cleanDbTitle === cleanTitle;
    });

    if (existingMovie) {
      movie.existingMovieId = existingMovie.id;
      movie.existingMovieName = existingMovie.name;
      console.log(`     ✓ "${movie.title}" matches existing movie: ${existingMovie.name}" (ID: ${existingMovie.id})`);
    }
  }

  movies.forEach((movie, idx) => {
    const matchStatus = movie.existingMovieId ? '✓ IN DB' : '✗ NEW';
    console.log(`     ${idx + 1}. [${matchStatus}] "${movie.title}"`);
  });

  console.log(`✅ Search completed for studio: ${scene.studioObject.name}`);

  const enrichedMovies = await Promise.all(movies.map(enrichGeviMovieWithScenes));

  sendSuccess(res, {
    studio: {
      name: scene.studioObject.name,
      url: studioGeviUrl
    },
    searchTitle: sceneTitle,
    movies: enrichedMovies,
    searchMethod: 'title'
  });
}));

// DELETE /api/stash/scenes/:sceneId/performers/:performerId - Remove performer from scene
router.delete('/scenes/:sceneId/performers/:performerId', asyncHandler(async (req, res) => {
  const { sceneId, performerId } = req.params;

  console.log(`🗑️ [REMOVE PERFORMER] Removing performer ${performerId} from scene ${sceneId}`);

  // Initialize Stash sync service if not already initialized
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  const syncService = stashSyncServiceOptimized || stashSyncService;

  // Get current scene data to determine the updated performer list
  const scene = await prisma.stashScene.findUnique({
    where: { id: sceneId },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });

  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }

  // Check if performer is actually in the scene
  const performerInScene = scene.performers.find(p => p.performerId === performerId);
  if (!performerInScene) {
    return sendBadRequest(res, 'Performer not found in scene');
  }

  // Update in Stash first (if configured)
  if (syncService) {
    try {
      await syncService.ensureConfigLoaded();
      console.log('   🔄 Updating in Stash via GraphQL...');
      
      // Get the updated list of performer IDs (excluding the one we're removing)
      const updatedPerformerIds = scene.performers
        .filter(p => p.performerId !== performerId)
        .map(p => p.performerId);

      const mutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            performers {
              id
              name
            }
          }
        }
      `;
      
      const variables = {
        input: {
          id: sceneId,
          performer_ids: updatedPerformerIds
        }
      };

      console.log('   - Updated performer IDs:', updatedPerformerIds);

      const result = await syncService.makeGraphQLRequest(mutation, variables);
      
      if (!result || !result.sceneUpdate) {
        console.error('   ❌ Invalid response from Stash:', JSON.stringify(result, null, 2));
        throw new Error('Invalid response from Stash');
      }

      console.log('   ✅ Stash updated successfully');
      console.log('   - Scene now has', result.sceneUpdate.performers.length, 'performer(s)');
    } catch (error) {
      console.error('❌ Failed to remove performer from scene in Stash:', error.message);
      // Don't return error - continue with local DB update
      console.warn('⚠️  Continuing with local database update...');
    }
  } else {
    console.warn('⚠️ Stash service not available, skipping Stash update');
  }

  // Remove from local database
  console.log('   💾 Removing from local database...');
  await prisma.stashScenePerformer.delete({
    where: {
      sceneId_performerId: {
        sceneId,
        performerId
      }
    }
  });

  console.log('   ✅ Performer removed from scene successfully');

  // Return updated scene data
  const updatedScene = await prisma.stashScene.findUnique({
    where: { id: sceneId },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });

  sendSuccess(res, updatedScene);
}));

// POST /api/stash/scenes/:id/performers - Add a performer to a scene
router.post('/scenes/:id/performers', asyncHandler(async (req, res) => {
  const { id: sceneId } = req.params;
  const { performerId } = req.body;

  console.log(`➕ [ADD PERFORMER] Adding performer ${performerId} to scene ${sceneId}`);

  validateRequiredFieldsDirect(req.body, ['performerId']);

  // Check if scene exists
  const scene = await prisma.stashScene.findUnique({
    where: { id: sceneId },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });

  if (!scene) {
    return sendNotFound(res, 'Scene not found');
  }

  // Check if performer exists
  const performer = await prisma.stashPerformer.findUnique({
    where: { id: performerId }
  });

  if (!performer) {
    return sendNotFound(res, 'Performer not found');
  }

  // Check if performer is already in the scene
  const existingLink = scene.performers.find(sp => sp.performerId === performerId);
  if (existingLink) {
    return sendBadRequest(res, 'Performer is already in this scene');
  }

  // Add performer to scene in local database
  await prisma.stashScenePerformer.create({
    data: {
      sceneId: sceneId,
      performerId: performerId
    }
  });

  console.log(`   ✅ Added performer ${performer.name} to scene locally`);

  // Update in Stash via GraphQL
  // Note: In our schema, the 'id' field IS the Stash ID (no separate stashId field)
  if (scene.id && performer.id) {
    try {
      let stashService = getActiveSyncService();
      
      // If service not initialized, try to initialize it
      if (!stashService) {
        console.log('   📡 Stash service not initialized, initializing now...');
        await initializeStashSyncService();
        stashService = getActiveSyncService();
      }
      
      if (!stashService) {
        console.warn('   ⚠️ Stash service not available - skipping Stash update');
        console.warn('   ℹ️  Performer added to local database only');
        const updatedScene = await prisma.stashScene.findUnique({
          where: { id: sceneId },
          include: {
            performers: {
              include: {
                performer: true,
                tags: {
                  include: {
                    tag: true
                  }
                }
              }
            }
          }
        });
        return sendSuccess(res, updatedScene);
      }
      
      console.log(`   📝 Preparing Stash update:`);
      console.log(`      - Scene ID: ${scene.id}`);
      console.log(`      - Performer ID: ${performer.id}`);
      console.log(`      - Performer Name: ${performer.name}`);
      
      // Get current performer IDs from scene (using performer.id, not performer.stashId)
      const currentPerformerIds = scene.performers.map(sp => sp.performer.id).filter(Boolean);
      console.log(`      - Current performers in scene: ${currentPerformerIds.length}`);
      console.log(`      - Current performer IDs: [${currentPerformerIds.join(', ')}]`);
      
      // Add new performer ID
      const updatedPerformerIds = [...currentPerformerIds, performer.id];
      console.log(`      - Updated performer IDs: [${updatedPerformerIds.join(', ')}]`);
      
      const updateMutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            performers { id name }
          }
        }
      `;

      console.log(`   🚀 Sending GraphQL mutation to Stash...`);
      const data = await stashService.makeGraphQLRequest(updateMutation, {
        input: {
          id: scene.id,
          performer_ids: updatedPerformerIds
        }
      });
      
      const result = data ? { sceneUpdate: data.sceneUpdate } : null;

      if (result && result.sceneUpdate) {
        console.log(`   ✅ Successfully updated scene in Stash`);
        console.log(`      - Scene ID: ${result.sceneUpdate.id}`);
        console.log(`      - Performers now in scene: ${result.sceneUpdate.performers?.length || 0}`);
        if (result.sceneUpdate.performers) {
          result.sceneUpdate.performers.forEach(p => {
            console.log(`        - ${p.name} (${p.id})`);
          });
        }
      } else {
        console.error(`   ⚠️ Unexpected response from Stash:`, result);
      }
    } catch (stashError) {
      console.error('   ❌ Failed to update Stash:', stashError.message);
      console.error('   Stack:', stashError.stack);
      // Continue anyway - local database is updated
    }
  } else {
    console.warn(`   ⚠️ Cannot update in Stash - missing IDs:`);
    console.warn(`      - Scene ID: ${scene.id || 'MISSING'}`);
    console.warn(`      - Performer ID: ${performer.id || 'MISSING'}`);
    console.warn(`      - Performer Name: ${performer.name}`);
  }

  // Return updated scene
  const updatedScene = await prisma.stashScene.findUnique({
    where: { id: sceneId },
    include: {
      performers: {
        include: {
          performer: true,
          tags: {
            include: {
              tag: true
            }
          }
        }
      }
    }
  });

  sendSuccess(res, updatedScene);
}));

// POST /api/stash/scenes/:id/tags - Add tags to a scene
router.post('/scenes/:id/tags', asyncHandler(async (req, res) => {
  const { id: sceneId } = req.params;
  const { tagIds } = req.body;

  console.log(`🏷️ POST /scenes/:id/tags - Adding tags to scene ${sceneId}:`, tagIds);

  if (!Array.isArray(tagIds) || tagIds.length === 0) {
    return sendBadRequest(res, 'tagIds must be a non-empty array');
  }

  // Check if scene exists
  const scene = await prisma.stashScene.findUnique({
    where: { id: sceneId }
  });

  if (!scene) {
    return sendNotFound(res, 'Scene not found');
  }

  // Verify all tags exist
  const tags = await prisma.stashTag.findMany({
    where: { id: { in: tagIds } }
  });

  console.log(`🔍 Tags verification for scene:`, {
    requestedTags: tagIds,
    foundTags: tags.map(t => ({ id: t.id, name: t.name })),
    requestedCount: tagIds.length,
    foundCount: tags.length
  });

  if (tags.length !== tagIds.length) {
    return sendBadRequest(res, 'One or more tag IDs are invalid', {
      requestedTags: tagIds,
      foundTags: tags.map(t => t.id),
      missingTags: tagIds.filter(id => !tags.find(t => t.id === id))
    });
  }

  // Add tags to scene in local database (skip duplicates)
  const createdTags = [];
  for (const tagId of tagIds) {
    const existing = await prisma.stashSceneTag.findUnique({
      where: {
        sceneId_tagId: {
          sceneId: sceneId,
          tagId: tagId
        }
      }
    });

    if (!existing) {
      const created = await prisma.stashSceneTag.create({
        data: {
          sceneId: sceneId,
          tagId: tagId
        },
        include: {
          tag: true
        }
      });
      console.log(`✅ Added tag "${created.tag.name}" to scene ${sceneId}`);
      createdTags.push(created);
    } else {
      console.log(`⏭️ Tag ${tagId} already on scene ${sceneId}`);
    }
  }

  // Update in Stash via GraphQL
  if (scene.id) {
    try {
      const syncService = getActiveSyncService();
      
      // Get all current tags for the scene
      const allSceneTags = await prisma.stashSceneTag.findMany({
        where: { sceneId: sceneId }
      });
      
      const allTagIds = allSceneTags.map(st => st.tagId);
      
      const mutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            tags {
              id
              name
            }
          }
        }
      `;

      const variables = {
        input: {
          id: scene.id,
          tag_ids: allTagIds
        }
      };

      console.log(`🔄 Updating scene tags in Stash:`, variables);

      const data = await syncService.makeGraphQLRequest(mutation, variables);
      
      if (data?.sceneUpdate) {
        console.log(`✅ Successfully updated scene tags in Stash - now has ${data.sceneUpdate.tags?.length || 0} tags`);
      }
    } catch (stashError) {
      console.error('⚠️ Failed to update tags in Stash:', stashError.message);
      // Continue anyway - local database is updated
    }
  }

  console.log(`✅ Added ${createdTags.length} tags to scene ${sceneId}`);

  sendSuccess(res, {
    message: `Added ${createdTags.length} tag(s) to scene`,
    sceneId: sceneId,
    addedTags: createdTags
  });
}));

// POST /api/stash/scenes/:sceneId/performers/:performerId/tags - Add tags to performer-scene relationship
router.post('/scenes/:sceneId/performers/:performerId/tags', asyncHandler(async (req, res) => {
  const { sceneId, performerId } = req.params;
  const { tagIds } = req.body;

  console.log(`🏷️ POST /scenes/:sceneId/performers/:performerId/tags - Adding tags to performer ${performerId} in scene ${sceneId}:`, tagIds);

  if (!Array.isArray(tagIds) || tagIds.length === 0) {
    return sendBadRequest(res, 'tagIds must be a non-empty array');
  }

  // Check if scene and performer exist
  const scene = await prisma.stashScene.findUnique({
    where: { id: sceneId }
  });

  if (!scene) {
    return sendNotFound(res, 'Scene not found');
  }

  const performer = await prisma.stashPerformer.findUnique({
    where: { id: performerId }
  });

  if (!performer) {
    return sendNotFound(res, 'Performer not found');
  }

  // Check if performer is in the scene
  const scenePerformer = await prisma.stashScenePerformer.findUnique({
    where: {
      sceneId_performerId: {
        sceneId: sceneId,
        performerId: performerId
      }
    }
  });

  if (!scenePerformer) {
    return sendBadRequest(res, 'Performer is not in this scene');
  }

  // Verify all tags exist
  const tags = await prisma.stashTag.findMany({
    where: { id: { in: tagIds } }
  });

  if (tags.length !== tagIds.length) {
    return sendBadRequest(res, 'One or more tag IDs are invalid');
  }

  // Add tags to performer-scene relationship (skip duplicates)
  const createdTags = [];
  for (const tagId of tagIds) {
    const existing = await prisma.stashScenePerformerTag.findUnique({
      where: {
        sceneId_performerId_tagId: {
          sceneId: sceneId,
          performerId: performerId,
          tagId: tagId
        }
      }
    });

    if (!existing) {
      const created = await prisma.stashScenePerformerTag.create({
        data: {
          sceneId: sceneId,
          performerId: performerId,
          tagId: tagId
        },
        include: {
          tag: true
        }
      });
      console.log(`✅ Added tag "${created.tag.name}" to performer ${performerId} in scene ${sceneId}`);
      createdTags.push(created);
    } else {
      console.log(`⏭️ Tag ${tagId} already on performer ${performerId} in scene ${sceneId}`);
    }
  }

  console.log(`✅ Added ${createdTags.length} tags to performer ${performerId} in scene ${sceneId}`);

  sendSuccess(res, {
    message: `Added ${createdTags.length} tag(s) to performer in scene`,
    sceneId: sceneId,
    performerId: performerId,
    addedTags: createdTags
  });
}));

// POST /api/stash/scenes/:sceneId/performers/:performerId/swap - Swap performer with another
router.post('/scenes/:sceneId/performers/:performerId/swap', asyncHandler(async (req, res) => {
  const { sceneId, performerId: oldPerformerId } = req.params;
  const { newPerformerId } = req.body;

  console.log(`🔄 [SWAP PERFORMER] Swapping performer in scene ${sceneId}`);
  console.log(`   - Old: ${oldPerformerId} → New: ${newPerformerId}`);

  validateRequiredFieldsDirect(req.body, ['newPerformerId']);

  // Perform the swap
  const result = await performerSwapService.swapPerformerInScene(
    sceneId,
    oldPerformerId,
    newPerformerId,
    prisma
  );

  // Return updated scene data with performers
  const updatedScene = await prisma.stashScene.findUnique({
    where: { id: sceneId },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });

  sendSuccess(res, {
    scene: updatedScene,
    swap: result
  });
}));

// ============================================================================
// GENERIC SCRAPER ROUTES
// ============================================================================

// GET /api/stash/scenes/:id/available-scrapers - Get available scrapers for a scene's URLs
router.get('/scenes/:id/available-scrapers', asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  console.log(`🔍 [Available Scrapers] Checking available scrapers for scene: ${id}`);
  
  // Ensure sync service is initialized
  await initializeStashSyncService();
  
  // Fetch scene with URLs and studio info
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      studioObject: {
        select: {
          id: true,
          name: true,
          scraperName: true,
          url: true
        }
      }
    }
  });
  
  if (!scene) {
    return sendNotFound(res, 'Scene not found');
  }
  
  // Collect all URLs
  const urls = [];
  if (scene.url) urls.push(scene.url);
  if (scene.episodeUrls) {
    try {
      const parsedUrls = typeof scene.episodeUrls === 'string' 
        ? JSON.parse(scene.episodeUrls) 
        : scene.episodeUrls;
      if (Array.isArray(parsedUrls)) {
        // Handle both formats: plain strings and objects with url property
        parsedUrls.forEach(urlItem => {
          if (typeof urlItem === 'string') {
            urls.push(urlItem);
          } else if (urlItem && urlItem.url) {
            urls.push(urlItem.url);
          }
        });
      }
    } catch (e) {
      console.warn('   - Failed to parse episodeUrls:', e.message);
    }
  }
  
  console.log(`   - Found ${urls.length} URL(s) to check:`, urls);
  
  // Use global scraper registry
  const registry = await getScraperRegistry();
  
  console.log(`   - Registry has ${registry.scrapers.length} scrapers loaded`);
  
  // Debug: Check each URL against each scraper
  urls.forEach(url => {
    console.log(`   - Checking URL: ${url}`);
    registry.scrapers.forEach(scraper => {
      const canHandle = scraper.canHandle(url);
      console.log(`     - ${scraper.siteName}: ${canHandle ? '✅ MATCH' : '❌ no match'}`);
      if (scraper.sceneUrlPatterns) {
        console.log(`       Patterns: ${scraper.sceneUrlPatterns.join(', ')}`);
      }
    });
  });
  
  // Get available scrapers from URLs
  const availableScrapers = registry.getAvailableScrapers(urls);
  
  // Add studio's YAML scraper if configured and not already included
  if (scene.studioObject?.scraperName) {
    console.log(`   - Studio has YAML scraper: ${scene.studioObject.scraperName}`);
    
    const studioScraper = registry.scrapers.find(s => s.siteName === scene.studioObject.scraperName);
    if (studioScraper) {
      // Check if this scraper is already in the list
      const alreadyIncluded = availableScrapers.some(s => s.scraper.siteName === scene.studioObject.scraperName);
      
      if (!alreadyIncluded) {
        console.log(`   - Adding studio scraper to available scrapers: ${scene.studioObject.scraperName}`);
        availableScrapers.push({
          name: studioScraper.name,
          scraper: studioScraper,
          url: scene.studioObject.url || '' // Use studio URL as placeholder
        });
      } else {
        console.log(`   - Studio scraper already included from URL matching`);
      }
    } else {
      console.warn(`   - Studio scraper "${scene.studioObject.scraperName}" not found in registry`);
    }
  }
  
  // Add stash-box endpoints as fragment scrapers - ALWAYS show them
  try {
    const stashBoxConfig = await stashSyncService.getConfiguration();
    const stashBoxes = stashBoxConfig?.stashBoxes || [];
    
    console.log(`   - Found ${stashBoxes.length} configured stash-box endpoint(s)`);
    
    if (stashBoxes.length > 0) {
      stashBoxes.forEach((box, index) => {
        const displayName = box.name || `Stash-Box #${index + 1}`;
        console.log(`   - Adding stash-box: ${displayName} (${box.endpoint})`);
        
        availableScrapers.push({
          name: displayName,
          type: 'stash-box',
          endpoint: box.endpoint,
          supportedScrapes: ['fragment', 'query'],
          configured: true
        });
      });
    } else {
      // No stash-box endpoints configured - add a placeholder to make feature discoverable
      console.log(`   - No stash-box endpoints configured, adding unconfigured placeholder`);
      availableScrapers.push({
        name: 'Stash-Box (Not Configured)',
        type: 'stash-box',
        endpoint: null,
        supportedScrapes: ['fragment', 'query'],
        configured: false
      });
    }
  } catch (error) {
    console.warn('   - Failed to fetch stash-box configuration:', error.message);
    // Still add unconfigured placeholder on error
    availableScrapers.push({
      name: 'Stash-Box (Not Configured)',
      type: 'stash-box',
      endpoint: null,
      supportedScrapes: ['fragment', 'query'],
      configured: false
    });
  }
  
  console.log(`   - Found ${availableScrapers.length} available scraper(s):`, 
    availableScrapers.map(s => s.name).join(', '));
  
  sendSuccess(res, {
    sceneId: id,
    urls,
    scrapers: availableScrapers.map(s => {
      // Check if this is a stash-box scraper (has type and endpoint but no scraper object)
      if (s.type === 'stash-box') {
        return {
          name: s.name,
          siteName: s.name, // Use name as siteName for consistency
          endpoint: s.endpoint,
          type: 'stash-box',
          isStashBox: true,
          configured: s.configured !== false, // Default to true for backwards compatibility
          supportedScrapes: s.supportedScrapes
        };
      }
      
      // Otherwise it's a YAML scraper (has scraper object)
      return {
        name: s.name,
        siteName: s.scraper.siteName,
        url: s.url,
        type: s.scraper.constructor.name,
        isStashNative: s.scraper.constructor.name === 'StashNativeScraperService'
      };
    })
  });
}));

const collectStashBoxAliasTerms = (value) => {
  if (!value) return [];

  if (Array.isArray(value)) {
    return value.flatMap((entry) => collectStashBoxAliasTerms(entry));
  }

  if (typeof value === 'string') {
    return value
      .split(',')
      .map((term) => term.trim())
      .filter(Boolean);
  }

  if (typeof value === 'object') {
    return [value.name, value.alias, value.aliases]
      .flatMap((entry) => collectStashBoxAliasTerms(entry))
      .filter(Boolean);
  }

  return [];
};

const collectScenePerformerSearchTerms = (sceneWithPerformers = null) => {
  const performers = sceneWithPerformers?.performers || [];
  const terms = [];

  performers.forEach((entry) => {
    const performer = entry?.performer || entry || {};
    const primaryName = performer.name || entry?.name || '';
    const aliases = collectStashBoxAliasTerms(performer.alias || performer.aliases || []);

    [primaryName, ...aliases]
      .map((term) => String(term || '').trim())
      .filter(Boolean)
      .forEach((term) => {
        if (!terms.includes(term)) {
          terms.push(term);
        }
      });
  });

  return terms;
};

const buildStashBoxSearchQuery = (primaryTerms = [], aliasTerms = []) => {
  // Strip parenthetical disambiguations like "(us)" before querying — stash-boxes can't match them.
  const stripDisambig = (term) => String(term || '').replace(/\s*\([^)]*\)\s*$/, '').trim();

  const uniqueTerms = [...new Set(
    [...primaryTerms, ...aliasTerms]
      .map((term) => stripDisambig(term))
      .filter(Boolean)
  )];

  return uniqueTerms.join(' ');
};

const buildStashBoxSingleQuery = (performers = []) => {
  const stripDisambig = (term) => String(term || '').replace(/\s*\([^)]*\)\s*$/, '').trim();

  const terms = performers
    .flatMap((entry) => {
      const performer = entry?.performer || entry || {};
      const primaryName = performer.name || entry?.name || '';
      const aliases = collectStashBoxAliasTerms(performer.alias || performer.aliases || []);
      return [primaryName, ...aliases];
    })
    .map((term) => stripDisambig(term))
    .filter(Boolean);

  return [...new Set(terms)].join(' ');
};

const normalizeStashBoxName = (value) => {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '')
    .trim();
};

const createStashBoxNameVariants = (value) => {
  const variants = new Set();
  const raw = String(value || '').trim();
  if (!raw) return variants;

  const parts = raw
    .split(/[|/;,]+/)
    .map((part) => part.trim())
    .filter(Boolean);

  parts.forEach((part) => {
    variants.add(part.toLowerCase());
    variants.add(normalizeStashBoxName(part));
  });

  return variants;
};

const collectStashBoxNameVariants = (value) => {
  const variants = new Set();

  if (!value) return variants;

  if (Array.isArray(value)) {
    value.forEach((entry) => {
      if (typeof entry === 'string') {
        createStashBoxNameVariants(entry).forEach((variant) => variants.add(variant));
      } else if (entry) {
        [entry.name, entry.alias, entry.aliases].forEach((candidate) => {
          collectStashBoxNameVariants(candidate).forEach((variant) => variants.add(variant));
        });
      }
    });
    return variants;
  }

  if (typeof value === 'string') {
    createStashBoxNameVariants(value).forEach((variant) => variants.add(variant));
    return variants;
  }

  if (typeof value === 'object') {
    [value.name, value.alias, value.aliases].forEach((candidate) => {
      collectStashBoxNameVariants(candidate).forEach((variant) => variants.add(variant));
    });
  }

  return variants;
};

const collectPerformerNameCandidates = (value) => {
  const collected = [];
  const seen = new Set();

  const visit = (candidate) => {
    if (!candidate) return;

    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        collected.push(trimmed);
      }
      return;
    }

    if (Array.isArray(candidate)) {
      candidate.forEach((entry) => visit(entry));
      return;
    }

    if (typeof candidate === 'object') {
      const performerData = candidate?.performer || candidate || {};
      [performerData.name, performerData.alias, performerData.aliases, candidate?.name, candidate?.alias, candidate?.aliases]
        .forEach((entry) => visit(entry));
    }
  };

  visit(value);
  return collected;
};

const extractGeviUrlFromValue = (value) => {
  const candidates = [];

  const addCandidate = (candidate) => {
    if (!candidate) return;

    if (typeof candidate === 'string') {
      candidates.push(candidate);
      return;
    }

    if (Array.isArray(candidate)) {
      candidate.forEach((entry) => addCandidate(entry));
      return;
    }

    if (typeof candidate === 'object') {
      [candidate.geviUrl, candidate.gevi_url, candidate.url, candidate.sourceUrl, candidate.source_url, candidate.externalUrl]
        .forEach((entry) => addCandidate(entry));
    }
  };

  addCandidate(value);

  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (trimmed.includes('gayeroticvideoindex.com')) return trimmed;
    if (trimmed.includes('gevi')) return trimmed;
  }

  return null;
};

const collectPerformerNameVariants = (value) => {
  const variants = new Set();

  if (!value) return variants;

  if (typeof value === 'string') {
    collectStashBoxNameVariants(value).forEach((variant) => variants.add(variant));
    return variants;
  }

  if (Array.isArray(value)) {
    value.forEach((entry) => {
      collectPerformerNameVariants(entry).forEach((variant) => variants.add(variant));
    });
    return variants;
  }

  if (typeof value === 'object') {
    const performerData = value?.performer || value || {};
    [performerData.name, performerData.alias, performerData.aliases, value?.name, value?.alias, value?.aliases]
      .forEach((candidate) => {
        collectStashBoxNameVariants(candidate).forEach((variant) => variants.add(variant));
      });
  }

  return variants;
};

const matchesAllScenePerformers = (scene, requiredPerformers = []) => {
  if (!Array.isArray(scene?.performers) || scene.performers.length === 0) {
    return requiredPerformers.length === 0;
  }

  const normalizedScenePerformers = (scene.performers || []).map((entry) => collectPerformerNameVariants(entry));

  const normalizedRequired = requiredPerformers
    .map((performer) => collectPerformerNameVariants(performer))
    .filter((variants) => variants.size > 0);

  if (normalizedRequired.length === 0) {
    return true;
  }

  return normalizedRequired.every((requiredVariants) => {
    return normalizedScenePerformers.some((sceneVariants) => {
      return [...requiredVariants].some((requiredVariant) => {
        return [...sceneVariants].some((sceneVariant) => {
          return sceneVariant === requiredVariant || sceneVariant === normalizeStashBoxName(requiredVariant);
        });
      });
    });
  });
};

const findMatchingStashBoxSceneResults = async (stashSyncService, queries, source, performerNames = []) => {
  for (const query of queries) {
    if (!query) continue;

    try {
      const results = await stashSyncService.scrapeSingleScene({ query }, source);
      const normalizedResults = Array.isArray(results) ? results : [];
      const filteredResults = normalizedResults.filter((scene) => matchesAllScenePerformers(scene, performerNames));

      if (filteredResults.length > 0) {
        return filteredResults;
      }
    } catch (error) {
      console.warn(`⚠️ Failed stash-box query "${query}":`, error.message);
    }
  }

  return [];
};

// POST /api/stash/scenes/:id/scrape-stashbox - Scrape scene using stash-box fragment scraping
router.post('/scenes/:id/scrape-stashbox', asyncHandler(async (req, res) => {
  console.log('🚨 [Stash-Box Route] scrape-stashbox endpoint hit', {
    sceneId: req.params.id,
    body: req.body
  });

  const { id } = req.params;
  const { endpoint, searchType, query } = req.body;
  
  if (!endpoint) {
    return sendBadRequest(res, 'Stash-box endpoint is required');
  }
  
  console.log(`🔍 [Stash-Box Scrape] Scraping scene ${id} from ${endpoint}`);
  console.log(`   - Search type: ${searchType || 'scene_id'}`);
  if (query) console.log(`   - Search query: ${query}`);
  
  // Fetch the scene with all its data
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      studioObject: true,
      performers: {
        include: {
          performer: true
        }
      },
      tags: {
        include: {
          tag: true
        }
      }
    }
  });
  
  if (!scene) {
    return sendNotFound(res, 'Scene not found');
  }
  
  // Ensure sync service is initialized
  await initializeStashSyncService();
  
  try {
    // Use the legacy sync service (not optimized) as it has scrapeSingleScene method
    if (!stashSyncService) {
      throw new Error('Stash sync service not initialized');
    }
    
    const source = {
      stash_box_endpoint: endpoint
    };
    
    const sceneHasPerformers = Array.isArray(scene.performers) && scene.performers.length > 0;
    const performerEntries = (scene.performers || []).map((entry) => entry?.performer || entry || {});

    let input;
    let searchQueries = [];
    
    // Determine input based on search type
    if (searchType === 'title') {
      const performerQuery = buildStashBoxSingleQuery(performerEntries);
      const titleQuery = query || scene.title;
      searchQueries = [buildStashBoxSearchQuery([titleQuery], [performerQuery])];
      input = { query: searchQueries[0] };
      console.log(`📤 Searching by title with alias-aware query`);
    } else if (searchType === 'performers') {
      const performerQuery = buildStashBoxSingleQuery(performerEntries);
      searchQueries = [...new Set([query, performerQuery].filter(Boolean))];
      input = { query: searchQueries[0] };
      console.log(`📤 Searching by performers with alias-aware query`);
    } else {
      // Default: fragment scraping using scene_id
      input = { scene_id: scene.id.toString() };
      console.log('📤 Sending fragment scrape request for scene:', {
        id: scene.id,
        title: scene.title,
        studio: scene.studioObject?.name
      });
    }

    const configuredEndpoints = [];
    let endpointCandidates = [];
    if (!sceneHasPerformers) {
      try {
        const stashBoxConfig = await stashSyncService.getConfiguration();
        configuredEndpoints.push(...(stashBoxConfig?.stashBoxes || []));
      } catch (error) {
        console.warn('⚠️ Failed to load configured stash-box endpoints for fallback workflow:', error.message);
      }

      endpointCandidates = buildStashBoxEndpointCandidates(endpoint, configuredEndpoints);
      if (endpointCandidates.length === 0) {
        endpointCandidates.push({ endpoint, name: 'selected' });
      }
      console.log(`📦 [Stash-Box Debug] No performers on scene; using ${endpointCandidates.length} stash-box endpoint(s) for fragment + fallback workflow`, {
        sceneId: scene.id,
        sceneTitle: scene.title,
        selectedEndpoint: endpoint,
        configuredEndpoints: configuredEndpoints.map((entry) => entry?.name || entry?.endpoint || entry),
        endpointCandidates: endpointCandidates.map((entry) => ({ endpoint: entry.endpoint, name: entry.name }))
      });
    } else {
      endpointCandidates = [{ endpoint, name: 'selected' }];
      console.log(`📦 [Stash-Box Debug] Scene has performers; using only selected endpoint`, {
        sceneId: scene.id,
        sceneTitle: scene.title,
        performerCount: performerEntries.length,
        endpointCandidates: endpointCandidates.map((entry) => ({ endpoint: entry.endpoint, name: entry.name }))
      });
    }

    const aggregatedResults = [];
    const seenResultKeys = new Set();
    const emptyEndpointCandidates = [];

    const addAggregatedResult = (result, sourceName, sourceEndpoint) => {
      if (!result || typeof result !== 'object') return;

      const resultKey = [
        result?.id,
        result?.title,
        result?.url,
        result?.sourceUrl,
        sourceEndpoint,
        typeof result?.studio === 'object' ? result?.studio?.name : result?.studio,
        result?.image
      ].filter(Boolean).join('::');

      if (!resultKey || seenResultKeys.has(resultKey)) return;
      seenResultKeys.add(resultKey);

      aggregatedResults.push({
        ...result,
        sourceName,
        sourceEndpoint
      });
    };

    const enrichResultWithGevi = async (result, sourceName, sourceEndpoint) => {
      const candidateResult = {
        ...result,
        sourceName,
        sourceEndpoint
      };

      if (!shouldAttemptGeviFollowUp(candidateResult)) {
        return candidateResult;
      }

      const geviSeedPerformers = normalizeScrapedPerformers(candidateResult.performers || [])
        .map((entry) => ({ name: entry.name }))
        .filter((entry) => entry.name);
      const geviSeedUrls = extractGeviUrlsFromScraped(candidateResult);
      let geviSearchData = null;

      if (geviSeedPerformers.length >= 1) {
        try {
          console.log(`🔎 [Stash-Box Scrape] Checking GEVI for ${geviSeedPerformers.length} performer seed(s) from ${sourceName}`);
          const geviMovieSearch = await searchGeviMoviesForScene({ performers: geviSeedPerformers });
          if (geviMovieSearch?.movies?.length > 0) {
            geviSearchData = {
              type: 'movies',
              movies: geviMovieSearch.movies
            };
          }
        } catch (error) {
          console.warn(`⚠️ [Stash-Box Scrape] GEVI movie search failed for ${sourceName}:`, error.message);
        }
      }

      if (!geviSearchData && geviSeedUrls.length > 0) {
        try {
          const geviUrl = geviSeedUrls.find((candidate) => candidate.includes('gayeroticvideoindex.com')) || geviSeedUrls[0];
          if (geviUrl) {
            console.log(`🔎 [Stash-Box Scrape] Scraping GEVI directly from ${sourceName}: ${geviUrl}`);
            const scrapeResult = await geviScraper.scrapeScene(geviUrl);
            const metadata = scrapeResult?.metadata || scrapeResult?.scraped || null;
            if (metadata) {
              geviSearchData = {
                type: 'scene',
                scene: metadata
              };
            }
          }
        } catch (error) {
          console.warn(`⚠️ [Stash-Box Scrape] Direct GEVI scrape failed for ${sourceName}:`, error.message);
        }
      }

      return {
        ...candidateResult,
        geviSearchData
      };
    };

    const runFallbackSearch = async (sourceCandidate) => {
      const source = {
        stash_box_endpoint: sourceCandidate.endpoint
      };
      const sourceName = sourceCandidate.name || sourceCandidate.endpoint;
      const performerSearchTerms = collectStashBoxSearchTermsFromResults(aggregatedResults);
      const scenePerformerTerms = collectScenePerformerSearchTerms(scene);
      const fallbackTerms = performerSearchTerms.length > 0
        ? performerSearchTerms
        : scenePerformerTerms.length > 0
          ? scenePerformerTerms
          : [query || scene.title].filter(Boolean);

      if (!fallbackTerms.length) {
        console.log(`📦 [Stash-Box Fallback] No fallback terms available for ${sourceName}`);
        return;
      }

      const fallbackQuery = buildStashBoxSearchQuery(fallbackTerms, []);
      if (!fallbackQuery) {
        console.log(`📦 [Stash-Box Fallback] No fallback query built for ${sourceName}`);
        return;
      }

      console.log(`📦 [Stash-Box Fallback] Executing performer/title search for ${sourceName}: ${fallbackQuery}`);
      try {
        const fallbackResults = await stashSyncService.scrapeSingleScene({ query: fallbackQuery }, source);
        const fallbackScenes = Array.isArray(fallbackResults) ? fallbackResults : [];

        for (const fallbackScene of fallbackScenes) {
          const enrichedResult = await enrichResultWithGevi(fallbackScene, sourceName, sourceCandidate.endpoint);
          addAggregatedResult(enrichedResult, sourceName, sourceCandidate.endpoint);
        }
      } catch (error) {
        console.warn(`⚠️ [Stash-Box Fallback] Failed for ${sourceName}:`, error.message);
      }
    };

    for (const sourceCandidate of endpointCandidates) {
      const source = {
        stash_box_endpoint: sourceCandidate.endpoint
      };
      const sourceName = sourceCandidate.name || sourceCandidate.endpoint;

      let scrapedScenes = [];
      if (searchQueries.length > 0) {
        const fallbackResults = await findMatchingStashBoxSceneResults(stashSyncService, searchQueries, source, performerEntries);
        scrapedScenes = Array.isArray(fallbackResults) ? fallbackResults : [];
      } else {
        const fallbackResults = await stashSyncService.scrapeSingleScene(input, source);
        scrapedScenes = Array.isArray(fallbackResults) ? fallbackResults : [];
      }

      if (scrapedScenes.length > 0) {
        for (const sceneResult of scrapedScenes) {
          const enrichedResult = await enrichResultWithGevi(sceneResult, sourceName, sourceCandidate.endpoint);
          addAggregatedResult(enrichedResult, sourceName, sourceCandidate.endpoint);
        }
        continue;
      }

      console.log(`📦 [Stash-Box Debug] Fragment scrape returned no results for ${sourceName}; queueing performer/title fallback search`, {
        sceneId: scene.id,
        sceneTitle: scene.title,
        sourceName,
        sourceEndpoint: sourceCandidate.endpoint,
        endpointQueueLength: emptyEndpointCandidates.length + 1
      });
      emptyEndpointCandidates.push(sourceCandidate);
    }

    console.log(`📦 [Stash-Box Debug] Finished endpoint loop`, {
      sceneId: scene.id,
      sceneTitle: scene.title,
      emptyEndpointCandidates: emptyEndpointCandidates.map((entry) => ({ endpoint: entry.endpoint, name: entry.name })),
      aggregatedResultCount: aggregatedResults.length,
      sceneHasPerformers
    });

    if (emptyEndpointCandidates.length > 0) {
      console.log(`📦 [Stash-Box Fallback] Preparing performer/title search for ${emptyEndpointCandidates.length} endpoint(s)`, {
        sceneId: scene.id,
        sceneTitle: scene.title,
        sceneHasPerformers,
        aggregatedResultCount: aggregatedResults.length,
        emptyEndpoints: emptyEndpointCandidates.map((entry) => entry.name || entry.endpoint)
      });

      for (const sourceCandidate of emptyEndpointCandidates) {
        await runFallbackSearch(sourceCandidate);
      }
    }
    
    if (!aggregatedResults.length) {
      console.log('❌ No results found from stash-box');
      return sendSuccess(res, {
        results: [],
        searchType: searchType || 'scene_id'
      });
    }
    
    console.log(`✅ Found ${aggregatedResults.length} result(s) from stash-box`);
    
    // Return all results for user selection
    sendSuccess(res, {
      results: aggregatedResults,
      searchType: searchType || 'scene_id',
      source: 'stash-box'
    });
    
  } catch (error) {
    console.error('❌ [Stash-Box Scrape] Error:', error);
    sendServerError(res, error.message || 'Failed to scrape from stash-box');
  }
}));

// POST /api/stash/scenes/:id/scrape-stashbox-result - Process a selected stash-box result
router.post('/scenes/:id/scrape-stashbox-result', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraped, skipGeviFollowUp = false } = req.body;
  
  if (!scraped) {
    return sendBadRequest(res, 'Scraped scene data is required');
  }
  
  console.log(`🔍 [Stash-Box Result] Processing selected result for scene ${id}:`, scraped.title);

  const normalizedPerformers = normalizeScrapedPerformers(scraped.performers || []);
  const normalizedTags = normalizeScrapedTags(scraped.tags || []);

  // Index raw scraped performers by name so actionCode can be re-attached after normalization strips it.
  const rawPerformerByName = new Map(
    (scraped.performers || [])
      .filter((p) => p && typeof p === 'object' && p.name)
      .map((p) => [String(p.name).trim().toLowerCase(), p])
  );
  
  // Match performers and tags
  const allPerformers = await prisma.stashPerformer.findMany();
  const allTags = await prisma.stashTag.findMany({
    include: {
      aliases: true // Include aliases for matching
    }
  });
  
  const matchedPerformers = [];
  const unmatchedPerformers = [];
  
  for (const scrapedPerformer of normalizedPerformers) {
    const scrapedPerformerNameLower = scrapedPerformer.name.toLowerCase();
    
    // Check name match or alias match (case-insensitive)
    const match = allPerformers.find(p => {
      // Check if name matches (case-insensitive)
      if (p.name.toLowerCase() === scrapedPerformerNameLower) {
        return true;
      }
      
      // Check if any alias matches (case-insensitive)
      if (p.alias) {
        const aliases = p.alias.split(',').map(a => a.trim().toLowerCase());
        return aliases.includes(scrapedPerformerNameLower);
      }
      
      return false;
    });
    
    if (match) {
      // Find alternatives (other performers with the same name, case-insensitive)
      const alternatives = allPerformers.filter(p => 
        p.id !== match.id && 
        p.name.toLowerCase() === scrapedPerformerNameLower
      ).map(p => ({
        id: p.id,
        name: p.name,
        disambiguation: p.disambiguation || null,
        matchedVia: 'name',
        matchedAlias: null
      }));
      
      // Determine how this performer was matched
      let matchedVia = 'name';
      let matchedAlias = null;
      
      if (match.name.toLowerCase() !== scrapedPerformerNameLower) {
        matchedVia = 'alias';
        if (match.alias) {
          const aliases = match.alias.split(',').map(a => a.trim());
          matchedAlias = aliases.find(a => a.toLowerCase() === scrapedPerformerNameLower) || null;
        }
      }
      
      matchedPerformers.push({
        id: match.id,
        name: match.name,
        disambiguation: match.disambiguation || null,
        originalName: scrapedPerformer.name,
        matchedVia,
        matchedAlias,
        alternatives,
        actionCode: rawPerformerByName.get(scrapedPerformer.name.toLowerCase())?.actionCode || null
      });
    } else {
      unmatchedPerformers.push(scrapedPerformer);
    }
  }
  
  const matchedTags = [];
  const unmatchedTags = [];

  const normalizeTagValue = (value) => String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[:\-_]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  
  for (const scrapedTagName of normalizedTags) {
    const scrapedTagNormalized = normalizeTagValue(scrapedTagName);
    const match = allTags.find((tag) => {
      const tagNameNormalized = normalizeTagValue(tag.name);
      const tagAliases = (tag.aliases || []).map((aliasEntry) => aliasEntry?.alias || aliasEntry).filter(Boolean);
      const aliasMatches = tagAliases.map((alias) => normalizeTagValue(alias));

      if (tagNameNormalized === scrapedTagNormalized) {
        console.log(`🏷️ [TAG MATCH] Scraped tag "${scrapedTagName}" matched existing tag by title: ${tag.name}`);
        return true;
      }

      const aliasHit = aliasMatches.find((aliasNormalized) => aliasNormalized === scrapedTagNormalized);
      if (aliasHit) {
        console.log(`🏷️ [TAG MATCH] Scraped tag "${scrapedTagName}" matched existing tag by alias: ${tag.name} -> ${tagAliases.find((alias) => normalizeTagValue(alias) === scrapedTagNormalized)}`);
        return true;
      }

      return false;
    });

    if (match) {
      matchedTags.push(match);
    } else {
      console.log(`🏷️ [TAG MATCH] Scraped tag "${scrapedTagName}" did not match any existing tag. Available tags:`, allTags.map((tag) => ({ name: tag.name, aliases: (tag.aliases || []).map((aliasEntry) => aliasEntry?.alias || aliasEntry) })));
      unmatchedTags.push(scrapedTagName);
    }
  }
  
  // Match studio (case-insensitive, check name and aliases)
  let matchedStudio = null;
  if (scraped.studio) {
    const studioName = (typeof scraped.studio === 'string' ? scraped.studio : scraped.studio.name).toLowerCase();
    const studios = await prisma.stashStudio.findMany({
      include: { aliases: true }
    });
    matchedStudio = studios.find(s => {
      if (s.name.toLowerCase() === studioName) return true;
      return s.aliases.some(a => a.alias.toLowerCase() === studioName);
    }) || null;
  }

  const geviSeedPerformers = normalizeScrapedPerformers(scraped.performers || [])
    .map((entry) => ({ name: entry.name }))
    .filter((entry) => entry.name);
  const geviSeedUrls = extractGeviUrlsFromScraped(scraped);

  let geviSearchData = null;

  const shouldFollowUpWithGevi = !skipGeviFollowUp && shouldAttemptGeviFollowUp(scraped);
  if (shouldFollowUpWithGevi) {
    if (geviSeedPerformers.length >= 1) {
      try {
        console.log(`🔎 [Stash-Box Result] Searching GEVI for ${geviSeedPerformers.length} performer(s) from stash-box result`);
        const geviMovieSearch = await searchGeviMoviesForScene({ performers: geviSeedPerformers });
        if (geviMovieSearch?.movies?.length > 0) {
          geviSearchData = {
            type: 'movies',
            movies: geviMovieSearch.movies
          };
        }
      } catch (error) {
        console.warn('⚠️ [Stash-Box Result] GEVI movie search failed:', error.message);
      }
    }

    if (!geviSearchData && geviSeedUrls.length > 0) {
      try {
        const geviUrl = geviSeedUrls.find((candidate) => candidate.includes('gayeroticvideoindex.com')) || geviSeedUrls[0];
        if (geviUrl) {
          console.log(`🔎 [Stash-Box Result] Scraping GEVI directly from URL: ${geviUrl}`);
          const scrapeResult = await geviScraper.scrapeScene(geviUrl);
          const metadata = scrapeResult?.metadata || scrapeResult?.scraped || null;
          if (metadata) {
            geviSearchData = {
              type: 'scene',
              scene: metadata
            };
          }
        }
      } catch (error) {
        console.warn('⚠️ [Stash-Box Result] Direct GEVI scrape failed:', error.message);
      }
    }
  } else {
    console.log('⏭️ [Stash-Box Result] Skipping GEVI follow-up because there are no usable performer or URL seeds');
  }
  
  console.log(`   - Matched: ${matchedPerformers.length} performers, ${matchedTags.length} tags`);
  console.log(`   - Unmatched: ${unmatchedPerformers.length} performers, ${unmatchedTags.length} tags`);
  
  sendSuccess(res, {
    scraped: {
      ...scraped,
      geviSearchData
    },
    matched: {
      performers: matchedPerformers,
      tags: matchedTags,
      studio: matchedStudio
    },
    unmatched: {
      performers: unmatchedPerformers,
      tags: unmatchedTags
    },
    sourceUrl: scraped.url || scraped.urls?.[0],
    source: 'stash-box'
  });
}));

// POST /api/stash/scrapers/reload - Reload all YAML scraper configurations
router.post('/scrapers/reload', asyncHandler(async (req, res) => {
  console.log('🔄 [Scraper Reload] Reloading YAML scrapers...');
  
  try {
    const registry = await getScraperRegistry();
    const result = registry.reloadYamlScrapers();
    
    console.log('✅ [Scraper Reload] Successfully reloaded scrapers');
    console.log(`   - Total scrapers: ${result.totalScrapers}`);
    console.log(`   - YAML scrapers: ${result.yamlScrapers}`);
    console.log(`   - Code scrapers: ${result.codeScrapers}`);
    
    sendSuccess(res, {
      message: 'YAML scrapers reloaded successfully',
      ...result
    });
  } catch (error) {
    console.error('❌ [Scraper Reload] Failed to reload scrapers:', error);
    return sendServerError(res, `Failed to reload scrapers: ${error.message}`);
  }
}));

// GET /api/stash/scrapers - Get all available scrapers
router.get('/scrapers', asyncHandler(async (req, res) => {
  console.log('📋 [Get Scrapers] Fetching available scrapers...');
  
  try {
    const registry = await getScraperRegistry();
    const allScrapers = registry.getAllScrapers();
    
    const scrapers = allScrapers.map(scraper => ({
      name: scraper.siteName,
      type: scraper.constructor.name, // YamlScraperService, StashNativeScraperService, etc.
      supportsSceneSearch: typeof scraper.searchScenes === 'function',
      urlPatterns: scraper.sceneUrlPatterns || scraper.supportedUrls || [],
      isStashNative: scraper.constructor.name === 'StashNativeScraperService',
      supportedScrapes: scraper.supportedScrapes || [] // NAME, FRAGMENT, URL
    }));
    
    console.log(`✅ [Get Scrapers] Found ${scrapers.length} scraper(s)`);
    console.log(`   - Stash Native: ${scrapers.filter(s => s.isStashNative).length}`);
    console.log(`   - YAML/Custom: ${scrapers.filter(s => !s.isStashNative).length}`);
    
    sendSuccess(res, scrapers);
  } catch (error) {
    console.error('❌ [Get Scrapers] Failed to get scrapers:', error);
    return sendServerError(res, `Failed to get scrapers: ${error.message}`);
  }
}));

// POST /api/stash/scrapers/reload - Reload all scrapers
router.post('/scrapers/reload', asyncHandler(async (req, res) => {
  console.log('🔄 [Reload Scrapers] Reloading all scrapers...');
  
  try {
    // Reset the global registry to force reload
    globalScraperRegistry = null;
    
    // Get fresh registry (will reload everything)
    const registry = await getScraperRegistry();
    const allScrapers = registry.getAllScrapers();
    
    const stashNativeCount = allScrapers.filter(s => s.constructor.name === 'StashNativeScraperService').length;
    const yamlCount = allScrapers.filter(s => s.constructor.name === 'YamlScraperService').length;
    const codeCount = allScrapers.length - stashNativeCount - yamlCount;
    
    console.log(`✅ [Reload Scrapers] Successfully reloaded ${allScrapers.length} scraper(s)`);
    console.log(`   - Stash Native: ${stashNativeCount}`);
    console.log(`   - YAML: ${yamlCount}`);
    console.log(`   - Code-based: ${codeCount}`);
    
    sendSuccess(res, {
      total: allScrapers.length,
      stashNative: stashNativeCount,
      yaml: yamlCount,
      codeBased: codeCount
    });
  } catch (error) {
    console.error('❌ [Reload Scrapers] Failed to reload scrapers:', error);
    return sendServerError(res, `Failed to reload scrapers: ${error.message}`);
  }
}));

// POST /api/stash/scenes/:id/scrape-generic - Scrape using any registered scraper
router.post('/scenes/:id/scrape-generic', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { url, scraperName, sceneNumber } = req.body;
  
  console.log(`🔍 [Generic Scrape] Starting scrape for scene: ${id}`);
  console.log(`   - URL: ${url}`);
  console.log(`   - Scraper: ${scraperName || 'auto-detect'}`);
  if (sceneNumber) {
    console.log(`   - Direct scene number: ${sceneNumber}`);
  }  
  // Validate URL provided
  if (!url || !url.trim()) {
    return sendBadRequest(res, 'URL is required');
  }
  
  // Fetch scene data with performers for matching
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });
  
  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }
  
  const scenePerformers = scene.performers.map(sp => sp.performer);
  console.log(`   - Scene has ${scenePerformers.length} performer(s):`, scenePerformers.map(p => p.name));
  
  // Use global scraper registry
  const registry = await getScraperRegistry();
  
  // Get the appropriate scraper
  let scraper;
  if (scraperName) {
    // Find scraper by name
    scraper = registry.getAllScrapers().find(s => s.siteName === scraperName);
    if (!scraper) {
      return sendBadRequest(res, `Unknown scraper: ${scraperName}`);
    }
    if (!scraper.canHandle(url)) {
      return sendBadRequest(res, `Scraper "${scraperName}" cannot handle URL: ${url}`);
    }
  } else {
    // Auto-detect scraper from URL
    scraper = registry.getScraperForUrl(url);
    if (!scraper) {
      return sendBadRequest(res, 'No scraper available for this URL');
    }
  }
  
  console.log(`   - Using scraper: ${scraper.siteName}`);
  
  // Scrape the URL (pass performers for matching if scraper supports it)
  let scrapeResult;
  try {
    // Check if scraper accepts performers parameter (like AEBN)
    if (scraper.siteName === 'AEBN') {
      // If scene number provided, pass null for performers (skip matching)
      if (sceneNumber) {
        console.log(`   - Using direct scene number ${sceneNumber}, skipping performer matching`);
        scrapeResult = await scraper.scrape(url, null, sceneNumber);
      } else {
        scrapeResult = await scraper.scrape(url, scenePerformers);
      }
    } else {
      scrapeResult = await scraper.scrape(url);
    }
  } catch (error) {
    console.error(`❌ [Generic Scrape] Scrape failed:`, error);
    return sendServerError(res, `Failed to scrape: ${error.message}`);
  }
  
  // Check if scrape was successful
  if (!scrapeResult || !scrapeResult.success) {
    const errorMsg = scrapeResult?.error || 'Unknown scrape error';
    console.error(`❌ [Generic Scrape] Scrape unsuccessful:`, errorMsg);
    return sendServerError(res, errorMsg);
  }
  
  const metadata = scrapeResult.scraped;
  
  if (!metadata) {
    console.error(`❌ [Generic Scrape] No metadata returned from scraper`);
    return sendServerError(res, 'No metadata returned from scraper');
  }

  if (metadata.performers?.length) {
    metadata.performers = await geviScraper.addPerformerProfileUrls(metadata.performers, url);
  }
  
  console.log(`   - Scraped metadata:`, JSON.stringify(metadata, null, 2));
  
  // Match performers, studio, tags, and movies/groups against database
  let matchedPerformers = { matched: [], unmatched: [] };
  let matchedStudio = null;
  let matchedTags = { matched: [], unmatched: [] };
  let matchedGroups = { matched: [], unmatched: [] };
  
  if (metadata.performers && metadata.performers.length > 0) {
    matchedPerformers = await geviScraper.matchPerformers(metadata.performers, prisma);
  }
  
  if (metadata.studio) {
    matchedStudio = await geviScraper.matchStudio(metadata.studio, prisma);
  }

  if (metadata.tags && metadata.tags.length > 0) {
    matchedTags = await geviScraper.matchTags(metadata.tags, prisma);
  }
  
  if (metadata.movies && metadata.movies.length > 0) {
    matchedGroups = await geviScraper.matchGroups(metadata.movies, prisma);
  }
  
  console.log(`   - Matched performers: ${matchedPerformers.matched.length}`);
  console.log(`   - Unmatched performers:`, matchedPerformers.unmatched);
  console.log(`   - Matched studio: ${matchedStudio ? matchedStudio.name : 'none'}`);
  console.log(`   - Matched tags: ${matchedTags.matched.length}`);
  console.log(`   - Unmatched tags:`, matchedTags.unmatched);
  console.log(`   - Matched groups: ${matchedGroups.matched.length}`);
  console.log(`   - Unmatched groups:`, matchedGroups.unmatched);
  
  // Proxy external image URLs to avoid CORS issues
  if (metadata.image) {
    const originalImage = metadata.image;
    metadata.image = `/api/stash/external-image-proxy?url=${encodeURIComponent(originalImage)}`;
    console.log(`   - Proxied image URL: ${originalImage} → ${metadata.image}`);
  }
  
  // Return scraped data with matches (same format as GEVI scraper)
  sendSuccess(res, {
    scraped: metadata,
    matched: {
      studio: matchedStudio,
      performers: matchedPerformers.matched,
      tags: matchedTags.matched,
      groups: matchedGroups.matched
    },
    unmatched: {
      studio: matchedStudio ? null : metadata.studio,
      performers: matchedPerformers.unmatched,
      tags: matchedTags.unmatched,
      groups: matchedGroups.unmatched
    },
    source: scraper.siteName,
    sourceUrl: url
  });
}));

// POST /api/stash/scenes/:id/search-yaml - Search for scenes using YAML scraper
router.post('/scenes/:id/search-yaml', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraperName } = req.body;
  
  console.log(`🔍 [YAML Scene Search] Starting search for scene: ${id}`);
  console.log(`   - Scraper: ${scraperName}`);
  
  if (!scraperName) {
    return sendBadRequest(res, 'Scraper name is required');
  }
  
  // Fetch scene with performers
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });
  
  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }
  
  const performers = scene.performers.map(sp => ({
    id: sp.performer.id,
    name: sp.performer.name,
    alias: sp.performer.alias // Include alias for scraper to try alternate names
  }));
  
  if (performers.length === 0) {
    return sendBadRequest(res, 'Scene must have at least one performer to search');
  }
  
  console.log(`   - Scene has ${performers.length} performer(s):`, performers.map(p => p.name));
  
  // Get the scraper
  const registry = await getScraperRegistry();
  const scraper = registry.getAllScrapers().find(s => s.siteName === scraperName);
  
  if (!scraper) {
    return sendBadRequest(res, `Unknown scraper: ${scraperName}`);
  }
  
  // Check if scraper supports scene searching
  if (!scraper.searchScenes) {
    return sendBadRequest(res, `Scraper "${scraperName}" does not support scene searching`);
  }
  
  console.log(`   - Using scraper: ${scraper.siteName}`);
  
  // Search for scenes
  let searchResults;
  try {
    searchResults = await scraper.searchScenes(performers);
  } catch (error) {
    console.error(`❌ [YAML Scene Search] Error:`, error);
    return sendServerError(res, `Failed to search scenes: ${error.message}`);
  }
  
  console.log(`   ✅ Found ${searchResults.length} matching scene(s)`);
  
  sendSuccess(res, {
    scenes: searchResults,
    performers: performers,
    source: scraper.siteName
  });
}));

// POST /api/stash/scenes/:id/search-yaml-title - Search for scenes by title using YAML scraper
router.post('/scenes/:id/search-yaml-title', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraperName, studioUrl } = req.body;
  
  console.log(`🔍 [YAML Title Search] Starting search for scene: ${id}`);
  console.log(`   - Scraper: ${scraperName}`);
  console.log(`   - Studio URL: ${studioUrl || 'using config default'}`);
  
  if (!scraperName) {
    return sendBadRequest(res, 'Scraper name is required');
  }
  
  // Fetch scene with title
  const scene = await prisma.stashScene.findUnique({
    where: { id }
  });
  
  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }
  
  if (!scene.title) {
    return sendBadRequest(res, 'Scene must have a title to search');
  }
  
  console.log(`   - Searching for title: "${scene.title}"`);
  
  // Get the scraper
  const registry = await getScraperRegistry();
  const scraper = registry.getAllScrapers().find(s => s.siteName === scraperName);
  
  if (!scraper) {
    return sendBadRequest(res, `Unknown scraper: ${scraperName}`);
  }
  
  // Check if scraper supports title search
  if (!scraper.searchByTitle) {
    return sendBadRequest(res, `Scraper "${scraperName}" does not support title searching`);
  }
  
  console.log(`   - Using scraper: ${scraper.siteName}`);
  
  // Search for scenes by title
  let searchResults;
  try {
    searchResults = await scraper.searchByTitle(scene.title, studioUrl);
  } catch (error) {
    console.error(`❌ [YAML Title Search] Error:`, error);
    return sendServerError(res, `Failed to search scenes by title: ${error.message}`);
  }
  
  console.log(`   ✅ Found ${searchResults.length} matching scene(s)`);
  
  sendSuccess(res, {
    scenes: searchResults,
    searchedTitle: scene.title,
    source: scraper.siteName
  });
}));

// POST /api/stash/scenes/:id/smart-scrape - Smart/Fragment scraping using scene metadata
router.post('/scenes/:id/smart-scrape', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraperName } = req.body;
  
  console.log(`🧠 [Smart Scrape] Starting smart scrape for scene: ${id}`);
  console.log(`   - Scraper: ${scraperName}`);
  
  if (!scraperName) {
    return sendBadRequest(res, 'Scraper name is required');
  }
  
  // Fetch scene with all metadata
  const scene = await prisma.stashScene.findUnique({
    where: { id },
    include: {
      performers: true,
      tags: true
    }
  });
  
  if (!scene) {
    return sendBadRequest(res, 'Scene not found');
  }
  
  console.log(`   - Scene: "${scene.title || 'Untitled'}"`);
  console.log(`   - Code: ${scene.code || 'N/A'}`);
  console.log(`   - Date: ${scene.date || 'N/A'}`);
  console.log(`   - URLs: ${scene.urls?.length || 0}`);
  
  // Get the scraper
  const registry = await getScraperRegistry();
  const scraper = registry.getAllScrapers().find(s => s.siteName === scraperName);
  
  if (!scraper) {
    return sendBadRequest(res, `Unknown scraper: ${scraperName}`);
  }
  
  // Check if scraper supports smart scraping
  if (!scraper.scrapeByMetadata) {
    return sendBadRequest(res, `Scraper "${scraperName}" does not support smart scraping`);
  }
  
  console.log(`   - Using scraper: ${scraper.siteName}`);
  
  // Prepare clip data for smart scraping
  const clipData = {
    title: scene.title,
    code: scene.code,
    details: scene.details,
    director: scene.director,
    date: scene.date,
    urls: scene.urls || [],
    remote_site_id: scene.stashId
  };
  
  // Search using scene metadata
  let searchResults;
  try {
    searchResults = await scraper.scrapeByMetadata(clipData);
  } catch (error) {
    console.error(`❌ [Smart Scrape] Error:`, error);
    return sendServerError(res, `Failed to smart scrape scene: ${error.message}`);
  }
  
  console.log(`   ✅ Found ${searchResults.length} matching scene(s)`);
  
  sendSuccess(res, {
    scenes: searchResults,
    sourceMetadata: {
      title: scene.title,
      code: scene.code,
      date: scene.date,
      urlCount: scene.urls?.length || 0
    },
    source: scraper.siteName
  });
}));

// GET /api/stash/performers/search - Search for performers
router.get('/performers/search', asyncHandler(async (req, res) => {
  const { q, limit } = req.query;

  console.log(`🔍 [SEARCH PERFORMERS] Query: "${q}"${limit ? ` (limit: ${limit})` : ' (no limit)'}`);

  if (!q || q.trim().length < 2) {
    return sendSuccess(res, []);
  }

  const performers = await performerSwapService.searchPerformers(q, limit ? parseInt(limit) : null);

  console.log(`   - Found ${performers.length} matches`);

  sendSuccess(res, performers);
}));

// POST /api/stash/performers - Create new performer
router.post('/performers', asyncHandler(async (req, res) => {
  const { name, stashId, image } = req.body;

  console.log(`\n➕ [CREATE PERFORMER] Request received for: "${name}"`);

  validateRequiredFieldsDirect(req.body, ['name']);

  // Get active sync service to create in Stash
  const syncService = getActiveSyncService();
  
  if (!syncService) {
    console.warn('   - ⚠️  Sync service not initialized, creating local-only performer');
  }

  const performer = await performerSwapService.createPerformer({
    name,
    stashId,
    image
  }, syncService);

  sendSuccess(res, performer);
}));

// PUT /api/stash/scenes/bulk-identification - Bulk update identification status
// IMPORTANT: This must come BEFORE /scenes/:id to avoid route matching issues
router.put('/scenes/bulk-identification', asyncHandler(async (req, res) => {
  const { sceneIds, identification } = req.body;

  if (!Array.isArray(sceneIds) || sceneIds.length === 0) {
    return sendBadRequest(res, 'sceneIds array is required');
  }

  if (!identification || !['Not Identified', 'Identified', 'Identified and Scraped'].includes(identification)) {
    return sendBadRequest(res, 'Valid identification value is required');
  }

  // Update all scenes with the new identification status
  const result = await prisma.stashScene.updateMany({
    where: {
      id: { in: sceneIds }
    },
    data: {
      identification: identification
    }
  });

  sendSuccess(res, {
    updated: result.count,
    identification: identification
  });
}));

// PUT /api/stash/scenes/bulk-studio - Bulk update studio for scenes
// IMPORTANT: This must come BEFORE /scenes/:id to avoid route matching issues
router.put('/scenes/bulk-studio', asyncHandler(async (req, res) => {
  const { sceneIds, studioId } = req.body;

  if (!Array.isArray(sceneIds) || sceneIds.length === 0) {
    return sendBadRequest(res, 'sceneIds array is required');
  }

  if (!studioId) {
    return sendBadRequest(res, 'studioId is required');
  }

  // Verify studio exists
  const studio = await prisma.stashStudio.findUnique({
    where: { id: studioId }
  });

  if (!studio) {
    return sendBadRequest(res, 'Studio not found');
  }

  // Initialize Stash sync service if not already initialized
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }

  const syncService = getActiveSyncService();
  if (!syncService) {
    return sendServerError(res, 'Stash sync service not initialized');
  }

  try {
    // Update each scene in Stash via GraphQL
    const updatePromises = sceneIds.map(async (sceneId) => {
      const mutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            studio {
              id
              name
            }
          }
        }
      `;

      const variables = {
        input: {
          id: sceneId,
          studio_id: studioId
        }
      };

      return syncService.makeGraphQLRequest(mutation, variables);
    });

    await Promise.all(updatePromises);

    // Update local database
    const result = await prisma.stashScene.updateMany({
      where: {
        id: { in: sceneIds }
      },
      data: {
        studioId: studioId,
        studio: studio.name
      }
    });

    sendSuccess(res, {
      updated: result.count,
      studioId: studioId,
      studioName: studio.name
    });
  } catch (error) {
    console.error('Error updating scenes with studio:', error);
    return sendServerError(res, `Failed to update scenes: ${error.message}`);
  }
}));

// PUT /api/stash/scenes/:id - Update scene details
// Manual URL edits replace the list; the general scene update below keeps scrape imports additive.
router.put('/scenes/:id/episode-urls', asyncHandler(async (req, res) => {
  const graphql = await getStashGraphqlOrNull();
  try {
    const scene = await replaceSceneEpisodeUrls({
      prisma,
      graphql,
      sceneId: req.params.id,
      episodeUrls: req.body?.episodeUrls
    });
    sendSuccess(res, { episodeUrls: JSON.parse(scene.episodeUrls) });
  } catch (error) {
    if (error instanceof SceneUrlUpdateError) {
      return res.status(error.status).json({ success: false, error: error.message });
    }
    console.error('Error saving scene episode URLs:', error);
    return sendServerError(res, `Failed to save scene URLs: ${error.message}`);
  }
}));

router.put('/scenes/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { title, studio, studioId, performerIds, tagIds, groupIds, sceneNumbers, details, date, url, coverImage, actionCodes, geviUrl, episodeUrls, identification } = req.body;
  
  console.log('🎬 [PUT /scenes/:id] Scene update request received');
  console.log('   - Scene ID:', id);
  console.log('   - Studio:', studio);
  console.log('   - Studio ID:', studioId);
  console.log('   - Performer IDs:', performerIds);
  console.log('   - Tag IDs:', tagIds);
  console.log('   - Group IDs:', groupIds);
  console.log('   - Scene Numbers:', sceneNumbers);
  console.log('   - Request body keys:', Object.keys(req.body));
  
  // Initialize Stash sync service if not already initialized
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  const updateData = {};
  if (title !== undefined) updateData.title = title;
  // Note: 'studio' is reference data only, not stored directly - use studioId instead
  
  // Handle studio: if studio name provided but no studioId, look up or create studio
  let resolvedStudioId = studioId;
  if (studio && !studioId) {
    console.log(`🏢 [Studio] Studio name provided without ID: "${studio}"`);
    
    if (stashSyncService) {
      try {
        const studioName = typeof studio === 'string' ? studio : studio.name;
        console.log(`   - Looking up or creating studio: "${studioName}"`);
        resolvedStudioId = await getOrCreateStudio(studioName, stashSyncService);
        
        if (resolvedStudioId) {
          console.log(`   - ✅ Studio resolved to ID: ${resolvedStudioId}`);
          updateData.studioId = resolvedStudioId;
        } else {
          console.warn(`   - ⚠️ Failed to resolve studio, continuing without studio link`);
        }
      } catch (error) {
        console.error(`   - ❌ Error getting/creating studio:`, error.message);
        // Continue without studio rather than failing the whole update
      }
    } else {
      console.warn(`   - ⚠️ Stash sync service not available, cannot create studio`);
    }
  } else if (resolvedStudioId) {
    updateData.studioId = resolvedStudioId;
  }
  
  if (details !== undefined) updateData.details = details;
  if (date !== undefined) updateData.date = date;
  if (identification !== undefined) updateData.identification = identification;
  
  // Handle main URL - store in local DB for reference but will be merged with episodeUrls when syncing to Stash
  if (url !== undefined) updateData.url = url;
  if (geviUrl !== undefined) updateData.geviUrl = geviUrl;
  
  // Handle episode URLs - APPEND instead of replace
  if (episodeUrls !== undefined && Array.isArray(episodeUrls)) {
    // Fetch existing scene to get current episodeUrls
    const existingScene = await prisma.stashScene.findUnique({
      where: { id },
      select: { episodeUrls: true, url: true }
    });
    
    let existingUrls = [];
    if (existingScene && existingScene.episodeUrls) {
      try {
        existingUrls = typeof existingScene.episodeUrls === 'string'
          ? JSON.parse(existingScene.episodeUrls)
          : existingScene.episodeUrls;
        
        if (!Array.isArray(existingUrls)) {
          existingUrls = [];
        }
      } catch (e) {
        console.warn('   - Failed to parse existing episodeUrls, starting fresh:', e.message);
        existingUrls = [];
      }
    }
    
    // Also include the main URL if it exists (to prevent losing it)
    if (existingScene && existingScene.url && !existingUrls.includes(existingScene.url)) {
      existingUrls.unshift(existingScene.url); // Add main URL at the beginning
    }
    
    // If a new main URL is being set, add it to the URLs too
    if (url && !existingUrls.includes(url)) {
      existingUrls.unshift(url);
    }
    
    // Merge new URLs with existing ones (remove duplicates)
    const allUrls = [...existingUrls];
    
    for (const newUrl of episodeUrls) {
      // Check if URL already exists (support both string URLs and objects with url property)
      const newUrlString = typeof newUrl === 'string' ? newUrl : newUrl.url;
      const exists = allUrls.some(existing => {
        const existingUrlString = typeof existing === 'string' ? existing : existing.url;
        return existingUrlString === newUrlString;
      });
      
      if (!exists) {
        allUrls.push(newUrl);
      }
    }
    
    // Store merged episode URLs as JSON string in database
    updateData.episodeUrls = JSON.stringify(allUrls);
    console.log(`   - Appending ${episodeUrls.length} new episode URL(s) to ${existingUrls.length} existing (total: ${allUrls.length})`);
  }
  
  // Log what we're about to update
  console.log('📝 [UPDATE DATA] About to update scene with:', updateData);
  
  // Update local database with retry logic for SQLite timeouts
  const updatedScene = await retryDatabaseOperation(async () => {
    return await prisma.stashScene.update({
      where: { id },
      data: updateData
    });
  });
  
  console.log('✅ [DATABASE UPDATE] Scene updated in database');
  console.log('   - Updated scene identification:', updatedScene.identification);
  
  // VERIFY: Query database directly to confirm write
  const verifyScene = await prisma.stashScene.findUnique({
    where: { id },
    select: { id: true, identification: true }
  });
  console.log('🔍 [VERIFY] Direct database query result:', verifyScene);
  
  // Handle performer relationships if provided
  if (performerIds !== undefined && Array.isArray(performerIds)) {
    // Add new performer relationships (upsert to avoid duplicates)
    for (const performerId of performerIds) {
      await retryDatabaseOperation(async () => {
        return await prisma.stashScenePerformer.upsert({
          where: {
            sceneId_performerId: {
              sceneId: id,
              performerId: performerId
            }
          },
          create: {
            sceneId: id,
            performerId: performerId
          },
          update: {} // No update needed, just ensure it exists
        });
      });
    }
    
    // Apply action code tags if provided
    if (actionCodes && Array.isArray(actionCodes)) {
      console.log('🏷️  Processing action codes for scene performers...');
      const performersWithCodes = performerIds
        .map((performerId, idx) => ({
          id: performerId,
          actionCode: actionCodes[idx]
        }))
        .filter(p => p.actionCode); // Only process those with codes
      
      if (performersWithCodes.length > 0) {
        try {
          const tagResult = await actionCodeService.applyActionCodeTagsForPerformers(
            id, 
            performersWithCodes, 
            prisma
          );
          console.log(`🏷️  Applied ${tagResult.totalApplied} tags from ${performersWithCodes.length} action codes`);
          if (tagResult.missingTags.length > 0) {
            console.warn(`⚠️  Warning: ${tagResult.missingTags.length} tags not found in database:`, tagResult.missingTags);
          }
        } catch (error) {
          console.error('❌ Error applying action code tags:', error);
          // Don't fail the request if tagging fails
        }
      }
    }
  }

  // Handle tag relationships if provided
  if (tagIds !== undefined && Array.isArray(tagIds)) {
    console.log('🏷️  Processing tag associations for scene...');
    
    // Add new tag relationships (upsert to avoid duplicates)
    for (const tagId of tagIds) {
      await prisma.stashSceneTag.upsert({
        where: {
          sceneId_tagId: {
            sceneId: id,
            tagId: tagId
          }
        },
        create: {
          sceneId: id,
          tagId: tagId
        },
        update: {} // No update needed, just ensure it exists
      });
    }
    console.log(`   - Added ${tagIds.length} tag(s) to scene`);
  }

  // Handle group relationships if provided
  if (groupIds !== undefined && Array.isArray(groupIds)) {
    console.log('🎬 Processing group associations for scene...');
    console.log('   - Group IDs:', groupIds);
    console.log('   - Scene Numbers:', sceneNumbers);
    console.log('   - GEVI URL:', geviUrl);
    
    // Get current groups to determine scene index
    const existingGroups = await prisma.stashGroupScene.findMany({
      where: { sceneId: id }
    });

    // If scene was scraped from GEVI and has a geviUrl, check if scene needs studio from movies
    let movieStudioToApply = null;
    if (geviUrl && !resolvedStudioId) {
      console.log('🏢 Scene has no studio but has GEVI URL - checking if movies have studio...');
      
      // Check first group for studio
      if (groupIds.length > 0) {
        const firstGroup = await prisma.stashGroup.findUnique({
          where: { id: groupIds[0] },
          include: { studio: true }
        });
        
        if (firstGroup && firstGroup.studioId) {
          movieStudioToApply = firstGroup.studioId;
          console.log(`   - Found studio from movie "${firstGroup.name}": ${firstGroup.studio?.name} (${movieStudioToApply})`);
        }
      }
    }

    // Add new group relationships
    for (let i = 0; i < groupIds.length; i++) {
      const groupId = groupIds[i];
      
      // Check if association already exists
      const existing = existingGroups.find(g => g.groupId === groupId);
      
      if (!existing) {
        // Use provided scene number if available (from AEBN scraper)
        let sceneIndex;
        if (sceneNumbers && Array.isArray(sceneNumbers) && sceneNumbers[i] !== null && sceneNumbers[i] !== undefined) {
          sceneIndex = parseInt(sceneNumbers[i]);
          console.log(`   - Using provided scene number ${sceneIndex} for group ${groupId}`);
        } else {
          // Get the current max sceneIndex for this group to append at the end
          const maxIndexGroup = await prisma.stashGroupScene.findMany({
            where: { groupId: groupId },
            orderBy: { sceneIndex: 'desc' },
            take: 1
          });

          sceneIndex = maxIndexGroup.length > 0 ? (maxIndexGroup[0].sceneIndex || 0) + 1 : 1;
          console.log(`   - Auto-calculated scene index ${sceneIndex} for group ${groupId}`);
        }

        await prisma.stashGroupScene.create({
          data: {
            sceneId: id,
            groupId: groupId,
            sceneIndex: sceneIndex
          }
        });

        console.log(`   - Added scene to group ${groupId} at index ${sceneIndex}`);
      }
      
      // If scene was scraped from GEVI, add GEVI URL to the movie
      if (geviUrl) {
        const group = await prisma.stashGroup.findUnique({
          where: { id: groupId },
          select: { id: true, name: true, url: true }
        });
        
        if (group) {
          let existingUrls = [];
          
          // Parse existing URLs
          if (group.url) {
            try {
              existingUrls = JSON.parse(group.url);
              if (!Array.isArray(existingUrls)) {
                existingUrls = [group.url]; // Convert single URL string to array
              }
            } catch (e) {
              // If it's a plain string, treat as single URL
              existingUrls = [group.url];
            }
          }
          
          // Check if GEVI URL already exists
          if (!existingUrls.includes(geviUrl)) {
            existingUrls.push(geviUrl);
            
            // Update group with new URL
            await prisma.stashGroup.update({
              where: { id: groupId },
              data: { url: JSON.stringify(existingUrls) }
            });
            
            console.log(`   - Added GEVI URL to movie "${group.name}": ${geviUrl}`);
            
            // Also update Stash if configured
            if (stashSyncService && await stashSyncService.isConfigured()) {
              try {
                // Fetch existing URLs from Stash
                const stashGroup = await stashSyncService.graphqlClient.request(`
                  query FindGroup($id: ID!) {
                    findGroup(id: $id) {
                      id
                      urls
                    }
                  }
                `, { id: groupId });
                
                const stashUrls = stashGroup.findGroup?.urls || [];
                
                // Merge URLs
                if (!stashUrls.includes(geviUrl)) {
                  const mergedUrls = [...stashUrls, geviUrl];
                  
                  await stashSyncService.graphqlClient.request(`
                    mutation MovieUpdate($input: MovieUpdateInput!) {
                      movieUpdate(input: $input) {
                        id
                      }
                    }
                  `, {
                    input: {
                      id: groupId,
                      urls: mergedUrls
                    }
                  });
                  
                  console.log(`   - Updated GEVI URL in Stash for movie ${groupId}`);
                }
              } catch (error) {
                console.warn(`   - Failed to update movie URL in Stash: ${error.message}`);
              }
            }
          } else {
            console.log(`   - GEVI URL already exists for movie "${group.name}"`);
          }
        }
      }
    }
    
    // Apply movie studio to scene if scene has no studio
    if (movieStudioToApply && !resolvedStudioId) {
      console.log(`🏢 Applying movie studio ${movieStudioToApply} to scene...`);
      
      // Update local database
      await prisma.stashScene.update({
        where: { id },
        data: { studioId: movieStudioToApply }
      });
      
      // Set for Stash update below
      resolvedStudioId = movieStudioToApply;
      
      console.log(`   - ✅ Scene studio updated from movie`);
    }
  }
  
  // Update scene in Stash itself if configured
  // Skip Stash update if only local-only fields are being updated (e.g., identification)
  const hasStashRelevantUpdates = title !== undefined || 
                                   resolvedStudioId !== undefined || 
                                   performerIds !== undefined || 
                                   tagIds !== undefined || 
                                   groupIds !== undefined || 
                                   details !== undefined || 
                                   date !== undefined || 
                                   url !== undefined || 
                                   coverImage !== undefined;
  
  if (!hasStashRelevantUpdates) {
    console.log('ℹ️ [STASH UPDATE] Skipping Stash update - only local fields modified (e.g., identification)');
  } else {
    console.log('🔍 [STASH UPDATE] Checking Stash sync configuration...');
    console.log('   - stashSyncService exists:', !!stashSyncService);
    console.log('   - Request body received:', {
      title: title !== undefined ? 'provided' : 'not provided',
      studioId: resolvedStudioId !== undefined ? resolvedStudioId : 'not provided',
      performerIds: performerIds !== undefined ? `${performerIds.length} performers` : 'not provided',
      tagIds: tagIds !== undefined ? `${tagIds.length} tags` : 'not provided',
      groupIds: groupIds !== undefined ? `${groupIds.length} groups` : 'not provided',
      details: details !== undefined ? 'provided' : 'not provided',
      date: date !== undefined ? date : 'not provided',
      url: url !== undefined ? 'provided' : 'not provided',
      coverImage: coverImage !== undefined ? 'provided' : 'not provided'
    });
  
  if (!stashSyncService) {
    console.warn('⚠️ [STASH UPDATE] stashSyncService is not available');
  } else {
    const isConfigured = await stashSyncService.isConfigured();
    console.log('   - stashSyncService.isConfigured():', isConfigured);
    
    if (isConfigured) {
      console.log('📡 [STASH UPDATE] Preparing to update scene in Stash...');
      console.log('   - Scene ID:', id);
      console.log('   - Title:', title);
      console.log('   - Studio ID (resolved):', resolvedStudioId);
      console.log('   - Performer IDs:', performerIds);
      console.log('   - Performer IDs type:', typeof performerIds, Array.isArray(performerIds));
      console.log('   - Details:', details ? `${details.substring(0, 50)}...` : 'none');
      console.log('   - Date:', date);
      console.log('   - URL:', url);
      console.log('   - Cover Image:', coverImage ? 'provided' : 'none');
      
      const stashUpdates = {};
      if (title !== undefined) stashUpdates.title = title;
      if (resolvedStudioId !== undefined && resolvedStudioId !== null) stashUpdates.studioId = resolvedStudioId;
      if (performerIds !== undefined && Array.isArray(performerIds)) {
        console.log('✅ [STASH UPDATE] Performer IDs validation starting...');
        console.log('   - Input performer IDs:', performerIds);
        // Validate that all performers exist in local database (synced from Stash)
        const validPerformerIds = [];
        for (const performerId of performerIds) {
          const performer = await prisma.stashPerformer.findUnique({
            where: { id: performerId }
          });
          
          if (performer) {
            validPerformerIds.push(performerId);
          } else {
            console.warn(`⚠️  Performer ${performerId} not found in database, skipping`);
          }
        }
        
        if (validPerformerIds.length !== performerIds.length) {
          console.warn(`⚠️  ${performerIds.length - validPerformerIds.length} performer(s) not found, using ${validPerformerIds.length} valid performers`);
        }
        
        console.log('✅ [STASH UPDATE] Performer validation complete');
        console.log('   - Valid performer IDs:', validPerformerIds);
        console.log('   - Count:', validPerformerIds.length);
        
        stashUpdates.performerIds = validPerformerIds;
      }
      if (groupIds !== undefined && Array.isArray(groupIds)) {
        // Validate that all groups exist in local database
        const validGroupIds = [];
        for (const groupId of groupIds) {
          const group = await prisma.stashGroup.findUnique({
            where: { id: groupId }
          });
          
          if (group) {
            validGroupIds.push(groupId);
          } else {
            console.warn(`⚠️  Group ${groupId} not found in database, skipping`);
          }
        }
        
      if (validGroupIds.length !== groupIds.length) {
        console.warn(`⚠️  ${groupIds.length - validGroupIds.length} group(s) not found, using ${validGroupIds.length} valid groups`);
      }
      
      stashUpdates.groupIds = validGroupIds;
      
      // If scene numbers are provided, pass them along for Stash update
      if (sceneNumbers && Array.isArray(sceneNumbers)) {
        stashUpdates.sceneNumbers = sceneNumbers;
        console.log('   - Including scene numbers for Stash update:', sceneNumbers);
      }
    }
    if (tagIds !== undefined && Array.isArray(tagIds)) {
      // Validate that all tags exist in local database
      const validTagIds = [];
      for (const tagId of tagIds) {
        const tag = await prisma.stashTag.findUnique({
          where: { id: tagId }
        });
        
        if (tag) {
          validTagIds.push(tagId);
        } else {
          console.warn(`⚠️  Tag ${tagId} not found in database, skipping`);
        }
      }
      
      if (validTagIds.length !== tagIds.length) {
        console.warn(`⚠️  ${tagIds.length - validTagIds.length} tag(s) not found, using ${validTagIds.length} valid tags`);
      }
      
      stashUpdates.tagIds = validTagIds;
    }
    if (details !== undefined) stashUpdates.details = details;
    if (date !== undefined) stashUpdates.date = date;
    if (url !== undefined) stashUpdates.url = url;
    if (coverImage !== undefined) stashUpdates.coverImage = coverImage;      // Handle episode URLs - append to existing URLs in Stash
      if (episodeUrls !== undefined && Array.isArray(episodeUrls) && episodeUrls.length > 0) {
        console.log(`   - Preparing to append ${episodeUrls.length} episode URL(s) to Stash`);
        stashUpdates.episodeUrls = episodeUrls;
      }
      
      console.log('   - Updates object keys:', Object.keys(stashUpdates));
      console.log('   - Full stashUpdates object:', JSON.stringify(stashUpdates, null, 2));
      
      try {
        const stashResult = await stashSyncService.updateScene(id, stashUpdates);
        console.log('   - Stash result:', JSON.stringify(stashResult, null, 2));
        
        if (!stashResult.success) {
          console.error('❌ [STASH UPDATE] Failed to update scene in Stash:', stashResult.error);
        } else {
          console.log('✅ [STASH UPDATE] Scene updated in Stash successfully!');
        }
      } catch (error) {
        console.error('❌ [STASH UPDATE] Exception during Stash update:', error);
      }
    } else {
      console.warn('⚠️ [STASH UPDATE] Stash service not configured, skipping update');
    }
  } // End of stashSyncService check
  } // End of hasStashRelevantUpdates check
  
  sendSuccess(res, updatedScene);
}));

// POST /api/stash/scenes/:id/watched - Mark Stash scene as watched
router.post('/scenes/:id/watched', asyncHandler(async (req, res) => {
  const sceneId = req.params.id;

  // Update our local database
  const updatedScene = await prisma.stashScene.update({
    where: { id: sceneId },
      data: {
        playCount: {
          increment: 1
        },
        lastPlayedAt: new Date()
      }
    });

    // Handle the case where playCount was null before increment
    // SQLite increment on null results in null, so we need to fix this
    let finalPlayCount = updatedScene.playCount;
    if (finalPlayCount === null) {
      const fixedScene = await prisma.stashScene.update({
        where: { id: sceneId },
        data: { playCount: 1 }
      });
      finalPlayCount = 1;
      updatedScene.playCount = 1;
    }

    // Also increment play count in Stash itself
    let stashResult = null;
    console.log('🔍 Checking Stash service for play count increment...');
    console.log('   - stashService exists:', !!stashSyncService);
    const isStashConfigured = stashSyncService ? await stashSyncService.isConfigured() : false;
    console.log('   - stashService.isConfigured():', isStashConfigured);
    
    if (stashSyncService && isStashConfigured) {
      console.log('📡 Incrementing play count in Stash...');
      stashResult = await stashSyncService.incrementScenePlayCount(sceneId);
      if (!stashResult.success) {
        console.warn('Failed to increment play count in Stash:', stashResult.error);
      } else {
        console.log('✅ Play count incremented in Stash successfully');
      }
    } else {
      console.warn('Stash service not configured, skipping remote play count increment');
      console.warn('   - Service exists:', !!stashSyncService);
      console.warn('   - Service configured:', isStashConfigured);
    }

  res.json({
    success: true,
    message: 'Scene marked as watched',
    scene: updatedScene,
    stashUpdate: stashResult
  });
}));

// Sync a single scene from Stash
router.post('/scenes/:id/sync', asyncHandler(async (req, res) => {
  const sceneId = req.params.id;
  console.log(`🔄 [Sync Scene] Syncing scene ${sceneId} from Stash`);

  try {
    // Get Stash settings
    const settings = await prisma.settings.findUnique({ where: { id: 1 } });
    if (!settings?.stashUrl) {
      return sendBadRequest(res, 'Stash URL not configured');
    }

    // Fetch scene from Stash
    const query = `
      query FindScene($id: ID!) {
        findScene(id: $id) {
          id
          title
          details
          url
          date
          rating100
          o_counter
          organized
          studio {
            id
            name
          }
          tags {
            id
            name
          }
          performers {
            id
            name
          }
          stash_ids {
            endpoint
            stash_id
          }
          files {
            path
            size
            duration
            video_codec
            audio_codec
            width
            height
            frame_rate
            bit_rate
          }
        }
      }
    `;

    const stashResponse = await fetch(`${settings.stashUrl}/graphql`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query,
        variables: { id: sceneId }
      })
    });

    const stashData = await stashResponse.json();
    const scene = stashData?.data?.findScene;

    if (!scene) {
      return sendBadRequest(res, 'Scene not found in Stash');
    }

    console.log(`   - Found scene in Stash: ${scene.title}`);

    await upsertSceneFromStash(prisma, scene);

    console.log(`✅ [Sync Scene] Scene ${sceneId} synced successfully`);
    sendSuccess(res, { sceneId, title: scene.title });

  } catch (error) {
    console.error('❌ [Sync Scene] Error:', error);
    sendServerError(res, `Failed to sync scene: ${error.message}`);
  }
}));

// DELETE /api/stash/scenes/bulk-delete - Delete multiple scenes
router.delete('/scenes/bulk-delete', asyncHandler(async (req, res) => {
  const { sceneIds, deleteFile = true, deleteGenerated = true } = req.body;

  if (!sceneIds || !Array.isArray(sceneIds) || sceneIds.length === 0) {
    return sendBadRequest(res, 'sceneIds array is required');
  }

  console.log(`🗑️ Bulk deleting ${sceneIds.length} scenes...`);
  console.log(`   - Delete files: ${deleteFile}`);
  console.log(`   - Delete generated: ${deleteGenerated}`);

  const results = [];
  let successCount = 0;
  let failCount = 0;

  // Get Stash settings once for all deletions
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  const stashUrl = settings?.stashUrl;
  const stashApiKey = settings?.stashApiKey;

  // Group links cascade away with the scene, so remember the groups to re-derive their performers afterwards
  const affectedGroupIds = [...new Set((await prisma.stashGroupScene.findMany({
    where: { sceneId: { in: sceneIds.map(String) } },
    select: { groupId: true }
  })).map(l => l.groupId))];

  for (const sceneId of sceneIds) {
    try {
      console.log(`   Processing scene ${sceneId}...`);

      // Delete from local database first
      let localDeleted = false;
      let clipsDeleted = 0;
      
      try {
        // First, delete all clips associated with this scene
        const clipDeletionResult = await prisma.stashClip.deleteMany({
          where: { sceneId: sceneId }
        });
        clipsDeleted = clipDeletionResult.count;
        
        // Then delete the scene
        await prisma.stashScene.delete({
          where: { id: sceneId }
        });
        localDeleted = true;
      } catch (localError) {
        if (localError.code === 'P2025') {
          console.log(`   ℹ️ Scene ${sceneId} not found in local database`);
        } else {
          throw localError;
        }
      }

      // Delete from Stash itself
      let stashDeleted = false;
      let stashError = null;

      if (stashUrl) {
        try {
          const mutation = `
            mutation SceneDestroy($id: ID!, $delete_file: Boolean, $delete_generated: Boolean) {
              sceneDestroy(input: {
                id: $id
                delete_file: $delete_file
                delete_generated: $delete_generated
              })
            }
          `;

          const variables = {
            id: sceneId,
            delete_file: deleteFile,
            delete_generated: deleteGenerated
          };

          const baseUrl = stashUrl.endsWith('/') ? stashUrl.slice(0, -1) : stashUrl;
          const graphqlUrl = `${baseUrl}/graphql`;

          const headers = {
            'Content-Type': 'application/json',
            'Accept': 'application/json'
          };

          if (stashApiKey) {
            headers['ApiKey'] = stashApiKey;
          }

          const fetch = require('node-fetch');
          const response = await fetch(graphqlUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              query: mutation,
              variables
            })
          });

          if (response.ok) {
            const jsonData = await response.json();
            if (jsonData.data?.sceneDestroy !== undefined) {
              stashDeleted = true;
            } else if (jsonData.errors) {
              stashError = `GraphQL errors: ${JSON.stringify(jsonData.errors)}`;
            }
          } else {
            stashError = `HTTP ${response.status}`;
          }
        } catch (error) {
          stashError = error.message;
        }
      }

      results.push({
        sceneId,
        success: true,
        localDeleted,
        clipsDeleted,
        stashDeleted,
        stashError
      });
      successCount++;
      console.log(`   ✅ Scene ${sceneId} deleted successfully`);

    } catch (error) {
      console.error(`   ❌ Failed to delete scene ${sceneId}:`, error.message);
      results.push({
        sceneId,
        success: false,
        error: error.message
      });
      failCount++;
    }
  }

  console.log(`✅ Bulk delete complete: ${successCount} succeeded, ${failCount} failed`);
  if (affectedGroupIds.length > 0) refreshGroupPerformersInBackground(prisma, affectedGroupIds);

  res.json({
    success: true,
    message: `Deleted ${successCount} scene(s)${failCount > 0 ? `, ${failCount} failed` : ''}`,
    successCount,
    failCount,
    results
  });
}));

router.delete('/scenes/:id', asyncHandler(async (req, res) => {
  try {
    const sceneId = req.params.id;
    // Query parameters to control deletion behavior (default to deleting both file and generated content)
    const { deleteFile = 'true', deleteGenerated = 'true' } = req.query;
    
    const deleteFileBoolean = deleteFile === 'true';
    const deleteGeneratedBoolean = deleteGenerated === 'true';
    
    console.log('🗑️ Deleting scene:', sceneId, 'deleteFile:', deleteFileBoolean, 'deleteGenerated:', deleteGeneratedBoolean);

  // Delete from local database first
  let localDeleted = false;
  let clipsDeleted = 0;
  try {
    // First, delete all clips associated with this scene
    const clipDeletionResult = await prisma.stashClip.deleteMany({
      where: { sceneId: sceneId }
    });
    clipsDeleted = clipDeletionResult.count;
    if (clipsDeleted > 0) {
      console.log(`✅ Deleted ${clipsDeleted} clips associated with scene`);
    }
    
    // Then delete the scene
    await prisma.stashScene.delete({
      where: { id: sceneId }
    });
    localDeleted = true;
    console.log('✅ Scene deleted from local database');
  } catch (localError) {
    if (localError.code === 'P2025') {
      console.log('ℹ️ Scene not found in local database (may not have been synced)');
    } else {
      console.error('❌ Error deleting from local database:', localError);
      throw localError;
    }
  }

  // Delete from Stash itself via direct GraphQL request
  let stashResult = null;
  try {
    // Get Stash settings
    const settings = await prisma.settings.findUnique({ where: { id: 1 } });
    const stashUrl = settings?.stashUrl;
    const stashApiKey = settings?.stashApiKey;
    
    if (!stashUrl) {
      console.warn('⚠️ Stash URL not configured - scene deleted from local database only');
      stashResult = {
        success: false,
        error: 'Stash URL not configured',
        message: 'Scene deleted from local database. To delete from Stash, configure Stash URL in settings.'
      };
    } else {
      console.log('🗑️ Deleting scene from Stash via GraphQL...');
      
      // Make direct GraphQL mutation to Stash
      const mutation = `
        mutation SceneDestroy($id: ID!, $delete_file: Boolean, $delete_generated: Boolean) {
          sceneDestroy(input: {
            id: $id
            delete_file: $delete_file
            delete_generated: $delete_generated
          })
        }
      `;
      
      const variables = {
        id: sceneId,
        delete_file: deleteFileBoolean,
        delete_generated: deleteGeneratedBoolean
      };
      
      const baseUrl = stashUrl.endsWith('/') ? stashUrl.slice(0, -1) : stashUrl;
      const graphqlUrl = `${baseUrl}/graphql`;
      
      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      };
      
      if (stashApiKey) {
        headers['ApiKey'] = stashApiKey;
      }
      
      const fetch = require('node-fetch');
      const response = await fetch(graphqlUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          query: mutation,
          variables
        })
      });
      
      if (!response.ok) {
        const errorText = await response.text();
        console.error('❌ Stash GraphQL request failed:', response.status, errorText);
        stashResult = {
          success: false,
          error: `Stash API request failed: ${response.status}`,
          message: 'Scene deleted from local database, but failed to delete from Stash.'
        };
      } else {
        const jsonData = await response.json();
        
        if (jsonData.errors) {
          console.error('❌ Stash GraphQL errors:', jsonData.errors);
          stashResult = {
            success: false,
            error: `GraphQL errors: ${JSON.stringify(jsonData.errors)}`,
            message: 'Scene deleted from local database, but Stash returned errors.'
          };
        } else if (jsonData.data && jsonData.data.sceneDestroy !== undefined) {
          console.log('✅ Scene deleted from Stash successfully');
          stashResult = {
            success: true,
            deleted: jsonData.data.sceneDestroy
          };
        } else {
          console.warn('⚠️ Unexpected response from Stash:', jsonData);
          stashResult = {
            success: false,
            error: 'Unexpected response from Stash API',
            message: 'Scene deleted from local database, but Stash response was unexpected.'
          };
        }
      }
    }
  } catch (stashError) {
    console.error('❌ Error deleting from Stash:', stashError);
    stashResult = {
      success: false,
      error: stashError.message
    };
  }

  res.json({
    success: true,
    message: stashResult?.success 
      ? 'Scene deleted from both local database and Stash'
      : 'Scene deleted from local database only',
    localDeleted,
    clipsDeleted,
    stashDeleted: stashResult?.success || false,
    stashResult,
    warning: !stashResult?.success ? stashResult?.message || 'Scene not deleted from Stash - may need manual cleanup' : null
  });
  } catch (error) {
  console.error('Error deleting Stash scene:', error);
  if (error.code === 'P2025') {
    res.status(404).json({ 
      error: 'Scene not found',
        message: 'The requested scene does not exist in local database'
      });
    } else {
      res.status(500).json({ 
        error: 'Failed to delete scene',
        message: error.message 
      });
    }
  }
}));

// PUT /api/stash/scenes/:id/studio - Update a scene's studio
router.put('/scenes/:id/studio', asyncHandler(async (req, res) => {
  const sceneId = req.params.id;
  const { studioId } = req.body;

  // Allow studioId to be null to remove studio
  if (studioId === undefined) {
    return sendBadRequest(res, 'studioId is required (use null to remove studio)');
  }

  console.log(`🎬 Updating studio for scene ${sceneId} to studio ${studioId === null ? 'null (remove)' : studioId}`);
  console.log(`   Scene ID type: ${typeof sceneId}, Studio ID type: ${typeof studioId}`);

  // Get Stash settings for direct GraphQL access
  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  const stashUrl = settings?.stashUrl;
  const stashApiKey = settings?.stashApiKey;
  
  let stashResult = { success: false, warning: null };
  
  if (!stashUrl) {
    console.warn('⚠️ Stash URL not configured, updating local database only');
    stashResult.warning = 'Stash not configured - updated local database only';
  } else {
    console.log('   🔄 Updating in Stash via GraphQL...');
    
    try {
      // Make direct GraphQL mutation to Stash
      const mutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            studio {
              id
              name
              image_path
            }
          }
        }
      `;
      
      const variables = {
        input: {
          id: sceneId,
          studio_id: studioId
        }
      };
      
      console.log('   GraphQL mutation:', mutation);
      console.log('   Variables:', variables);
      
      const headers = {
        'Content-Type': 'application/json'
      };
      
      if (stashApiKey) {
        headers['ApiKey'] = stashApiKey;
      }
      
      const response = await fetch(`${stashUrl}/graphql`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query: mutation, variables })
      });
      
      if (!response.ok) {
        throw new Error(`Stash API error: ${response.status} ${response.statusText}`);
      }
      
      const result = await response.json();
      
      if (result.errors && result.errors.length > 0) {
        throw new Error(`GraphQL errors: ${result.errors.map(e => e.message).join(', ')}`);
      }
      
      console.log('   ✅ Stash updated successfully:', result.data.sceneUpdate);
      stashResult = { success: true };
    } catch (error) {
      console.error('❌ Failed to update studio in Stash:', error.message);
      stashResult = {
        success: false,
        warning: `Studio updated locally but failed to update in Stash: ${error.message}`
      };
    }
  }

  // Update in local database
  console.log('   💾 Updating in local database...');
  const updatedScene = await prisma.stashScene.update({
    where: { id: sceneId },
    data: { studioId: studioId },
    include: {
      studioObject: true
    }
  });

  console.log('✅ Scene studio updated successfully');
  console.log('   Updated scene studio:', updatedScene.studioObject?.name);

  sendSuccess(res, {
    scene: updatedScene,
    stashUpdated: stashResult.success,
    warning: stashResult.warning,
    message: 'Studio updated successfully'
  });
}));

// POST /api/stash/scenes/:id/clips/generate - Generate clips for a scene
router.post('/scenes/:id/clips/generate', asyncHandler(async (req, res) => {
  try {
    const sceneId = req.params.id;
    console.log(`🎬 Generating clips for scene: ${sceneId}`);
    
    // Get the scene to check duration
    const scene = await prisma.stashScene.findUnique({
      where: { id: sceneId },
      select: { 
        id: true, 
        title: true, 
        duration: true,
        clips: {
          orderBy: { clipIndex: 'asc' }
        }
      }
    });
    
    if (!scene) {
      return res.status(404).json({ error: 'Scene not found' });
    }
    
    if (!scene.duration || scene.duration <= 0) {
      return res.status(400).json({ error: 'Scene duration not available' });
    }
    
    // Check if clips already exist
    if (scene.clips && scene.clips.length > 0) {
      console.log(`Clips already exist for scene ${sceneId} (${scene.clips.length} clips)`);
      return res.json({ 
        message: 'Clips already exist',
        clipCount: scene.clips.length,
        clips: scene.clips
      });
    }
    
    // Generate clips (1 minute each) with optimized final clip handling
    const clipDuration = 60; // 1 minute in seconds
    const totalDuration = scene.duration;
    
    console.log(`🎬 Generating optimized clips for scene ${sceneId} (${totalDuration}s)`);
    const clipsToCreate = generateOptimizedClips(sceneId, totalDuration, clipDuration);
    
    if (clipsToCreate.length === 0) {
      return res.status(400).json({ 
        error: 'Scene too short for clip generation',
        suggestion: 'Scene must be longer than 60 seconds',
        sceneDuration: totalDuration
      });
    }
    
    // Create clips in database
    const createdClips = await prisma.stashClip.createMany({
      data: clipsToCreate
    });
    
    console.log(`✅ Generated ${createdClips.count} clips for scene ${sceneId}`);
    
    // Return the created clips
    const clips = await prisma.stashClip.findMany({
      where: { sceneId: sceneId },
      orderBy: { clipIndex: 'asc' }
    });
    
    res.json({
      message: 'Clips generated successfully',
      clipCount: clips.length,
      totalDuration: totalDuration,
      clipDuration: clipDuration,
      clips: clips
    });
    
  } catch (error) {
    console.error('Error generating clips:', error);
    res.status(500).json({ error: error.message });
  }
}));

// GET /api/stash/scenes/:id/clips - Get clips for a specific scene
router.get('/scenes/:id/clips', asyncHandler(async (req, res) => {
  try {
    const sceneId = req.params.id;
    console.log(`📋 Getting clips for scene: ${sceneId}`);
    
    const clips = await prisma.stashClip.findMany({
      where: { sceneId: sceneId },
      orderBy: { clipIndex: 'asc' }
    });
    
    const watchedCount = clips.filter(clip => clip.watched).length;
    const unwatchedCount = clips.length - watchedCount;
    
    res.json({
      clips: clips,
      stats: {
        total: clips.length,
        watched: watchedCount,
        unwatched: unwatchedCount,
        watchedPercentage: clips.length > 0 ? Math.round((watchedCount / clips.length) * 100) : 0
      }
    });
    
  } catch (error) {
    console.error('Error getting scene clips:', error);
    res.status(500).json({ error: error.message });
  }
}));

// ===== CLIPS MANAGEMENT =====

// GET /api/stash/clips - Get all clips with pagination and filtering
router.get('/clips', asyncHandler(async (req, res) => {
  console.log('📋 Getting all clips with pagination...');
  
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || parseInt(req.query.perPage) || 20;
  const search = req.query.search || '';
  const watchStatus = req.query.watched; // 'true', 'false', or undefined for all
  const ratingFilter = req.query.rating; // '1'..'5' or 'unrated'
  const includeHigherRatings = req.query.includeHigherRatings === 'true';
  const tags = req.query.tags; // comma-separated tag IDs
  const sortBy = req.query.sortBy || 'createdAt';
  const sortDirection = (req.query.sortDirection || 'desc').toLowerCase(); // Ensure lowercase for Prisma
  
  const offset = (page - 1) * limit;
  
  // Build where clause
  const where = {};
  
  // Add search filter
  if (search) {
    where.scene = {
      title: {
        contains: search
      }
    };
  }
  
  // Add watch status filter
  if (watchStatus !== undefined) {
    where.watched = watchStatus === 'true';
  }

  // Add clip star rating filter
  if (ratingFilter !== undefined && ratingFilter !== '') {
    if (ratingFilter === 'unrated') {
      where.rating = null;
    } else {
      const parsedRating = parseInt(ratingFilter, 10);
      if (!isNaN(parsedRating) && parsedRating >= 1 && parsedRating <= 5) {
        where.rating = includeHigherRatings
          ? { gte: parsedRating }
          : parsedRating;
      }
    }
  }
  
  // Add tag filter
  if (tags) {
    const tagIds = tags.split(',').map(id => id.trim()).filter(Boolean);
    if (tagIds.length > 0) {
      where.tags = {
        some: {
          tagId: {
            in: tagIds
          }
        }
      };
    }
  }
  
  // Build sort object
  const validSortFields = ['createdAt', 'sceneTitle', 'duration', 'startTime', 'watchedAt', 'clipIndex'];
  const validatedSortBy = validSortFields.includes(sortBy) ? sortBy : 'createdAt';
  
  const orderBy = {};
  if (validatedSortBy === 'sceneTitle') {
    orderBy.scene = { title: sortDirection };
  } else {
    orderBy[validatedSortBy] = sortDirection;
  }
  
  // Get clips with pagination
  const clips = await prisma.stashClip.findMany({
    where,
    include: {
      tags: {
        include: {
          tag: {
            select: {
              id: true,
              name: true,
              favorite: true
            }
          }
        }
      },
      scene: {
        select: {
          id: true,
          title: true,
          path: true,
          duration: true,
          performers: {
            select: {
              performer: {
                select: {
                  name: true
                }
              }
            }
          },
          studioObject: {
            select: {
              name: true
            }
          }
        }
      }
    },
    orderBy,
    skip: offset,
    take: limit
  });
  
  // Get total count
  const totalClips = await prisma.stashClip.count({ where });
  const totalPages = Math.ceil(totalClips / limit);
  
  console.log(`📋 Found ${clips.length} clips (page ${page}/${totalPages})`);
  
  res.json({
    success: true,
    data: clips,
    pagination: {
      page: page,
      perPage: limit,
      total: totalClips,
      totalPages: totalPages
    }
  });
}));

// GET /clips/next - Get next clip for continuous playback
// NOTE: This route MUST come before /clips/:id to avoid matching "next" as an ID parameter
router.get('/clips/next', asyncHandler(async (req, res) => {
  console.log('🎲 Getting next clip for continuous playback...');

  const search = req.query.search || '';
  const watchStatus = req.query.watched; // 'true', 'false', or undefined
  const ratingFilter = req.query.rating; // '1'..'5' or 'unrated'
  const includeHigherRatings = req.query.includeHigherRatings === 'true';
  const tags = req.query.tags; // comma-separated tag IDs
  const hasClipFilters = Boolean(search || watchStatus !== undefined || ratingFilter || tags);

  const clipDetailInclude = {
    scene: {
      select: {
        id: true,
        title: true,
        path: true,
        duration: true,
        studio: true,
        performers: {
          include: {
            performer: {
              select: {
                id: true,
                name: true,
                image: true,
                disambiguation: true,
                favorite: true,
                url: true
              }
            }
          }
        },
        tags: {
          include: {
            tag: {
              include: {
                parentTags: {
                  include: {
                    parentTag: {
                      select: {
                        id: true,
                        name: true
                      }
                    }
                  }
                },
                childTags: {
                  include: {
                    childTag: {
                      select: {
                        id: true,
                        name: true
                      }
                    }
                  }
                }
              }
            }
          }
        },
        studioObject: {
          select: {
            id: true,
            name: true,
            url: true,
            image: true
          }
        }
      }
    },
    tags: {
      include: {
        tag: {
          include: {
            parentTags: {
              include: {
                parentTag: {
                  select: {
                    id: true,
                    name: true
                  }
                }
              }
            },
            childTags: {
              include: {
                childTag: {
                  select: {
                    id: true,
                    name: true
                  }
                }
              }
            }
          }
        }
      }
    }
  };

  let selectedClip;
  let selectedScene = null;

  if (hasClipFilters) {
    const filteredWhere = {};

    if (search) {
      filteredWhere.scene = {
        title: {
          contains: search
        }
      };
    }

    if (watchStatus !== undefined) {
      filteredWhere.watched = watchStatus === 'true';
    }

    if (ratingFilter !== undefined && ratingFilter !== '') {
      if (ratingFilter === 'unrated') {
        filteredWhere.rating = null;
      } else {
        const parsedRating = parseInt(ratingFilter, 10);
        if (!isNaN(parsedRating) && parsedRating >= 1 && parsedRating <= 5) {
          filteredWhere.rating = includeHigherRatings
            ? { gte: parsedRating }
            : parsedRating;
        }
      }
    }

    if (tags) {
      const tagIds = tags.split(',').map(id => id.trim()).filter(Boolean);
      if (tagIds.length > 0) {
        filteredWhere.tags = {
          some: {
            tagId: {
              in: tagIds
            }
          }
        };
      }
    }

    const filteredClips = await prisma.stashClip.findMany({
      where: filteredWhere,
      select: {
        id: true,
        watched: true
      }
    });

    if (filteredClips.length === 0) {
      return sendBadRequest(res, 'No clips match the current filters');
    }

    let clipPool = filteredClips;
    if (watchStatus === undefined) {
      const unwatchedClips = filteredClips.filter((clip) => !clip.watched);
      if (unwatchedClips.length > 0) {
        clipPool = unwatchedClips;
      }
    }

    const randomClip = clipPool[Math.floor(Math.random() * clipPool.length)];
    selectedClip = await prisma.stashClip.findUnique({
      where: { id: randomClip.id },
      include: clipDetailInclude
    });

    if (!selectedClip) {
      return sendBadRequest(res, 'Failed to load filtered clip details');
    }

    selectedScene = selectedClip.scene || null;
    console.log(`🎯 Selected filtered clip ${selectedClip.clipIndex + 1} from scene: ${selectedClip.scene?.title || selectedClip.sceneId}`);
  }
  
  if (!selectedClip) {
    // Get a random scene with some randomness factors
    const totalScenes = await prisma.stashScene.count();
    
    if (totalScenes === 0) {
      return sendBadRequest(res, 'No scenes found in database');
    }
    
    // Generate random offset to get different scene each time
    const randomOffset = Math.floor(Math.random() * totalScenes);
    
    selectedScene = await prisma.stashScene.findFirst({
      skip: randomOffset,
      include: {
        performers: {
          include: {
            performer: {
              select: {
                name: true
              }
            }
          }
        }
      }
    });
    
    if (!selectedScene) {
      return sendBadRequest(res, 'No scene found');
    }
    
    console.log(`🎬 Selected scene: ${selectedScene.title} (${selectedScene.performers.map(p => p.performer.name).join(', ')})`);
  
    // Check if scene has existing clips
    const existingClips = await prisma.stashClip.findMany({
    where: { sceneId: selectedScene.id },
    include: {
      scene: {
        select: {
          id: true,
          title: true,
          path: true,
          duration: true,
          studio: true,
          performers: {
            include: {
              performer: {
                select: {
                  id: true,
                  name: true,
                  image: true,
                  disambiguation: true,
                  favorite: true,
                  url: true
                }
              }
            }
          },
          tags: {
            include: {
              tag: {
                include: {
                  parentTags: {
                    include: {
                      parentTag: {
                        select: {
                          id: true,
                          name: true
                        }
                      }
                    }
                  },
                  childTags: {
                    include: {
                      childTag: {
                        select: {
                          id: true,
                          name: true
                        }
                      }
                    }
                  }
                }
              }
            }
          },
          studioObject: {
            select: {
              id: true,
              name: true,
              url: true,
              image: true
            }
          }
        }
      }
    }
  });
  
    if (existingClips.length > 0) {
    // Filter for unwatched clips
    const unwatchedClips = existingClips.filter(clip => !clip.watched);
    
    if (unwatchedClips.length > 0) {
      // Select random unwatched clip from this scene
      const randomIndex = Math.floor(Math.random() * unwatchedClips.length);
      selectedClip = unwatchedClips[randomIndex];
      console.log(`🎯 Found ${unwatchedClips.length} unwatched clips, selected clip ${selectedClip.clipIndex + 1} from scene: ${selectedScene.title}`);
    } else {
      // All clips from this scene are watched - reset them and pick random one
      await prisma.stashClip.updateMany({
        where: { sceneId: selectedScene.id },
        data: { 
          watched: false,
          watchedAt: null
        }
      });
      
      // Select random clip from the reset clips
      const randomClipIndex = Math.floor(Math.random() * existingClips.length);
      selectedClip = existingClips[randomClipIndex];
      selectedClip.watched = false;
      console.log(`♻️ Reset ${existingClips.length} clips for scene: ${selectedScene.title}, selected clip ${selectedClip.clipIndex + 1}`);
    }
    } else {
    // Scene has no clips - generate them
    const clipDuration = 60; // 1 minute clips
    
    console.log(`🎬 Generating optimized clips for scene: ${selectedScene.title} (${selectedScene.duration}s)`);
    const clipsToCreate = generateOptimizedClips(selectedScene.id, selectedScene.duration, clipDuration);
    
    // This should never happen now since we create clips for scenes of any length
    if (clipsToCreate.length === 0) {
      return sendBadRequest(res, 'Unexpected error: No clips generated for scene', {
        suggestion: 'Please try again or contact support'
      });
    }
    
    // SQLite in this environment does not support createMany skipDuplicates, so create clips idempotently via upsert.
    for (const clipData of clipsToCreate) {
      await retryDatabaseOperation(async () => {
        await prisma.stashClip.upsert({
          where: {
            sceneId_clipIndex: {
              sceneId: clipData.sceneId,
              clipIndex: clipData.clipIndex
            }
          },
          update: {
            startTime: clipData.startTime,
            endTime: clipData.endTime,
            duration: clipData.duration
          },
          create: clipData
        });
      }, 5, 500);
    }
    
    console.log('✨ Created clips for scene:', {
      sceneId: selectedScene.id,
      clipCount: clipsToCreate.length,
      clipIndexes: clipsToCreate.map(c => c.clipIndex)
    });
    
    // Get a random generated clip
    const randomClipIndex = Math.floor(Math.random() * clipsToCreate.length);
    console.log('🎲 Selecting random clip with index:', randomClipIndex);
    
      selectedClip = await prisma.stashClip.findFirst({
      where: { 
        sceneId: selectedScene.id,
        clipIndex: randomClipIndex
      },
      include: {
        scene: {
          select: {
            id: true,
            title: true,
            path: true,
            duration: true,
            studio: true,
            performers: {
              include: {
                performer: {
                  select: {
                    id: true,
                    name: true,
                    image: true,
                    disambiguation: true,
                    favorite: true,
                    url: true
                  }
                }
              }
            },
            tags: {
              include: {
                tag: {
                  include: {
                    parentTags: {
                      include: {
                        parentTag: {
                          select: {
                            id: true,
                            name: true
                          }
                        }
                      }
                    },
                    childTags: {
                      include: {
                        childTag: {
                          select: {
                            id: true,
                            name: true
                          }
                        }
                      }
                    }
                  }
                }
              }
            },
            studioObject: {
              select: {
                id: true,
                name: true,
                url: true,
                image: true
              }
            }
          }
        },
        tags: {
          include: {
            tag: {
              include: {
                parentTags: {
                  include: {
                    parentTag: {
                      select: {
                        id: true,
                        name: true
                      }
                    }
                  }
                },
                childTags: {
                  include: {
                    childTag: {
                      select: {
                        id: true,
                        name: true
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    });
    
      console.log(`✅ Generated ${clipsToCreate.length} optimized clips for scene: ${selectedScene.title}, selected clip ${randomClipIndex + 1}`);
    }
  }
  
  // Verify we have a valid clip
  if (!selectedClip || !selectedClip.id) {
    console.error('❌ Failed to select a clip:', {
      selectedClipExists: !!selectedClip,
      selectedClipId: selectedClip?.id,
      sceneId: selectedScene?.id
    });
    return sendBadRequest(res, 'Failed to select clip', {
      reason: 'Clip selection returned null or invalid data',
      suggestion: 'Please try again'
    });
  }
  
  // Get connection status for stream URL
  const settings = await prisma.settings.findFirst();
  let stashUrl = settings?.stashUrl || process.env.STASH_URL || process.env.STASH_URL_FALLBACK_1 || 
                 process.env.STASH_URL_FALLBACK_2 || process.env.STASH_URL_FALLBACK_3;
  
  // Normalize URL - remove trailing slashes
  if (stashUrl) {
    stashUrl = stashUrl.replace(/\/+$/, '');
  }
  
  if (!stashUrl) {
    return sendBadRequest(res, 'Stash URL not configured in settings or environment');
  }
  
  // Build stream URL (stashUrl is already normalized)  
  const streamUrl = `${stashUrl}/scene/${selectedClip.scene.id}/stream`;
  
  // Mark clip as watched immediately
  await prisma.stashClip.update({
    where: { id: selectedClip.id },
    data: { 
      watched: true,
      watchedAt: new Date()
    }
  });
  
  console.log(`✅ Next clip marked as watched:`, {
    clipId: selectedClip.id,
    sceneId: selectedClip.scene.id,
    clipIndex: selectedClip.clipIndex,
    startTime: selectedClip.startTime,
    endTime: selectedClip.endTime
  });
  
  // Debug: Log tag hierarchy data
  if (selectedClip.scene?.tags && selectedClip.scene.tags.length > 0) {
    console.log('🏷️ Scene tags with hierarchy:');
    selectedClip.scene.tags.forEach(tagRelation => {
      const tag = tagRelation.tag;
      console.log(`  - ${tag.name}: parents=${tag.parentTags?.length || 0}, children=${tag.childTags?.length || 0}`);
    });
  }
  
  // Get current count of unwatched clips across all scenes
  const totalUnwatchedClips = await prisma.stashClip.count({
    where: { watched: false }
  });
  
  res.json({
    message: 'Next clip selected successfully',
    clip: selectedClip,
    totalUnwatchedClips: totalUnwatchedClips,
    playbackInfo: {
      streamUrl: streamUrl,
      startTime: selectedClip.startTime,
      endTime: selectedClip.endTime,
      duration: selectedClip.duration
    }
  });
}));

// POST /clips/reset - Reset all clips to unwatched
// NOTE: This route MUST come before /clips/:id to avoid matching "reset" as an ID parameter
router.post('/clips/reset', asyncHandler(async (req, res) => {
  console.log('🔄 Resetting all clips watched status...');
  
  const result = await prisma.stashClip.updateMany({
    where: { watched: true },
    data: { 
      watched: false,
      watchedAt: null
    }
  });
  
  console.log(`✅ Reset ${result.count} clips to unwatched`);
  
  res.json({
    message: 'All clips reset to unwatched',
    resetCount: result.count
  });
}));

// GET /clips/:id - Single clip details
// NOTE: This route MUST come after specific /clips/* routes to avoid shadowing them
router.get('/clips/:id', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  
  // Validate that clipId is a valid number
  if (isNaN(clipId) || clipId <= 0) {
    return sendBadRequest(res, 'Invalid clip ID', {
      provided: req.params.id,
      message: 'Clip ID must be a valid positive integer'
    });
  }

  const clip = await prisma.stashClip.findUnique({
    where: { id: clipId },
    include: {
      tags: {
        include: {
          tag: {
            select: {
              id: true,
              name: true,
              favorite: true
            }
          }
        }
      },
      scene: {
        select: {
          id: true,
          title: true,
          date: true,
          duration: true,
          rating: true,
          studioObject: {
            select: {
              id: true,
              name: true
            }
          },
          performers: {
            select: {
              performer: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          }
        }
      }
    }
  });

  if (!clip) {
    return sendBadRequest(res, `Clip with ID ${clipId} not found`);
  }

  // Transform data to match expected format
  const transformedClip = {
    id: clip.id,
    name: clip.name || `Clip ${clip.clipIndex}`,
    duration: clip.duration,
    startTime: clip.startTime,
    endTime: clip.endTime,
    clipIndex: clip.clipIndex,
    sceneId: clip.sceneId,
    sceneTitle: clip.scene?.title,
    watched: clip.watched,
    watchedAt: clip.watchedAt,
    createdAt: clip.createdAt,
    tags: clip.tags.map(ct => ct.tag),
    scene: clip.scene ? {
      id: clip.scene.id,
      title: clip.scene.title,
      date: clip.scene.date,
      rating: clip.scene.rating,
      duration: clip.scene.duration,
      studioName: clip.scene.studioObject?.name
    } : null
  };

  sendSuccess(res, transformedClip);
}));

// PUT /api/stash/clips/:id/rating - Update clip rating
router.put('/clips/:id/rating', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  const { rating } = req.body;
  
  console.log(`⭐ Updating clip ${clipId} rating to ${rating}...`);
  
  // Validate rating (1-5 or null to remove rating)
  if (rating !== null && (rating < 1 || rating > 5 || !Number.isInteger(rating))) {
    return sendBadRequest(res, 'Rating must be an integer between 1 and 5, or null to remove rating');
  }
  
  const updatedClip = await prisma.stashClip.update({
    where: { id: clipId },
    data: { rating },
    include: {
      scene: {
        select: {
          id: true,
          title: true
        }
      }
    }
  });
  
  console.log(`⭐ Clip ${clipId} rating updated to ${rating}`);
  
  sendSuccess(res, {
    message: 'Clip rating updated',
    clip: updatedClip
  });
}));

// POST /api/stash/clips/:id/watched - Mark clip as watched
router.post('/clips/:id/watched', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  console.log(`✅ Marking clip ${clipId} as watched...`);
  
  const updatedClip = await prisma.stashClip.update({
    where: { id: clipId },
    data: { 
      watched: true,
      watchedAt: new Date()
    },
    include: {
      scene: {
        select: {
          id: true,
          title: true
        }
      }
    }
  });
  
  console.log(`✅ Clip ${clipId} marked as watched`);
  
  res.json({
    message: 'Clip marked as watched',
    clip: updatedClip
  });
}));

// POST /api/stash/clips/:id/play - Play a specific clip by ID
router.post('/clips/:id/play', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  console.log(`▶️ Playing clip: ${clipId}`);

  // Get the clip with scene information
  const clip = await prisma.stashClip.findUnique({
    where: { id: clipId },
    include: {
      scene: {
        select: {
          id: true,
          title: true,
          url: true
        }
      }
    }
  });

  if (!clip) {
    return sendBadRequest(res, 'Clip not found');
  }

  console.log(`▶️ Found clip for scene: ${clip.scene.title}`);

  // Construct streaming URL - prioritize database settings over environment
  const settings = await prisma.settings.findFirst();
  const stashUrl = settings?.stashUrl || process.env.STASH_URL;
  let streamUrl = `${stashUrl}/scene/${clip.sceneId}/stream`;
  
  console.log(`▶️ Stream URL: ${streamUrl}`);

  sendSuccess(res, {
    clip,
    streamUrl,
    message: `Playing clip ${clip.clipIndex + 1} from "${clip.scene.title}"`
  });
}));

// POST /api/stash/clip-play - Select and play a random clip from a random scene
router.post('/clip-play', asyncHandler(async (req, res) => {
  console.log('🎬 Starting Clip Play - selecting random scene and checking/generating clips...');
  
  // First, get all scenes from Stash database
  const allScenes = await prisma.stashScene.findMany({
    select: {
      id: true,
      title: true,
      path: true,
      duration: true
    },
    where: {
      duration: { gt: 60 } // Only scenes longer than 1 minute
    }
  });
  
  if (allScenes.length === 0) {
    return sendBadRequest(res, 'No scenes available for clip generation', {
      suggestion: 'Sync with Stash to populate scene library'
    });
  }

  // ALWAYS start by selecting a random scene first
  const randomSceneIndex = Math.floor(Math.random() * allScenes.length);
  const selectedScene = allScenes[randomSceneIndex];
  
  console.log(`🎲 Selected random scene: ${selectedScene.title}`);
  
  let selectedClip;
  
  // Check if this scene has any clips
  const existingClips = await prisma.stashClip.findMany({
    where: { sceneId: selectedScene.id },
    include: {
      scene: {
        select: {
          id: true,
          title: true,
          path: true,
          duration: true
        }
      },
      tags: {
        include: {
          tag: {
            include: {
              parentTags: {
                include: {
                  parentTag: {
                    select: {
                      id: true,
                      name: true
                    }
                  }
                }
              },
              childTags: {
                include: {
                  childTag: {
                    select: {
                      id: true,
                      name: true
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  });
  
  if (existingClips.length > 0) {
    // Scene has clips - check if any are unwatched
    const unwatchedClips = existingClips.filter(clip => !clip.watched);
    
    if (unwatchedClips.length > 0) {
      // Select random unwatched clip from this scene
      const randomIndex = Math.floor(Math.random() * unwatchedClips.length);
      selectedClip = unwatchedClips[randomIndex];
      console.log(`📋 Found ${unwatchedClips.length} unwatched clips, selected clip ${selectedClip.clipIndex + 1} from scene: ${selectedScene.title}`);
    } else {
      // All clips from this scene are watched - reset them and pick random one
      await prisma.stashClip.updateMany({
        where: { sceneId: selectedScene.id },
        data: { 
          watched: false,
          watchedAt: null
        }
      });
      
      // Select random clip from the reset clips
      const randomClipIndex = Math.floor(Math.random() * existingClips.length);
      selectedClip = existingClips[randomClipIndex];
      selectedClip.watched = false;
      console.log(`♻️ Reset ${existingClips.length} clips for scene: ${selectedScene.title}, selected clip ${selectedClip.clipIndex + 1}`);
    }
  } else {
    // Scene has no clips - generate them
    const clipDuration = 60; // 1 minute clips
    
    console.log(`🎬 Generating optimized clips for scene: ${selectedScene.title} (${selectedScene.duration}s)`);
    const clipsToCreate = generateOptimizedClips(selectedScene.id, selectedScene.duration, clipDuration);
    
    if (clipsToCreate.length === 0) {
      return sendBadRequest(res, 'Selected scene too short for clip generation', {
        suggestion: 'Scene must be longer than 60 seconds'
      });
    }
    
    // Bulk create clips
    await prisma.stashClip.createMany({
      data: clipsToCreate
    });
    
    // Get a random generated clip
    const randomClipIndex = Math.floor(Math.random() * clipsToCreate.length);
    selectedClip = await prisma.stashClip.findFirst({
      where: { 
        sceneId: selectedScene.id,
        clipIndex: randomClipIndex
      },
      include: {
        scene: {
          select: {
            id: true,
            title: true,
            path: true,
            duration: true
          }
        },
        tags: {
          include: {
            tag: {
              include: {
                parentTags: {
                  include: {
                    parentTag: {
                      select: {
                        id: true,
                        name: true
                      }
                    }
                  }
                },
                childTags: {
                  include: {
                    childTag: {
                      select: {
                        id: true,
                        name: true
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    });
    
    console.log(`✅ Generated ${clipsToCreate.length} optimized clips for scene: ${selectedScene.title}, selected clip ${randomClipIndex + 1}`);
  }
  
  // Verify we have a valid clip
  if (!selectedClip || !selectedClip.id) {
    console.error('❌ Failed to select a clip:', {
      selectedClipExists: !!selectedClip,
      selectedClipId: selectedClip?.id,
      sceneId: selectedScene?.id
    });
    return sendBadRequest(res, 'Failed to select clip', {
      reason: 'Clip selection returned null or invalid data',
      suggestion: 'Please try again'
    });
  }
  
  // Get connection status for stream URL
  const settings = await prisma.settings.findFirst();
  let stashUrl = settings?.stashUrl || process.env.STASH_URL || process.env.STASH_URL_FALLBACK_1 || 
                 process.env.STASH_URL_FALLBACK_2 || process.env.STASH_URL_FALLBACK_3;
  
  // Normalize URL - remove trailing slashes
  if (stashUrl) {
    stashUrl = stashUrl.replace(/\/+$/, '');
  }
  
  if (!stashUrl) {
    return sendBadRequest(res, 'Stash URL not configured in settings or environment');
  }
  
  // Build stream URL (stashUrl is already normalized)
  const streamUrl = `${stashUrl}/scene/${selectedClip.scene.id}/stream`;
  
  // Build Android companion app message
  const androidMessage = {
    type: 'STASH_PLAYBACK',
    action: 'PLAY_CLIP',
    scene: {
      id: selectedClip.scene.id,
      title: selectedClip.scene.title,
      streamUrl: streamUrl,
      startTime: selectedClip.startTime,
      endTime: selectedClip.endTime,
      duration: selectedClip.duration,
      clipIndex: selectedClip.clipIndex + 1, // Human-readable index
      totalClips: Math.floor(selectedClip.scene.duration / 60),
      stashUrl: stashUrl
    },
    clip: {
      id: selectedClip.id,
      clipIndex: selectedClip.clipIndex,
      startTime: selectedClip.startTime,
      endTime: selectedClip.endTime,
      duration: selectedClip.duration
    },
    timestamp: new Date().toISOString()
  };
  
  console.log(`🎯 Selected clip ${selectedClip.clipIndex + 1} from scene: ${selectedClip.scene.title}`);
  
  // Also attempt HTTP forward for legacy support
  try {
    const response = await fetch('http://localhost:8080/play', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'play_clip',
        scene: androidMessage.scene,
        clip: androidMessage.clip
      }),
      signal: AbortSignal.timeout(2000)
    });
    
    if (response.ok) {
      console.log('HTTP clip play command sent successfully to Android app');
    }
  } catch (httpError) {
    console.log('Android HTTP app not available (using WebSocket only)');
  }
  
  // Mark clip as watched
  await prisma.stashClip.update({
    where: { id: selectedClip.id },
    data: { 
      watched: true,
      watchedAt: new Date()
    }
  });
  
  console.log(`✅ Clip ${selectedClip.id} marked as watched`);
  
  // Get current count of unwatched clips across all scenes
  const totalUnwatchedClips = await prisma.stashClip.count({
    where: { watched: false }
  });
  
  res.json({
    message: 'Clip play started successfully',
    clip: selectedClip,
    totalUnwatchedClips: totalUnwatchedClips,
    playbackInfo: {
      streamUrl: streamUrl,
      startTime: selectedClip.startTime,
      endTime: selectedClip.endTime,
      duration: selectedClip.duration
    }
  });
}));

// GET /stats - Get Stash database statistics
router.get('/stats', asyncHandler(async (req, res) => {
  console.log('📊 Fetching Stash database statistics...');
  
  // Get counts from each table
  const [scenesCount, performersCount, studiosCount, tagsCount, clipsCount] = await Promise.all([
    prisma.stashScene.count(),
    prisma.stashPerformer.count(),
    prisma.stashStudio.count(),
    prisma.stashTag.count(),
    prisma.stashClip.count()
  ]);

  // Get top 10 performers by scene count
  const topPerformers = await prisma.stashPerformer.findMany({
    select: {
      id: true,
      name: true,
      image: true,
      _count: {
        select: {
          scenes: true
        }
      }
    },
    orderBy: {
      scenes: {
        _count: 'desc'
      }
    },
    take: 10
  });

  // Get top 10 studios by scene count
  const topStudios = await prisma.stashStudio.findMany({
    where: {
      name: {
        not: 'Only Fans'
      }
    },
    select: {
      id: true,
      name: true,
      image: true,
      _count: {
        select: {
          scenes: true
        }
      }
    },
    orderBy: {
      scenes: {
        _count: 'desc'
      }
    },
    take: 10
  });

  const stats = {
    scenes: scenesCount,
    performers: performersCount,
    studios: studiosCount,
    tags: tagsCount,
    clips: clipsCount,
    topPerformers: topPerformers.map(p => ({
      id: p.id,
      name: p.name,
      image: p.image,
      sceneCount: p._count.scenes
    })),
    topStudios: topStudios.map(s => ({
      id: s.id,
      name: s.name,
      image: s.image,
      sceneCount: s._count.scenes
    })),
    lastUpdated: new Date().toISOString()
  };

  console.log('📊 Stats retrieved:', stats);

  res.json({
    success: true,
    stats
  });
}));

// GET /stats/tags - Get tag statistics for charts
router.get('/stats/tags', asyncHandler(async (req, res) => {
  const { parentId } = req.query;
  
  console.log('📊 Fetching tag statistics...', parentId ? `for parent: ${parentId}` : 'top-level');
  
  let tags;
  
  if (parentId) {
    // Get child tags of the specified parent
    const hierarchies = await prisma.stashTagHierarchy.findMany({
      where: { parentTagId: parentId },
      select: {
        childTag: {
          select: {
            id: true,
            name: true,
            _count: {
              select: {
                scenes: true,
                performers: true,
                childTags: true
              }
            }
          }
        }
      }
    });
    
    tags = hierarchies.map(h => h.childTag);
    
    // Filter out excluded tags
    tags = tags.filter(tag => tag.name !== 'zzHide' && tag.name !== '__Watched');
  } else {
    // Get all tags with counts
    const allTags = await prisma.stashTag.findMany({
      where: {
        name: {
          notIn: ['zzHide', '__Watched']
        }
      },
      select: {
        id: true,
        name: true,
        _count: {
          select: {
            scenes: true,
            performers: true,
            childTags: true,
            parentTags: true
          }
        }
      }
    });
    
    // Filter to only include top-level tags (tags with no parents)
    tags = allTags.filter(tag => tag._count.parentTags === 0);
  }
  
  // Sort by scene count descending
  tags.sort((a, b) => b._count.scenes - a._count.scenes);
  
  const tagStats = tags.map(tag => ({
    id: tag.id,
    name: tag.name,
    sceneCount: tag._count.scenes,
    performerCount: tag._count.performers,
    hasChildren: tag._count.childTags > 0
  }));
  
  console.log(`📊 Found ${tagStats.length} tags`);
  
  res.json({
    success: true,
    data: tagStats
  });
}));

// GET /performers - Stash performers endpoint
router.get('/performers', asyncHandler(async (req, res) => {
  const { page = 1, perPage = 20, filter = '', search = '', startsWith = 'false', minClipRating, maxClipRating } = req.query;
  
  const skip = (parseInt(page) - 1) * parseInt(perPage);
  const take = parseInt(perPage);
  
  // Use 'search' or 'filter' parameter (search takes precedence for compatibility)
  const searchQuery = search || filter;
  const useStartsWith = startsWith === 'true';
  
  // Build search filter for name and alias
  // SQLite LIKE is case-insensitive by default for ASCII characters
  // PostgreSQL requires mode: 'insensitive' for case-insensitive search
  let searchFilter;
  
  if (searchQuery) {
    // Detect database type from DATABASE_URL
    const isPostgres = process.env.DATABASE_URL && process.env.DATABASE_URL.includes('postgresql');
    
    if (isPostgres) {
      // PostgreSQL: Use mode: 'insensitive'
      searchFilter = {
        OR: [
          { name: useStartsWith ? { startsWith: searchQuery, mode: 'insensitive' } : { contains: searchQuery, mode: 'insensitive' } },
          { alias: useStartsWith ? { startsWith: searchQuery, mode: 'insensitive' } : { contains: searchQuery, mode: 'insensitive' } },
          { disambiguation: useStartsWith ? { startsWith: searchQuery, mode: 'insensitive' } : { contains: searchQuery, mode: 'insensitive' } }
        ]
      };
    } else {
      // SQLite: LIKE is case-insensitive by default
      searchFilter = {
        OR: [
          { name: useStartsWith ? { startsWith: searchQuery } : { contains: searchQuery } },
          { alias: useStartsWith ? { startsWith: searchQuery } : { contains: searchQuery } },
          { disambiguation: useStartsWith ? { startsWith: searchQuery } : { contains: searchQuery } }
        ]
      };
    }
  } else {
    searchFilter = {};
  }
  
  console.log(`🔍 [PERFORMERS] Searching with query: "${searchQuery}" (startsWith: ${useStartsWith})`);
  
  // Get total count
  const total = await prisma.stashPerformer.count({
    where: searchFilter
  });
  
  console.log(`📊 [PERFORMERS] Found ${total} total matches`);
  
  // Get performers with related data
  const performers = await prisma.stashPerformer.findMany({
    where: searchFilter,
    include: {
      tags: {
        include: {
          tag: true
        }
      },
      scenes: {
        include: {
          scene: {
            select: {
              id: true,
              title: true
            }
          }
        }
      }
    },
    orderBy: { name: 'asc' },
    skip: skip,
    take: take
  });
  
  console.log(`✅ [PERFORMERS] Returning ${performers.length} performers for page ${page}`);
  
  // Filter by clip rating if requested (requires post-query filtering)
  let filteredPerformers = performers;
  if (minClipRating || maxClipRating) {
    // Get all scene IDs for all performers
    const allSceneIds = new Set();
    performers.forEach(p => {
      p.scenes.forEach(s => allSceneIds.add(s.sceneId));
    });
    
    // Get clip ratings for all those scenes
    const clipRatings = await prisma.stashClip.groupBy({
      by: ['sceneId'],
      where: {
        sceneId: { in: Array.from(allSceneIds) },
        rating: { not: null }
      },
      _avg: {
        rating: true
      }
    });
    
    const sceneClipRatingMap = new Map();
    clipRatings.forEach(cr => {
      if (cr._avg.rating) {
        sceneClipRatingMap.set(cr.sceneId, cr._avg.rating);
      }
    });
    
    // Calculate average clip rating for each performer
    filteredPerformers = performers.filter(performer => {
      const performerClipRatings = performer.scenes
        .map(s => sceneClipRatingMap.get(s.sceneId))
        .filter(r => r != null);
      
      if (performerClipRatings.length === 0) return false; // No rated clips
      
      const avgRating = performerClipRatings.reduce((sum, r) => sum + r, 0) / performerClipRatings.length;
      
      if (minClipRating && avgRating < parseFloat(minClipRating)) return false;
      if (maxClipRating && avgRating > parseFloat(maxClipRating)) return false;
      return true;
    });
  }
  
  // Calculate aggregate clip ratings for all filtered performers
  const allSceneIds = new Set();
  filteredPerformers.forEach(p => {
    p.scenes.forEach(s => allSceneIds.add(s.sceneId));
  });
  
  let sceneClipRatingMap = new Map();
  if (allSceneIds.size > 0) {
    const clipRatings = await prisma.stashClip.groupBy({
      by: ['sceneId'],
      where: {
        sceneId: { in: Array.from(allSceneIds) },
        rating: { not: null }
      },
      _avg: {
        rating: true
      }
    });
    
    clipRatings.forEach(cr => {
      if (cr._avg.rating) {
        sceneClipRatingMap.set(cr.sceneId, cr._avg.rating);
      }
    });
  }
  
  // Transform data to match expected format
  const transformedPerformers = filteredPerformers.map(performer => {
    const performerClipRatings = performer.scenes
      .map(s => sceneClipRatingMap.get(s.sceneId))
      .filter(r => r != null);
    
    const avgClipRating = performerClipRatings.length > 0
      ? Math.round((performerClipRatings.reduce((sum, r) => sum + r, 0) / performerClipRatings.length) * 10) / 10
      : null;
    
    return {
    id: performer.id,
    name: performer.name,
    disambiguation: performer.disambiguation,
    alias: performer.alias,
    favorite: performer.favorite,
    ignore_auto_tag: performer.ignore_auto_tag,
    birthdate: performer.birthdate,
    ethnicity: performer.ethnicity,
    country: performer.country,
    eye_color: performer.eye_color,
    height: performer.height,
    measurements: performer.measurements,
    fake_tits: performer.fake_tits,
    career_length: performer.career_length,
    tattoos: performer.tattoos,
    piercings: performer.piercings,
    image: performer.image,
    instagram: performer.instagram,
    twitter: performer.twitter,
    url: performer.url,
    tags: performer.tags.map(pt => ({
      id: pt.tag.id,
      name: pt.tag.name
    })),
    scene_count: performer.scenes.length,
    clipRating: avgClipRating
  };
  });
  
  res.json({
    success: true,
    data: transformedPerformers,
    pagination: {
      page: parseInt(page),
      perPage: parseInt(perPage),
      total: total,
      totalPages: Math.ceil(total / parseInt(perPage))
    }
  });
}));

/**
 * GET /api/stash/performers/body-attributes
 * Get all body attribute tags (children of "Body Attributes" parent tag)
 * NOTE: This MUST come before /performers/:id to avoid route collision
 */
router.get('/performers/body-attributes', asyncHandler(async (req, res) => {
  const ScenePerformerService = require('../services/scenePerformerService');
  const scenePerformerService = new ScenePerformerService();
  
  const bodyTags = await scenePerformerService.getBodyAttributeTagsHierarchy();
  sendSuccess(res, bodyTags);
}));

// GET /performers/:id - Single performer details
router.get('/performers/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Fetch performer with tags and ALL scenes with their tags
  const performer = await prisma.stashPerformer.findUnique({
    where: { id },
    include: {
      tags: { include: { tag: true } },
      ethnicityTag: true, // Include the ethnicity tag relation
      scenes: {
        include: {
          scene: {
            select: { id: true, title: true, date: true, studio: true, rating: true }
          },
          tags: {
            include: {
              tag: true
            }
          }
        },
        orderBy: {
          scene: {
            date: 'desc'
          }
        }
        // No take limit - get ALL scenes to collect all scene-specific tags
      }
    }
  });

  if (!performer) {
    return sendNotFound(res, 'Performer not found');
  }

  const data = {
    id: performer.id,
    name: performer.name,
    disambiguation: performer.disambiguation,
    alias: performer.alias,
    favorite: performer.favorite,
    ignore_auto_tag: performer.ignore_auto_tag,
    birthdate: performer.birthdate,
    death_date: performer.death_date,
    gender: performer.gender,
    details: performer.details,
    rating: performer.rating,
    ethnicity: performer.ethnicity,
    ethnicityTag: performer.ethnicityTag ? { id: performer.ethnicityTag.id, name: performer.ethnicityTag.name } : null,
    country: performer.country,
    eye_color: performer.eye_color,
    hair_color: performer.hair_color,
    height: performer.height,
    weight: performer.weight,
    measurements: performer.measurements,
    fake_tits: performer.fake_tits,
    penis_length: performer.penis_length,
    circumcised: performer.circumcised,
    career_length: performer.career_length,
    tattoos: performer.tattoos,
    piercings: performer.piercings,
    image: performer.image 
      ? `/api/stash/image-proxy${performer.image.replace(/^https?:\/\/[^\/]+/, '')}` 
      : null,
    instagram: performer.instagram,
    twitter: performer.twitter,
    url: performer.url,
    urls: performer.urls ? JSON.parse(performer.urls) : [],
    tags: performer.tags.map(pt => ({ id: pt.tag.id, name: pt.tag.name })),
    // Return only recent scenes for display (limit 20)
    scenes: performer.scenes.slice(0, 20).map(ps => ({
      ...ps.scene,
      performerTags: ps.tags.map(t => ({ id: t.tag.id, name: t.tag.name }))
    })),
    // Include ALL scene-performer tags for comprehensive tag merging
    allScenePerformerTags: performer.scenes.flatMap(ps => 
      ps.tags.map(t => ({ 
        tagId: t.tag.id, 
        tagName: t.tag.name,
        sceneId: ps.sceneId,
        sceneTitle: ps.scene.title
      }))
    )
  };

  return sendSuccess(res, data);
}));

// Collects the performer's URLs from both the scalar and JSON columns
const collectPerformerUrls = (performer) => {
  const urls = [];
  if (performer?.url) urls.push(performer.url);
  if (performer?.urls) {
    try {
      const parsed = typeof performer.urls === 'string' ? JSON.parse(performer.urls) : performer.urls;
      (Array.isArray(parsed) ? parsed : []).forEach((entry) => {
        const value = typeof entry === 'string' ? entry : entry?.url;
        if (value && !urls.includes(value)) urls.push(value);
      });
    } catch (e) {
      console.warn('   - Failed to parse performer URLs:', e.message);
    }
  }
  return urls;
};

// Finds YAML scrapers relevant to a performer: either one of the performer's URLs
// matches the scraper, or the scraper is linked to a studio of one of their scenes.
const findPerformerYamlScrapers = async (performerId, performerUrls) => {
  const registry = await getScraperRegistry();
  const matches = new Map();

  registry.scrapers.forEach((scraper) => {
    if (!scraper.performerUrlPatterns?.length) return;
    const matchedUrl = performerUrls.find((url) =>
      typeof scraper.canHandlePerformer === 'function' ? scraper.canHandlePerformer(url) : scraper.canHandle(url)
    );
    if (matchedUrl) {
      matches.set(scraper.siteName, { scraper, matchedUrl });
    }
  });

  const linkedStudios = await prisma.stashStudio.findMany({
    where: {
      scraperName: { not: null },
      scenes: { some: { performers: { some: { performerId } } } }
    },
    select: { id: true, name: true, scraperName: true, url: true }
  });

  linkedStudios.forEach((studio) => {
    if (matches.has(studio.scraperName)) return;
    const scraper = registry.scrapers.find((s) => s.siteName === studio.scraperName);
    if (!scraper) {
      console.warn(`   - Studio scraper "${studio.scraperName}" not found in registry`);
      return;
    }
    matches.set(scraper.siteName, { scraper, studio });
  });

  return [...matches.values()];
};

// GET /api/stash/performers/:id/images - All images tagged with this performer, including gallery images.
router.get('/performers/:id/images', asyncHandler(async (req, res) => {
  const page = Number(req.query.page || 1);
  const perPage = Number(req.query.perPage || 40);
  if (!Number.isInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 100) {
    return sendBadRequest(res, 'Invalid image gallery pagination');
  }
  const graphql = await getStashGraphqlOrNull();
  if (!graphql) return res.status(503).json({ success: false, error: 'Stash is not configured or reachable' });
  const performer = await prisma.stashPerformer.findUnique({
    where: { id: req.params.id }, select: { id: true, name: true }
  });
  if (!performer) return sendNotFound(res, 'Performer not found');
  const result = await getPerformerImages({ graphql, performerId: performer.id, page, perPage });
  sendSuccess(res, { performer, images: result.images, total: result.count, page, perPage });
}));

// GET /api/stash/performers/:id/available-scrapers - Get available stash-box and native scrapers for a performer
router.get('/performers/:id/available-scrapers', asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  console.log(`🔍 [Available Scrapers] Checking available scrapers for performer: ${id}`);
  
  // Ensure sync service is initialized
  await initializeStashSyncService();
  
  // Fetch performer with URLs
  const performer = await prisma.stashPerformer.findUnique({
    where: { id }
  });
  
  if (!performer) {
    return sendNotFound(res, 'Performer not found');
  }
  
  const performerUrls = collectPerformerUrls(performer);
  
  console.log(`   - Found ${performerUrls.length} URL(s) to check:`, performerUrls);
  
  const availableScrapers = [];

  // Add custom YAML scrapers, matched either by one of the performer's URLs or
  // by a scraper linked to a studio that produced one of the performer's scenes.
  try {
    const yamlMatches = await findPerformerYamlScrapers(id, performerUrls);

    yamlMatches.forEach(({ scraper, matchedUrl, studio }) => {
      console.log(`   - Adding YAML scraper: ${scraper.siteName}${matchedUrl ? ` (${matchedUrl})` : ` (via studio ${studio.name})`}`);
      availableScrapers.push({
        name: scraper.name,
        siteName: scraper.siteName,
        type: 'yaml',
        isStashBox: false,
        isStashNative: false,
        configured: true,
        supportsPerformerScrape: Boolean(scraper.config?.performerByURL || (
          scraper.performerUrlPatterns?.length && typeof scraper.scrapePerformer === 'function'
        )),
        supportsSceneSearch: Boolean(scraper.config?.sceneByFragment?.length),
        matchedUrl,
        studioId: studio?.id,
        studioName: studio?.name,
        studioUrl: studio?.url
      });
    });
  } catch (error) {
    console.warn('   - Failed to check custom YAML scrapers:', error.message);
  }
  
  // Add stash-box endpoints as fragment scrapers - ALWAYS show them
  try {
    const stashBoxConfig = await stashSyncService.getConfiguration();
    const stashBoxes = stashBoxConfig?.stashBoxes || [];
    
    console.log(`   - Found ${stashBoxes.length} configured stash-box endpoint(s)`);
    
    if (stashBoxes.length > 0) {
      stashBoxes.forEach((box, index) => {
        const displayName = box.name || `Stash-Box #${index + 1}`;
        console.log(`   - Adding stash-box: ${displayName} (${box.endpoint})`);
        
        availableScrapers.push({
          name: displayName,
          type: 'stash-box',
          endpoint: box.endpoint,
          supportedScrapes: ['fragment', 'query'],
          configured: true,
          isStashBox: true
        });
      });
    } else {
      // No stash-box endpoints configured - add a placeholder to make feature discoverable
      console.log(`   - No stash-box endpoints configured, adding unconfigured placeholder`);
      availableScrapers.push({
        name: 'Stash-Box (Not Configured)',
        type: 'stash-box',
        endpoint: null,
        supportedScrapes: ['fragment', 'query'],
        configured: false,
        isStashBox: true
      });
    }
  } catch (error) {
    console.warn('   - Failed to fetch stash-box configuration:', error.message);
    // Still add unconfigured placeholder on error
    availableScrapers.push({
      name: 'Stash-Box (Not Configured)',
      type: 'stash-box',
      endpoint: null,
      supportedScrapes: ['fragment', 'query'],
      configured: false,
      isStashBox: true
    });
  }
  
  // Add native scrapers that support performers
  try {
    const scrapers = await stashSyncService.listScrapers();
    
    if (scrapers && Array.isArray(scrapers)) {
      const performerScrapers = scrapers.filter(s => 
        s.performer && (s.performer.supported_scrapes || s.performer.urls)
      );
      
      console.log(`   - Found ${performerScrapers.length} native scraper(s) with performer support`);
      
      // Always add IAFD scraper if available
      const iafdScraper = performerScrapers.find(s => {
        const name = s.name.toLowerCase();
        // Match scrapers with "iafd" in the name but NOT "adultfilmindex"
        // Common IAFD scraper names: "IAFD", "IAFD.com", "iafd", etc.
        return name.includes('iafd') && !name.includes('adultfilmindex');
      });
      
      if (iafdScraper) {
        console.log(`   - Adding IAFD scraper (always): ${iafdScraper.name} (ID: ${iafdScraper.id})`);
        availableScrapers.push({
          id: iafdScraper.id,
          name: iafdScraper.name,
          type: 'native',
          isStashBox: false,
          isStashNative: true,
          performer: {
            supported: true,
            urls: iafdScraper.performer.urls || [],
            supported_scrapes: iafdScraper.performer.supported_scrapes || []
          }
        });
      }
      
      // Check each performer URL against each scraper's URL patterns
      if (performerUrls.length > 0) {
        console.log(`   - Checking performer URLs against scraper patterns...`);
        
        performerScrapers.forEach(scraper => {
          // Skip IAFD since we already added it above
          const scraperName = scraper.name.toLowerCase();
          if (scraperName.includes('iafd') && !scraperName.includes('adultfilmindex')) {
            return;
          }
          
          const urlPatterns = scraper.performer?.urls || [];
          
          // Check if any performer URL matches any of this scraper's patterns
          const matchingUrl = performerUrls.find(performerUrl => {
            return urlPatterns.some(pattern => {
              try {
                // Normalize both URLs by stripping protocol and www
                const normalizeUrl = (url) => {
                  return url.replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();
                };
                
                const normalizedPerformerUrl = normalizeUrl(performerUrl);
                const normalizedPattern = normalizeUrl(pattern);
                
                // Extract domain from pattern (before first slash)
                const patternDomain = normalizedPattern.split('/')[0];
                const performerDomain = normalizedPerformerUrl.split('/')[0];
                
                // Check if domains match
                const matches = performerDomain.includes(patternDomain) || patternDomain.includes(performerDomain);
                
                if (matches) {
                  console.log(`     - ${scraper.name}: ✅ MATCH (${performerUrl} matches pattern ${pattern})`);
                }
                
                return matches;
              } catch (e) {
                console.warn(`     - Error matching pattern ${pattern}:`, e.message);
              }
              return false;
            });
          });
          
          if (matchingUrl) {
            console.log(`   - Adding URL-matched scraper: ${scraper.name} (ID: ${scraper.id})`);
            availableScrapers.push({
              id: scraper.id,
              name: scraper.name,
              type: 'native',
              isStashBox: false,
              isStashNative: true,
              matchedUrl: matchingUrl,
              performer: {
                supported: true,
                urls: scraper.performer.urls || [],
                supported_scrapes: scraper.performer.supported_scrapes || []
              }
            });
          } else {
            console.log(`     - ${scraper.name}: ❌ no matching URL`);
          }
        });
      }
    }
  } catch (error) {
    console.warn('   - Failed to fetch native scrapers:', error.message);
  }
  
  console.log(`   - Found ${availableScrapers.length} available scraper(s):`, 
    availableScrapers.map(s => s.name).join(', '));
  
  sendSuccess(res, {
    performerId: id,
    performerUrls,
    scrapers: availableScrapers.map(s => ({
      id: s.id,
      name: s.name,
      siteName: s.siteName || s.name,
      endpoint: s.endpoint,
      type: s.type || 'stash-box',
      isStashBox: s.isStashBox !== false,
      isStashNative: s.isStashNative || false,
      configured: s.configured !== false, // Default to true for backwards compatibility
      supportedScrapes: s.supportedScrapes,
      supportsPerformerScrape: s.supportsPerformerScrape,
      supportsSceneSearch: s.supportsSceneSearch,
      matchedUrl: s.matchedUrl,
      studioId: s.studioId,
      studioName: s.studioName,
      studioUrl: s.studioUrl,
      performer: s.performer
    }))
  });
}));

// POST /api/stash/performers/:id/scrape-yaml - Scrape a performer using a custom YAML scraper
router.post('/performers/:id/scrape-yaml', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraperName, url } = req.body;

  if (!scraperName) {
    return sendBadRequest(res, 'Scraper name is required');
  }

  const performer = await prisma.stashPerformer.findUnique({ where: { id } });
  if (!performer) {
    return sendBadRequest(res, 'Performer not found');
  }

  const registry = await getScraperRegistry();
  const scraper = registry.scrapers.find(s => s.siteName === scraperName);

  if (!scraper) {
    return sendBadRequest(res, `Unknown scraper: ${scraperName}`);
  }

  // Fall back to whichever of the performer's URLs this scraper recognises,
  // then to searching the site by performer name (studio-linked scrapers).
  let targetUrl = url;
  if (!targetUrl) {
    targetUrl = collectPerformerUrls(performer).find(candidate =>
      typeof scraper.canHandlePerformer === 'function' ? scraper.canHandlePerformer(candidate) : scraper.canHandle(candidate)
    );
  }

  if (!targetUrl && typeof scraper.searchPerformerUrl === 'function') {
    const aliases = performer.alias ? performer.alias.split(',').map(a => a.trim()).filter(Boolean) : [];
    console.log(`🔎 [YAML Performer Scrape] No ${scraperName} URL, searching by name "${performer.name}"`);
    targetUrl = await scraper.searchPerformerUrl(performer.name, aliases);
  }

  if (!targetUrl) {
    return sendBadRequest(res, `Could not find ${scraperName} page for "${performer.name}"`);
  }

  console.log(`👤 [YAML Performer Scrape] ${scraperName} -> ${targetUrl}`);

  const result = await scraper.scrapePerformer(targetUrl);
  const scraped = result?.scraped || null;

  const { matched: matchedTags, unmatched: unmatchedTags } = await matchScrapedTagNames(scraped?.tags);
  console.log(`   - Matched ${matchedTags.length} tag(s), ${unmatchedTags.length} unmatched`);

  sendSuccess(res, {
    performerId: id,
    source: scraper.siteName,
    sourceUrl: targetUrl,
    scraped,
    matched: { tags: matchedTags },
    unmatched: { tags: unmatchedTags }
  });
}));

// Upper bound on GEVI performer pages scraped per Scrape All run
const GEVI_MAX_PERFORMER_CANDIDATES = 10;
const CUSTOM_MAX_PERFORMER_CANDIDATES = 10;

// POST /api/stash/performers/:id/scrape-all - Multi-source stash-box scrape for a performer
router.post('/performers/:id/scrape-all', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const performer = await prisma.stashPerformer.findUnique({ where: { id } });
  if (!performer) return sendBadRequest(res, 'Performer not found');

  await initializeStashSyncService();
  if (!stashSyncService) return sendServerError(res, 'Stash sync service not available');

  let stashBoxes = [];
  try {
    const cfg = await stashSyncService.getConfiguration();
    stashBoxes = cfg?.stashBoxes || [];
  } catch (err) {
    console.warn('⚠️ [Performer Scrape All] Failed to load stash-box config:', err.message);
  }

  if (!stashBoxes.length) {
    console.log('ℹ️ [Performer Scrape All] No stash-box sources configured; continuing with scraper and GEVI sources.');
  }

  const sources = [];

  // Custom scrapers matched by URL or linked studio, plus those supporting name search.
  try {
    const performerAliases = performer.alias
      ? performer.alias.split(',').map((a) => a.trim()).filter(Boolean)
      : [];
    const yamlMatches = await findPerformerYamlScrapers(id, collectPerformerUrls(performer));
    const registry = await getScraperRegistry();
    for (const scraper of registry.scrapers) {
      if (typeof scraper.searchPerformers === 'function' && !yamlMatches.some(match => match.scraper === scraper)) {
        yamlMatches.push({ scraper });
      }
    }

    for (const { scraper, matchedUrl, studio } of yamlMatches) {
      if (!scraper.config?.performerByURL && !(
        scraper.performerUrlPatterns?.length && typeof scraper.scrapePerformer === 'function'
      )) continue;

      try {
        const candidateUrls = [];
        const seenUrls = new Set();
        const addCandidate = url => {
          if (typeof url !== 'string' || !url) return;
          const key = url.split(/[?#]/)[0].toLowerCase();
          if (!seenUrls.has(key)) {
            seenUrls.add(key);
            candidateUrls.push(url);
          }
        };
        addCandidate(matchedUrl);
        if (typeof scraper.searchPerformers === 'function') {
          for (const name of [performer.name, ...performerAliases]) {
            if (!name) continue;
            try {
              const matches = await scraper.searchPerformers(name);
              matches.forEach(match => addCandidate(match.url));
            } catch (err) {
              console.warn(`⚠️ [Performer Scrape All] ${scraper.siteName} search failed for "${name}":`, err.message);
            }
          }
        } else if (!matchedUrl && typeof scraper.searchPerformerUrl === 'function') {
          console.log(`🔎 [Performer Scrape All] ${scraper.siteName} linked via studio "${studio?.name}", searching by name`);
          addCandidate(await scraper.searchPerformerUrl(performer.name, performerAliases));
        }

        const results = [];
        for (const targetUrl of candidateUrls.slice(0, CUSTOM_MAX_PERFORMER_CANDIDATES)) {
          try {
            console.log(`👤 [Performer Scrape All] ${scraper.siteName} -> ${targetUrl}`);
            const result = await scraper.scrapePerformer(targetUrl);
            const scraped = result?.scraped;
            if (!scraped?.name) continue;
            const tagMatch = await matchScrapedTagNames(scraped.tags);
            results.push({
              ...scraped,
              images: scraped.image ? [scraped.image] : [],
              _matchedTags: tagMatch.matched,
              _unmatchedTags: tagMatch.unmatched,
              _sourceUrl: targetUrl
            });
          } catch (err) {
            console.warn(`⚠️ [Performer Scrape All] ${scraper.siteName} failed for ${targetUrl}:`, err.message);
          }
        }
        if (results.length) {
          sources.push({
            id: `custom-${scraper.siteName.toLowerCase().replace(/\s+/g, '-')}`,
            name: scraper.siteName,
            endpoint: scraper.siteName,
            configured: true,
            resultCount: results.length,
            hasResults: true,
            usedFallback: !matchedUrl,
            results
          });
        }
      } catch (err) {
        console.warn(`⚠️ [Performer Scrape All] ${scraper.siteName} failed:`, err.message);
      }
    }
  } catch (err) {
    console.warn('⚠️ [Performer Scrape All] Custom scraper pass failed:', err.message);
  }

  for (const box of stashBoxes) {
    const { endpoint, name: boxName } = box;
    if (!endpoint) continue;

    const source = { stash_box_endpoint: endpoint };
    let results = [];
    let usedFallback = false;

    const is404 = (err) => /404/.test(err.message);

    try {
      // Try fragment scrape by performer ID first
      const fragment = await stashSyncService.scrapeSinglePerformer(source, { performer_id: id }, true);
      results = Array.isArray(fragment) ? fragment : (fragment ? [fragment] : []);
    } catch (err) {
      if (is404(err)) {
        console.debug(`📭 [Performer Scrape All] Performer not found on ${boxName || endpoint} (404), skipping`);
      } else {
        console.warn(`⚠️ [Performer Scrape All] Fragment scrape failed for ${boxName || endpoint}:`, err.message);
      }
    }

    // Fall back to name + alias search
    if (!results.length) {
      usedFallback = true;
      const namesToTry = [performer.name, ...(performer.alias ? performer.alias.split(',').map((a) => a.trim()).filter(Boolean) : [])];
      for (const name of namesToTry) {
        try {
          const aliasTerms = collectStashBoxAliasTerms(name);
          const searchQuery = buildStashBoxSearchQuery([name], aliasTerms);
          const found = await stashSyncService.scrapeSinglePerformer(source, { query: searchQuery }, false);
          if (Array.isArray(found) && found.length) { results = found; break; }
        } catch (err) {
          if (is404(err)) {
            console.debug(`📭 [Performer Scrape All] Name search 404 on ${boxName || endpoint} for "${name}", skipping`);
          } else {
            console.warn(`⚠️ [Performer Scrape All] Name search failed for "${name}":`, err.message);
          }
        }
      }
    }

    sources.push({
      id: endpoint,
      name: boxName || endpoint,
      endpoint,
      configured: true,
      resultCount: results.length,
      hasResults: results.length > 0,
      usedFallback,
      results
    });
  }

  // GEVI: offer every candidate from the saved URL plus the name/alias searches
  try {
    let existingGeviUrl = null;
    if (performer.urls) {
      try {
        const parsed = JSON.parse(performer.urls);
        existingGeviUrl = (Array.isArray(parsed) ? parsed : [])
          .find((u) => typeof u === 'string' && u.includes('gayeroticvideoindex.com/performer/')) || null;
      } catch (_) { /* ignore */ }
    }

    const candidateUrls = [];
    const seenGeviUrls = new Set();
    const addGeviCandidate = (url) => {
      if (!url || typeof url !== 'string') return;
      const normalized = url.split('?')[0].replace(/\/+$/, '').toLowerCase();
      if (seenGeviUrls.has(normalized)) return;
      seenGeviUrls.add(normalized);
      candidateUrls.push(url);
    };

    // Saved URL first so it stays the default selection in the review modal
    addGeviCandidate(existingGeviUrl);

    const geviNamesToTry = [performer.name, ...(performer.alias ? performer.alias.split(',').map((a) => a.trim()).filter(Boolean) : [])];
    for (const name of geviNamesToTry) {
      if (!name || candidateUrls.length >= GEVI_MAX_PERFORMER_CANDIDATES) break;
      try {
        const hits = await geviScraper.searchPerformer(name);
        (hits || []).forEach((hit) => addGeviCandidate(hit.url));
      } catch (err) {
        console.warn(`⚠️ [Performer Scrape All] GEVI search failed for "${name}":`, err.message);
      }
    }

    const geviResults = [];
    for (const geviUrl of candidateUrls.slice(0, GEVI_MAX_PERFORMER_CANDIDATES)) {
      try {
        console.log(`🔎 [Performer Scrape All] Scraping GEVI: ${geviUrl}`);
        const scrapedRaw = await geviScraper.scrapePerformer(geviUrl);
        const performerData = scrapedRaw?.metadata || scrapedRaw;
        if (!performerData || !performerData.name) continue;

        if (performerData.image) {
          performerData.displayImage = `${performerData.image}`;
        }

        let matchedTags = [];
        let unmatchedTags = [];
        if (performerData.tags && Array.isArray(performerData.tags) && performerData.tags.length > 0) {
          const tagMatchResult = await geviScraper.matchTags(performerData.tags, prisma);
          matchedTags = tagMatchResult.matched || [];
          unmatchedTags = tagMatchResult.unmatched || [];
        }

        geviResults.push({ ...performerData, _geviUrl: geviUrl, _matchedTags: matchedTags, _unmatchedTags: unmatchedTags });
      } catch (err) {
        console.warn(`⚠️ [Performer Scrape All] GEVI scrape failed for ${geviUrl}:`, err.message);
      }
    }

    if (geviResults.length) {
      sources.push({
        id: 'gevi',
        name: 'GEVI',
        endpoint: 'gevi',
        configured: true,
        resultCount: geviResults.length,
        hasResults: true,
        usedFallback: !existingGeviUrl,
        results: geviResults
      });
    }
  } catch (err) {
    console.warn('⚠️ [Performer Scrape All] GEVI failed:', err.message);
  }

  sendSuccess(res, {
    message: `Compared ${sources.length} source(s).`,
    performerId: id,
    sources,
    totalResults: sources.reduce((t, s) => t + s.resultCount, 0)
  });
}));

// POST /api/stash/performers/:id/scrape-stashbox - Scrape performer using stash-box
router.post('/performers/:id/scrape-stashbox', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { endpoint, searchType, query } = req.body;
  
  if (!endpoint) {
    return sendBadRequest(res, 'Stash-box endpoint is required');
  }
  
  console.log(`🔍 [Stash-Box Scrape] Scraping performer ${id} from ${endpoint}`);
  console.log(`   - Search type: ${searchType || 'performer_id'}`);
  if (query) console.log(`   - Search query: ${query}`);
  
  // Fetch the performer
  const performer = await prisma.stashPerformer.findUnique({
    where: { id }
  });
  
  if (!performer) {
    return sendNotFound(res, 'Performer not found');
  }
  
  // Ensure sync service is initialized
  await initializeStashSyncService();
  
  try {
    if (!stashSyncService) {
      throw new Error('Stash sync service not initialized');
    }
    
    const source = {
      stash_box_endpoint: endpoint
    };
    
    let input;
    
    if (searchType === 'query') {
      // Search by query string (name plus any aliases)
      const performerAliases = collectStashBoxAliasTerms(performer.alias);
      const searchQuery = buildStashBoxSearchQuery([query || performer.name], performerAliases);
      input = { query: searchQuery };
      console.log(`   - Using query search: "${input.query}"`);
    } else {
      // Default: fragment scrape using performer ID
      input = { performer_id: id };
      console.log(`   - Using performer_id: ${id}`);
    }
    
    console.log(`   - Calling scrapeSinglePerformer with source:`, source);
    console.log(`   - Input:`, input);
    
    // Call Stash's scrapeSinglePerformer mutation with male-only filter for stash-box
    const scrapedPerformers = await stashSyncService.scrapeSinglePerformer(source, input, true);
    
    console.log(`   - Received ${scrapedPerformers?.length || 0} result(s) from stash-box`);
    
    if (!scrapedPerformers || scrapedPerformers.length === 0) {
      console.log(`   - No results found`);
      return sendSuccess(res, {
        results: [],
        searchType,
        source: 'stash-box'
      });
    }
    
    // Log each result
    scrapedPerformers.forEach((scraped, idx) => {
      console.log(`   - Result ${idx + 1}: ${scraped.name || 'Unknown'} (${scraped.remote_site_id || 'no ID'})`);
    });
    
    // Return all results for user selection
    sendSuccess(res, {
      results: scrapedPerformers,
      searchType,
      source: 'stash-box'
    });
    
  } catch (error) {
    console.error(`   - ❌ Stash-box scraping failed:`, error);
    return sendServerError(res, `Stash-box scraping failed: ${error.message}`);
  }
}));

// POST /api/stash/performers/:id/scrape-stashbox-result - Process selected stash-box performer result
router.post('/performers/:id/scrape-stashbox-result', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraped } = req.body;
  
  if (!scraped) {
    return sendBadRequest(res, 'Scraped performer data is required');
  }
  
  console.log(`🔍 [Process Stash-Box Result] Processing performer ${id}`);
  console.log(`   - Scraped name: ${scraped.name || 'Unknown'}`);
  
  try {
    // Match tags against local database
    const { matched: matchedTags, unmatched: unmatchedTags } = await matchScrapedTagNames(scraped.tags);
    
    console.log(`   - Matched ${matchedTags.length} tag(s), ${unmatchedTags.length} unmatched`);
    
    // Return processed data for review
    sendSuccess(res, {
      scraped: {
        name: scraped.name,
        disambiguation: scraped.disambiguation,
        aliases: scraped.aliases,
        gender: scraped.gender,
        birthdate: scraped.birthdate,
        death_date: scraped.death_date,
        ethnicity: scraped.ethnicity,
        country: scraped.country,
        eye_color: scraped.eye_color,
        hair_color: scraped.hair_color,
        height: scraped.height,
        weight: scraped.weight,
        measurements: scraped.measurements,
        fake_tits: scraped.fake_tits,
        penis_length: scraped.penis_length,
        circumcised: normalizeCircumcised(scraped.circumcised),
        career_length: scraped.career_length,
        tattoos: scraped.tattoos,
        piercings: scraped.piercings,
        details: scraped.details,
        url: scraped.url,
        twitter: scraped.twitter,
        instagram: scraped.instagram,
        images: scraped.images,
        remote_site_id: scraped.remote_site_id
      },
      matched: {
        tags: matchedTags
      },
      unmatched: {
        tags: unmatchedTags
      },
      sourceUrl: scraped.url,
      source: 'stash-box'
    });
    
  } catch (error) {
    console.error(`   - ❌ Failed to process stash-box result:`, error);
    return sendServerError(res, `Failed to process result: ${error.message}`);
  }
}));

// POST /api/stash/performers/:id/scrape-native - Scrape performer using native scraper
router.post('/performers/:id/scrape-native', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraperId, query } = req.body;
  
  console.log(`🔍 [Native Scraper] Scraping performer ${id} with scraper ${scraperId}`);
  
  if (!scraperId) {
    return sendBadRequest(res, 'Scraper ID is required');
  }
  
  // Ensure sync service is initialized
  await initializeStashSyncService();
  
  try {
    if (!stashSyncService) {
      throw new Error('Stash sync service not initialized');
    }
    
    // Get the performer
    const performer = await prisma.stashPerformer.findUnique({
      where: { id }
    });
    
    if (!performer) {
      return sendBadRequest(res, 'Performer not found');
    }
    
    // Check if performer has a URL that matches this scraper
    let urls = [];
    if (performer.urls) {
      try {
        urls = JSON.parse(performer.urls);
      } catch (e) {
        console.warn('   - Failed to parse performer URLs:', e.message);
      }
    }
    
    // Get the scraper configuration to check supported domains
    const scraperRegistry = await getScraperRegistry();
    const scraperConfig = scraperRegistry?.scrapers?.find(s => s.id === scraperId);
    
    // Try to find a matching URL for this scraper
    let matchingUrl = null;
    if (scraperConfig && urls.length > 0) {
      // Extract domains from scraper's performer_by_url patterns
      const supportedDomains = [];
      if (scraperConfig.performer?.PerformerByURL) {
        scraperConfig.performer.PerformerByURL.forEach(pattern => {
          // Extract domain from URL pattern (e.g., "https://www.iafd.com/person.rme/" -> "iafd.com")
          try {
            const urlObj = new URL(pattern.url || pattern);
            supportedDomains.push(urlObj.hostname.replace('www.', ''));
          } catch (e) {
            // Ignore invalid URLs
          }
        });
      }
      
      console.log(`   - Scraper ${scraperId} supports domains:`, supportedDomains);
      
      // Find a URL that matches one of the scraper's supported domains
      matchingUrl = urls.find(url => {
        try {
          const urlObj = new URL(url);
          const urlDomain = urlObj.hostname.replace('www.', '');
          return supportedDomains.some(domain => urlDomain.includes(domain) || domain.includes(urlDomain));
        } catch (e) {
          return false;
        }
      });
      
      if (matchingUrl) {
        console.log(`   - Found matching URL for scraper: ${matchingUrl}`);
        console.log(`   - Auto-scraping from existing URL...`);
        
        try {
          const scrapedData = await stashSyncService.scrapeURL(matchingUrl, 'PERFORMER');
          
          if (scrapedData) {
            console.log(`   - Successfully auto-scraped from URL`);
            
            return sendSuccess(res, {
              results: [scrapedData],
              source: 'native-scraper',
              scraperId,
              autoScraped: true,
              sourceUrl: matchingUrl
            });
          }
        } catch (scrapeError) {
          console.error(`   - Auto-scrape failed:`, scrapeError.message);
          // Fall through to manual search
        }
      }
    }
    
    // No matching URL or auto-scrape failed, do manual search
    console.log(`   - No matching URL found, performing manual search...`);
    
    // Step 1: Search for performers by name (returns name + URL)
    const source = {
      scraper_id: scraperId
    };
    
    const input = {
      query: query || performer.name || ''
    };
    
    console.log(`   - Step 1: Searching for performer by name...`);
    const searchResults = await stashSyncService.scrapeSinglePerformer(source, input, false);
    
    console.log(`   - Found ${searchResults?.length || 0} search result(s)`);
    
    if (!searchResults || searchResults.length === 0) {
      return sendSuccess(res, {
        results: [],
        source: 'native-scraper',
        scraperId
      });
    }
    
    // Step 2: For each result with a URL, scrape full details
    console.log(`   - Step 2: Scraping full details for each result...`);
    const detailedResults = [];
    
    for (const result of searchResults) {
      if (result.url) {
        try {
          console.log(`      - Scraping details from: ${result.url}`);
          const details = await stashSyncService.scrapeURL(result.url, 'PERFORMER');
          
          console.log(`      - Details result type:`, typeof details);
          console.log(`      - Details is array:`, Array.isArray(details));
          
          if (details) {
            // scrapeURL returns the object directly, not an array
            detailedResults.push(details);
          } else {
            // If no details returned, use the search result
            detailedResults.push(result);
          }
        } catch (error) {
          console.error(`      - Failed to scrape details:`, error.message);
          // Fall back to search result if detail scraping fails
          detailedResults.push(result);
        }
      } else {
        // No URL, just use the search result
        detailedResults.push(result);
      }
    }
    
    console.log(`   - Received ${detailedResults.length} detailed result(s) from native scraper`);
    if (detailedResults.length > 0) {
      console.log(`   - First result sample:`, JSON.stringify(detailedResults[0], null, 2));
    }
    
    sendSuccess(res, {
      results: detailedResults,
      source: 'native-scraper',
      scraperId
    });
    
  } catch (error) {
    console.error(`   - ❌ Native scraper failed:`, error);
    return sendServerError(res, `Native scraper failed: ${error.message}`);
  }
}));

// POST /api/stash/performers/:id/search-gevi - Search GEVI for performer
router.post('/performers/:id/search-gevi', asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  console.log('🔍 [GEVI Performer Search] Starting search for performer:', id);
  
  // Get the performer
  const performer = await prisma.stashPerformer.findUnique({
    where: { id }
  });
  
  if (!performer) {
    return sendBadRequest(res, 'Performer not found');
  }
  
  console.log(`   - Searching GEVI for: ${performer.name}`);
  
  try {
    // Check if performer has a GEVI URL already
    let urls = [];
    if (performer.urls) {
      try {
        urls = JSON.parse(performer.urls);
      } catch (e) {
        console.warn('   - Failed to parse performer URLs:', e.message);
      }
    }
    
    const geviUrl = urls.find(u => u.includes('gayeroticvideoindex.com/performer/'));
    
    if (geviUrl) {
      console.log(`   - Found existing GEVI URL: ${geviUrl}`);
      console.log(`   - Auto-scraping from existing URL...`);
      
      // Automatically scrape from the existing URL
      const scrapedData = await geviScraper.scrapePerformer(geviUrl);
      
      console.log(`   - Successfully scraped: ${scrapedData.name}`);
      
      // Check if data is nested under metadata
      const performerData = scrapedData.metadata || scrapedData;
      
      // Proxy image URL to avoid CORS issues
      if (performerData.image) {
        performerData.displayImage = `${req.protocol}://${req.get('host')}/api/stash/gevi-image-proxy?url=${encodeURIComponent(performerData.image)}`;
      }
      
      // Match tags against local database using flexible matching with aliases
      let matchedTags = [];
      let unmatchedTags = [];
      
      if (performerData.tags && Array.isArray(performerData.tags)) {
        const tagMatchResult = await geviScraper.matchTags(performerData.tags, prisma);
        matchedTags = tagMatchResult.matched;
        unmatchedTags = tagMatchResult.unmatched;
        
        console.log(`   - Matched ${matchedTags.length} tags (${matchedTags.map(t => `${t.name}${t.matchedVia === 'alias' ? ` via alias "${t.matchedAlias}"` : ''}`).join(', ')})`);
        console.log(`   - Unmatched ${unmatchedTags.length} tags (${unmatchedTags.join(', ')})`);
      }
      
      // Return scraped data directly (skip search results)
      return sendSuccess(res, {
        scraped: performerData,
        source: 'GEVI',
        sourceUrl: geviUrl,
        autoScraped: true,
        matched: {
          tags: matchedTags
        },
        unmatched: {
          tags: unmatchedTags
        }
      });
    }
    
    // No URL found, do manual search
    const results = await geviScraper.searchPerformer(performer.name);
    
    console.log(`   - Found ${results.length} matches on GEVI`);
    
    sendSuccess(res, {
      performerName: performer.name,
      results: results
    });
    
  } catch (error) {
    console.error('   - ❌ GEVI search failed:', error);
    return sendServerError(res, `GEVI search failed: ${error.message}`);
  }
}));

// POST /api/stash/performers/:id/scrape-gevi - Scrape performer from GEVI URL
router.post('/performers/:id/scrape-gevi', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { url } = req.body;
  
  console.log('👤 [GEVI Performer Scrape] Starting scrape for performer:', id);
  console.log('   - GEVI URL:', url);
  
  if (!url) {
    return sendBadRequest(res, 'GEVI URL is required');
  }
  
  // Validate URL format
  if (!url.includes('gayeroticvideoindex.com/performer/')) {
    return sendBadRequest(res, 'Invalid GEVI performer URL');
  }
  
  // Get the performer
  const performer = await prisma.stashPerformer.findUnique({
    where: { id }
  });
  
  if (!performer) {
    return sendBadRequest(res, 'Performer not found');
  }
  
  try {
    // Scrape the GEVI performer
    const scrapedData = await geviScraper.scrapePerformer(url);
    
    console.log(`   - Successfully scraped: ${scrapedData.name}`);
    console.log(`   - Raw scraped data:`, JSON.stringify(scrapedData, null, 2));
    
    // Check if data is nested under metadata (fix structure if needed)
    const performerData = scrapedData.metadata || scrapedData;
    
    // Proxy image URL to avoid CORS issues
    if (performerData.image) {
      performerData.displayImage = `${req.protocol}://${req.get('host')}/api/stash/gevi-image-proxy?url=${encodeURIComponent(performerData.image)}`;
    }
    
    // Match tags against local database using flexible matching with aliases
    let matchedTags = [];
    let unmatchedTags = [];
    
    if (performerData.tags && Array.isArray(performerData.tags)) {
      const tagMatchResult = await geviScraper.matchTags(performerData.tags, prisma);
      matchedTags = tagMatchResult.matched;
      unmatchedTags = tagMatchResult.unmatched;
      
      console.log(`   - Matched ${matchedTags.length} tags (${matchedTags.map(t => `${t.name}${t.matchedVia === 'alias' ? ` via alias "${t.matchedAlias}"` : ''}`).join(', ')})`);
      console.log(`   - Unmatched ${unmatchedTags.length} tags (${unmatchedTags.join(', ')})`);
    }
    
    // Format response to match stash-box/native scraper structure
    sendSuccess(res, {
      scraped: performerData,
      source: 'GEVI',
      sourceUrl: url,
      matched: {
        tags: matchedTags
      },
      unmatched: {
        tags: unmatchedTags
      }
    });
    
  } catch (error) {
    console.error('   - ❌ GEVI scrape failed:', error);
    return sendServerError(res, `GEVI scrape failed: ${error.message}`);
  }
}));

// POST /api/stash/performers/:id/scrape-native-result - Process selected native scraper result
router.post('/performers/:id/scrape-native-result', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { scraped, scraperId } = req.body;
  
  if (!scraped) {
    return sendBadRequest(res, 'Scraped performer data is required');
  }
  
  console.log(`🔍 [Process Native Scraper Result] Processing performer ${id}`);
  console.log(`   - Scraped name: ${scraped.name || 'Unknown'}`);
  console.log(`   - Scraper ID: ${scraperId}`);
  
  try {
    // Match tags against local database using flexible matching with aliases
    let matchedTags = [];
    let unmatchedTags = [];
    
    if (scraped.tags && Array.isArray(scraped.tags)) {
      const tagMatchResult = await geviScraper.matchTags(scraped.tags, prisma);
      matchedTags = tagMatchResult.matched;
      unmatchedTags = tagMatchResult.unmatched;
      
      console.log(`   - Matched ${matchedTags.length} tags (${matchedTags.map(t => `${t.name}${t.matchedVia === 'alias' ? ` via alias "${t.matchedAlias}"` : ''}`).join(', ')})`);
      console.log(`   - Unmatched ${unmatchedTags.length} tags (${unmatchedTags.join(', ')})`);
    }
    
    // Return processed data for review
    sendSuccess(res, {
      scraped: {
        name: scraped.name,
        disambiguation: scraped.disambiguation,
        aliases: scraped.aliases,
        gender: scraped.gender,
        birthdate: scraped.birthdate,
        death_date: scraped.death_date,
        ethnicity: scraped.ethnicity,
        country: scraped.country,
        eye_color: scraped.eye_color,
        hair_color: scraped.hair_color,
        height: scraped.height,
        weight: scraped.weight,
        measurements: scraped.measurements,
        fake_tits: scraped.fake_tits,
        penis_length: scraped.penis_length,
        circumcised: normalizeCircumcised(scraped.circumcised),
        career_length: scraped.career_length,
        tattoos: scraped.tattoos,
        piercings: scraped.piercings,
        details: scraped.details,
        url: scraped.url,
        twitter: scraped.twitter,
        instagram: scraped.instagram,
        images: scraped.images
      },
      matched: {
        tags: matchedTags
      },
      unmatched: {
        tags: unmatchedTags
      },
      sourceUrl: scraped.url,
      source: 'native-scraper',
      scraperId
    });
    
  } catch (error) {
    console.error(`   - ❌ Failed to process native scraper result:`, error);
    return sendServerError(res, `Failed to process result: ${error.message}`);
  }
}));

// GET /studios - Stash studios endpoint
router.get('/studios', asyncHandler(async (req, res) => {
  const { page = 1, perPage = 20, filter = '' } = req.query;
  
  const requestedPerPage = parseInt(perPage);
  const skip = (parseInt(page) - 1) * requestedPerPage;
  const take = requestedPerPage;
  
  // If there's a filter, we need to do case-insensitive search in JavaScript
  // since mode: 'insensitive' is not supported on this table
  if (filter) {
    const lowerFilter = filter.toLowerCase();
    
    // Get all studios with their aliases
    const allStudios = await prisma.stashStudio.findMany({
      include: {
        scenes: {
          select: {
            id: true,
            title: true
          }
        },
        aliases: {
          select: {
            alias: true
          }
        }
      },
      orderBy: { name: 'asc' }
    });
    
    // Filter studios case-insensitively in JavaScript
    const filteredStudios = allStudios.filter(studio => {
      // Check if name matches
      if (studio.name.toLowerCase().includes(lowerFilter)) {
        return true;
      }
      // Check if any alias matches
      return studio.aliases.some(a => a.alias.toLowerCase().includes(lowerFilter));
    });
    
    const total = filteredStudios.length;
    
    // Apply pagination in JavaScript (unless requesting all with a very high perPage)
    const paginatedStudios = requestedPerPage >= 999999 
      ? filteredStudios 
      : filteredStudios.slice(skip, skip + take);
    
    // Transform data to match expected format
    const transformedStudios = paginatedStudios.map(studio => ({
      id: studio.id,
      name: studio.name,
      url: studio.url,
      image: studio.image,
      scene_count: studio.scenes.length,
      aliases: studio.aliases.map(a => a.alias)
    }));
    
    return res.json({
      success: true,
      data: transformedStudios,
      total: total,
      page: parseInt(page),
      perPage: requestedPerPage
    });
  }
  
  // No filter - use database queries for efficiency
  const total = await prisma.stashStudio.count();
  
  // Get studios with scene counts using the relationship
  // Skip pagination if requesting all studios (perPage >= 999999)
  const queryOptions = {
    include: {
      scenes: {
        select: {
          id: true,
          title: true
        }
      },
      aliases: {
        select: {
          alias: true
        }
      }
    },
    orderBy: { name: 'asc' }
  };
  
  // Only apply pagination if not requesting all studios
  if (requestedPerPage < 999999) {
    queryOptions.skip = skip;
    queryOptions.take = take;
  }
  
  const studios = await prisma.stashStudio.findMany(queryOptions);
  
  // Transform data to match expected format
  const transformedStudios = studios.map(studio => ({
    id: studio.id,
    name: studio.name,
    url: studio.url,
    image: studio.image,
    scene_count: studio.scenes.length,
    aliases: studio.aliases.map(a => a.alias)
  }));
  
  res.json({
    success: true,
    data: transformedStudios,
    pagination: {
      page: parseInt(page),
      perPage: requestedPerPage,
      total: total,
      totalPages: requestedPerPage >= 999999 ? 1 : Math.ceil(total / requestedPerPage)
    }
  });
}));

// GET /studios/:id - Single studio details
router.get('/studios/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  const studio = await prisma.stashStudio.findUnique({
    where: { id },
    include: {
      scenes: {
        include: {
          tags: {
            include: {
              tag: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          }
        },
        orderBy: {
          date: 'desc'
        }
      },
      aliases: {
        select: {
          alias: true
        }
      }
    }
  });

  if (!studio) {
    return sendBadRequest(res, `Studio with ID ${id} not found`);
  }

  // Transform data to match expected format
  const transformedStudio = {
    id: studio.id,
    name: studio.name,
    url: studio.url,
    image: studio.image,
    geviUrl: studio.geviUrl,
    scraperName: studio.scraperName,
    notes: studio.notes,
    aliases: studio.aliases.map(a => a.alias),
    scenes: studio.scenes.map(scene => ({
      id: scene.id,
      title: scene.title,
      date: scene.date,
      rating: scene.rating,
      duration: scene.duration,
      tags: scene.tags.map(st => st.tag)
    })),
    scene_count: studio.scenes.length
  };

  sendSuccess(res, transformedStudio);
}));

// PUT /studios/:id - Update studio details
router.put('/studios/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { geviUrl, notes, scraperName } = req.body;

  // Check if studio exists
  const studio = await prisma.stashStudio.findUnique({
    where: { id }
  });

  if (!studio) {
    return sendBadRequest(res, `Studio with ID ${id} not found`);
  }

  // Update studio
  const updateData = {};
  if (geviUrl !== undefined) updateData.geviUrl = geviUrl;
  if (notes !== undefined) updateData.notes = notes;
  if (scraperName !== undefined) updateData.scraperName = scraperName;

  const updatedStudio = await prisma.stashStudio.update({
    where: { id },
    data: updateData
  });

  sendSuccess(res, updatedStudio);
}));

// POST /api/stash/studios/merge - Merge multiple studios into one
router.post('/studios/merge', asyncHandler(async (req, res) => {
  const { primaryStudioId, mergeStudioIds } = req.body;

  if (!primaryStudioId || !mergeStudioIds || mergeStudioIds.length === 0) {
    return sendBadRequest(res, 'Primary studio ID and merge studio IDs are required');
  }

  if (mergeStudioIds.includes(primaryStudioId)) {
    return sendBadRequest(res, 'Cannot merge a studio into itself');
  }

  console.log(`🔀 Merging ${mergeStudioIds.length} studios into studio ${primaryStudioId}`);

  try {
    const allStudioIds = [primaryStudioId, ...mergeStudioIds];

    // Fetch all studios to merge
    const studios = await prisma.stashStudio.findMany({
      where: { id: { in: allStudioIds } },
      include: {
        _count: {
          select: { 
            scenes: true,
            groups: true
          }
        }
      }
    });

    if (studios.length !== allStudioIds.length) {
      return sendBadRequest(res, 'One or more studios not found');
    }

    const primaryStudio = studios.find(s => s.id === primaryStudioId);
    const mergeStudios = studios.filter(s => s.id !== primaryStudioId);

    console.log(`📊 Primary studio: ${primaryStudio.name} (${primaryStudio._count.scenes} scenes, ${primaryStudio._count.groups} groups)`);
    mergeStudios.forEach(studio => {
      console.log(`   Merging: ${studio.name} (${studio._count.scenes} scenes, ${studio._count.groups} groups)`);
    });

    // Collect studio names as aliases
    const newAliases = mergeStudios.map(s => s.name);
    console.log(`🏷️  Adding ${newAliases.length} aliases to primary studio: ${newAliases.join(', ')}`);
    
    // Get existing aliases
    const existingAliases = await prisma.stashStudioAlias.findMany({
      where: { studioId: primaryStudioId },
      select: { alias: true }
    });
    const existingAliasNames = existingAliases.map(a => a.alias);
    
    // Combine and deduplicate aliases
    const allAliases = [...new Set([...existingAliasNames, ...newAliases])];
    
    // Add new aliases to local database
    for (const alias of newAliases) {
      if (!existingAliasNames.includes(alias)) {
        await prisma.stashStudioAlias.create({
          data: {
            studioId: primaryStudioId,
            alias: alias
          }
        });
      }
    }

    // Transfer all scenes from merge studios to primary studio
    const transferredScenes = await prisma.stashScene.updateMany({
      where: {
        studioId: { in: mergeStudioIds }
      },
      data: {
        studioId: primaryStudioId
      }
    });

    console.log(`📁 Transferred ${transferredScenes.count} scenes to primary studio`);
    
    // Transfer all groups/movies from merge studios to primary studio
    const transferredGroups = await prisma.stashGroup.updateMany({
      where: {
        studioId: { in: mergeStudioIds }
      },
      data: {
        studioId: primaryStudioId
      }
    });

    console.log(`🎬 Transferred ${transferredGroups.count} groups/movies to primary studio`);

    // Update in Stash via GraphQL
    try {
      const stashService = getActiveSyncService();
      
      if (!stashService) {
        console.warn('⚠️ Stash service not available - skipping Stash update');
        throw new Error('Stash service not available');
      }

      // Update all transferred scenes in Stash to point to the primary studio
      const scenesToUpdate = await prisma.stashScene.findMany({
        where: {
          studioId: primaryStudioId
        },
        select: { id: true }
      });

      console.log(`📤 Updating ${scenesToUpdate.length} scenes in Stash...`);

      for (const scene of scenesToUpdate) {
        try {
          const updateMutation = `
            mutation SceneUpdate($input: SceneUpdateInput!) {
              sceneUpdate(input: $input) {
                id
                studio { id name }
              }
            }
          `;

          await stashService.makeGraphQLRequest(updateMutation, {
            input: {
              id: scene.id,
              studio_id: primaryStudioId
            }
          });
        } catch (sceneUpdateError) {
          console.error(`   ❌ Failed to update scene ${scene.id} in Stash:`, sceneUpdateError.message);
        }
      }

      console.log(`✅ Updated scenes in Stash`);
      
      // Update all transferred groups/movies in Stash to point to the primary studio
      const groupsToUpdate = await prisma.stashGroup.findMany({
        where: {
          studioId: primaryStudioId
        },
        select: { id: true }
      });

      console.log(`📤 Updating ${groupsToUpdate.length} groups/movies in Stash...`);

      for (const group of groupsToUpdate) {
        try {
          const updateMutation = `
            mutation GroupUpdate($input: GroupUpdateInput!) {
              groupUpdate(input: $input) {
                id
                studio { id name }
              }
            }
          `;

          await stashService.makeGraphQLRequest(updateMutation, {
            input: {
              id: group.id,
              studio_id: primaryStudioId
            }
          });
        } catch (groupUpdateError) {
          console.error(`   ❌ Failed to update group ${group.id} in Stash:`, groupUpdateError.message);
        }
      }

      console.log(`✅ Updated groups/movies in Stash`);

      // Delete merged studios from Stash FIRST (before updating aliases)
      console.log(`🗑️ Deleting ${mergeStudios.length} merged studio(s) from Stash...`);
      
      for (const studio of mergeStudios) {
        console.log(`   🗑️ Deleting studio ${studio.id} (${studio.name}) from Stash`);
        
        const deleteMutation = `
          mutation StudioDestroy($id: ID!) {
            studioDestroy(input: { id: $id })
          }
        `;
        
        try {
          await stashService.makeGraphQLRequest(deleteMutation, { id: studio.id });
          console.log(`   ✅ Successfully deleted studio ${studio.id} from Stash`);
        } catch (deleteError) {
          console.error(`   ❌ Failed to delete studio ${studio.id} from Stash:`, deleteError.message);
        }
      }
      
      console.log(`✅ Finished deleting merged studios from Stash`);
      
      // NOW update primary studio in Stash with new aliases (after studios are deleted)
      console.log(`🔄 Updating primary studio in Stash with ${allAliases.length} aliases...`);
      const updateStudioMutation = `
        mutation StudioUpdate($input: StudioUpdateInput!) {
          studioUpdate(input: $input) {
            id
            name
            aliases
          }
        }
      `;
      
      try {
        await stashService.makeGraphQLRequest(updateStudioMutation, {
          input: {
            id: primaryStudioId,
            aliases: allAliases
          }
        });
        console.log(`✅ Updated primary studio aliases in Stash`);
      } catch (aliasUpdateError) {
        console.error(`⚠️  Failed to update studio aliases in Stash:`, aliasUpdateError.message);
      }
      
      console.log(`✅ Finished deleting merged studios from Stash`);

    } catch (stashError) {
      console.error('❌ CRITICAL: Failed to update Stash:', stashError.message);
      console.error('   Stack:', stashError.stack);
      console.error('⚠️  WARNING: Studios merged locally but NOT in Stash!');
      console.error('⚠️  You may need to manually merge the studios in Stash.');
    }

    // Delete merged studios from local database
    await prisma.stashStudio.deleteMany({
      where: { id: { in: mergeStudioIds } }
    });

    // Fetch updated primary studio with scene/group counts and aliases
    const updatedStudio = await prisma.stashStudio.findUnique({
      where: { id: primaryStudioId },
      include: {
        _count: {
          select: { 
            scenes: true,
            groups: true
          }
        },
        aliases: {
          select: {
            alias: true
          }
        }
      }
    });

    console.log(`✅ Merged ${mergeStudioIds.length} studios into studio ${primaryStudioId}`);
    console.log(`   Primary studio now has ${updatedStudio._count.scenes} scenes, ${updatedStudio._count.groups} groups, and ${updatedStudio.aliases.length} aliases`);
    
    sendSuccess(res, {
      studio: {
        ...updatedStudio,
        aliases: updatedStudio.aliases.map(a => a.alias)
      },
      mergedCount: mergeStudioIds.length,
      transferredScenes: transferredScenes.count,
      transferredGroups: transferredGroups.count
    });

  } catch (error) {
    console.error('Failed to merge studios:', error);
    return sendServerError(res, `Failed to merge studios: ${error.message}`);
  }
}));

// GET /tags/:id - Single tag details
// NOTE: This MUST come before /tags to avoid route collision
router.get('/tags/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;

  // Fetch tag with scenes, performers, parent, and children
  const tag = await prisma.stashTag.findUnique({
    where: { id },
    include: {
      scenes: {
        include: {
          scene: {
            select: { 
              id: true, 
              title: true, 
              date: true, 
              studio: true, 
              rating: true
            }
          }
        },
        take: 20
      },
      performers: {
        include: {
          performer: {
            select: {
              id: true,
              name: true,
              image: true
            }
          }
        },
        take: 20
      },
      parentTags: {
        include: {
          parentTag: {
            select: {
              id: true,
              name: true
            }
          }
        }
      },
      childTags: {
        include: {
          childTag: {
            select: {
              id: true,
              name: true,
              description: true,
              image: true,
              _count: {
                select: {
                  scenes: true
                }
              }
            }
          }
        }
      },
      aliases: {
        select: {
          alias: true
        }
      }
    }
  });

  if (!tag) {
    return sendNotFound(res, 'Tag not found');
  }

  const data = {
    id: tag.id,
    name: tag.name,
    description: tag.description,
    urls: JSON.parse(tag.urls || '[]'),
    aliases: tag.aliases ? tag.aliases.map(a => a.alias) : [],
    image: tag.image,
    favorite: tag.favorite,
    scene_count: tag.scenes.length,
    performer_count: tag.performers.length,
    child_count: tag.childTags.length,
    parents: tag.parentTags.map(pt => pt.parentTag),
    parent: tag.parentTags.length > 0 ? tag.parentTags[0].parentTag : null, // Keep for backward compatibility
    children: tag.childTags.map(ct => ({
      id: ct.childTag.id,
      name: ct.childTag.name,
      description: ct.childTag.description,
      image: ct.childTag.image,
      scene_count: ct.childTag._count?.scenes || 0
    })),
    scenes: tag.scenes.map(ts => ts.scene),
    performers: tag.performers.map(tp => tp.performer),
    created_at: tag.created_at,
    updated_at: tag.updated_at
  };

  return sendSuccess(res, data);
}));

// PUT /api/stash/tags/:id/parent - Update tag's parent
router.put('/tags/:id/parent', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { parentId, parentIds, mode } = req.body;
  
  console.log('🏷️  [Update Tag Parent(s)] Request received');
  console.log('   - Tag ID:', id);
  console.log('   - Parent ID:', parentId);
  console.log('   - Parent IDs:', parentIds);
  console.log('   - Mode:', mode || '(default)');
  
  // Validate tag exists
  const tag = await prisma.stashTag.findUnique({
    where: { id },
    include: {
      parentTags: {
        include: {
          parentTag: true
        }
      }
    }
  });
  
  if (!tag) {
    return sendNotFound(res, 'Tag not found');
  }
  
  const currentParentIds = tag.parentTags.map(pt => pt.parentTagId);

  let requestedParentIds = [];
  if (Array.isArray(parentIds)) {
    requestedParentIds = [...new Set(parentIds.map(String).filter(Boolean))];
  } else if (parentId === null || parentId === '') {
    requestedParentIds = [];
  } else if (parentId) {
    requestedParentIds = [String(parentId)];
  }

  let effectiveMode = mode;
  if (!effectiveMode) {
    // Backward compatibility:
    // - parentIds array means replace all parents
    // - parentId single value means add parent without removing existing
    // - null/empty means clear all parents
    if (Array.isArray(parentIds) || parentId === null || parentId === '') {
      effectiveMode = 'set';
    } else {
      effectiveMode = 'add';
    }
  }

  if (!['set', 'add', 'remove'].includes(effectiveMode)) {
    return sendBadRequest(res, 'Invalid mode. Allowed values: set, add, remove');
  }

  const hasPath = async (startId, targetId) => {
    if (startId === targetId) return true;

    const visited = new Set([startId]);
    let frontier = [startId];

    while (frontier.length > 0) {
      const edges = await prisma.stashTagHierarchy.findMany({
        where: { parentTagId: { in: frontier } },
        select: { childTagId: true }
      });

      const next = [];
      for (const edge of edges) {
        if (edge.childTagId === targetId) return true;
        if (!visited.has(edge.childTagId)) {
          visited.add(edge.childTagId);
          next.push(edge.childTagId);
        }
      }

      frontier = next;
    }

    return false;
  };

  // Validate candidate parents for add/set modes
  if (effectiveMode !== 'remove') {
    for (const candidateParentId of requestedParentIds) {
      if (candidateParentId === id) {
        return sendBadRequest(res, 'A tag cannot be its own parent');
      }

      const parentTag = await prisma.stashTag.findUnique({ where: { id: candidateParentId } });
      if (!parentTag) {
        return sendNotFound(res, `Parent tag not found: ${candidateParentId}`);
      }

      const wouldCreateCircular = await hasPath(id, candidateParentId);
      if (wouldCreateCircular) {
        return sendBadRequest(res, `Cannot create circular parent-child relationship with parent ${candidateParentId}`);
      }
    }
  }

  let nextParentIds;
  if (effectiveMode === 'set') {
    nextParentIds = requestedParentIds;
  } else if (effectiveMode === 'add') {
    nextParentIds = [...new Set([...currentParentIds, ...requestedParentIds])];
  } else {
    // remove
    const removeSet = new Set(requestedParentIds);
    nextParentIds = currentParentIds.filter(parentTagId => !removeSet.has(parentTagId));
  }

  await prisma.$transaction(async (tx) => {
    await tx.stashTagHierarchy.deleteMany({
      where: { childTagId: id }
    });

    if (nextParentIds.length > 0) {
      await tx.stashTagHierarchy.createMany({
        data: nextParentIds.map(parentTagId => ({
          parentTagId,
          childTagId: id
        }))
      });
    }
  });

  console.log('   - Updated parent relationships:', nextParentIds);
  
  // Update in Stash via GraphQL
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (stashSyncService) {
    try {
      const isConfigured = await stashSyncService.isConfigured();
      
      if (isConfigured) {
        console.log('📡 [STASH UPDATE] Updating tag parents in Stash...');
        console.log('   - Tag ID:', id);
        console.log('   - Parent IDs:', nextParentIds);
        
        const updateMutation = `
          mutation TagUpdate($input: TagUpdateInput!) {
            tagUpdate(input: $input) {
              id
              name
              parents {
                id
                name
              }
            }
          }
        `;
        
        // Convert IDs to integers for Stash
        const tagIdInt = parseInt(id);
        const parentIdsInt = nextParentIds
          .map(parentTagId => parseInt(parentTagId, 10))
          .filter(Number.isInteger);
        
        const variables = {
          input: {
            id: tagIdInt,
            parent_ids: parentIdsInt
          }
        };
        
        console.log('   - GraphQL variables:', JSON.stringify(variables, null, 2));
        
        const result = await stashSyncService.makeGraphQLRequest(updateMutation, variables);
        
        console.log('   - GraphQL result:', JSON.stringify(result, null, 2));
        
        if (result && result.tagUpdate) {
          console.log('   - ✅ Tag parents updated in Stash successfully');
        } else {
          console.warn('   - ⚠️ Unexpected response from Stash:', result);
        }
      } else {
        console.warn('   - ⚠️ Stash not configured, skipping Stash update');
      }
    } catch (error) {
      console.error('   - ❌ Error updating tag in Stash:', error.message);
      console.error('   - Error stack:', error.stack);
      // Continue anyway - local DB is updated
    }
  }
  
  // Fetch updated tag with new parents
  const updatedTag = await prisma.stashTag.findUnique({
    where: { id },
    include: {
      parentTags: {
        include: {
          parentTag: {
            select: {
              id: true,
              name: true
            }
          }
        }
      }
    }
  });
  
  const response = {
    id: updatedTag.id,
    name: updatedTag.name,
    parents: updatedTag.parentTags.map(pt => pt.parentTag),
    parent: updatedTag.parentTags.length > 0 ? updatedTag.parentTags[0].parentTag : null
  };
  
  return sendSuccess(res, response);
}));

// PUT /api/stash/tags/:id - Update tag metadata
router.put('/tags/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { name, urls } = req.body;
  
  console.log('🏷️  [Update Tag Name] Request received');
  console.log('   - Tag ID:', id);
  console.log('   - New Name:', name);
  
  // Validate inputs
  if (name === undefined && urls === undefined) {
    return sendBadRequest(res, 'At least one field is required: name or urls');
  }

  const trimmedName = typeof name === 'string' ? name.trim() : null;
  
  // Validate tag exists
  const tag = await prisma.stashTag.findUnique({
    where: { id }
  });
  
  if (!tag) {
    return sendNotFound(res, 'Tag not found');
  }
  
  const updateData = {};
  const nameChanged = trimmedName && trimmedName !== tag.name;

  if (name !== undefined) {
    if (!trimmedName) {
      return sendBadRequest(res, 'Tag name cannot be empty');
    }

    if (nameChanged) {
      // Check if another tag already has this name
      const existingTag = await prisma.stashTag.findFirst({
        where: {
          name: trimmedName,
          id: { not: id }
        }
      });

      if (existingTag) {
        return sendBadRequest(res, `A tag named "${trimmedName}" already exists`);
      }
      updateData.name = trimmedName;
    }
  }

  if (urls !== undefined) {
    if (!Array.isArray(urls)) {
      return sendBadRequest(res, 'urls must be an array of strings');
    }

    const cleanedUrls = [...new Set(urls.map(u => String(u || '').trim()).filter(Boolean))];
    updateData.urls = JSON.stringify(cleanedUrls);
  }

  if (Object.keys(updateData).length === 0) {
    return sendSuccess(res, {
      id: tag.id,
      name: tag.name,
      urls: JSON.parse(tag.urls || '[]')
    });
  }
  
  // Update tag in local database
  const updatedTag = await prisma.stashTag.update({
    where: { id },
    data: updateData
  });
  
  if (nameChanged) {
    console.log(`   - Updated tag name in local database: "${tag.name}" → "${trimmedName}"`);
  }
  if (urls !== undefined) {
    console.log('   - Updated tag URLs in local database');
  }
  
  // Update in Stash via GraphQL
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (stashSyncService && nameChanged) {
    try {
      const isConfigured = await stashSyncService.isConfigured();
      
      if (isConfigured) {
        console.log('📡 [STASH UPDATE] Updating tag name in Stash...');
        
        const updateMutation = `
          mutation TagUpdate($input: TagUpdateInput!) {
            tagUpdate(input: $input) {
              id
              name
            }
          }
        `;
        
        // Convert ID to integer for Stash
        const tagIdInt = parseInt(id);
        
        const variables = {
          input: {
            id: tagIdInt,
            name: trimmedName
          }
        };
        
        console.log('   - GraphQL variables:', JSON.stringify(variables, null, 2));
        
        const result = await stashSyncService.makeGraphQLRequest(updateMutation, variables);
        
        console.log('   - GraphQL result:', JSON.stringify(result, null, 2));
        
        if (result && result.tagUpdate) {
          console.log('   - ✅ Tag name updated in Stash successfully');
        } else {
          console.warn('   - ⚠️ Unexpected response from Stash:', result);
        }
      } else {
        console.warn('   - ⚠️ Stash not configured, skipping Stash update');
      }
    } catch (error) {
      console.error('   - ❌ Error updating tag in Stash:', error.message);
      console.error('   - Error stack:', error.stack);
      // Continue anyway - local DB is updated
    }
  }
  
  return sendSuccess(res, {
    id: updatedTag.id,
    name: updatedTag.name,
    urls: JSON.parse(updatedTag.urls || '[]')
  });
}));

// PUT /api/stash/tags/:id/hidden - Toggle tag hidden status
router.put('/tags/:id/hidden', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { hidden } = req.body;
  
  console.log('👁️  [Toggle Tag Hidden] Request received');
  console.log('   - Tag ID:', id);
  console.log('   - Hidden:', hidden);
  
  // Validate inputs
  if (typeof hidden !== 'boolean') {
    return sendBadRequest(res, 'Hidden status must be a boolean');
  }
  
  // Validate tag exists
  const tag = await prisma.stashTag.findUnique({
    where: { id }
  });
  
  if (!tag) {
    return sendNotFound(res, 'Tag not found');
  }
  
  // Update tag hidden status in local database
  const updatedTag = await prisma.stashTag.update({
    where: { id },
    data: { hidden }
  });
  
  console.log(`   - Updated tag hidden status: "${tag.name}" → ${hidden ? 'hidden' : 'visible'}`);
  
  return sendSuccess(res, {
    id: updatedTag.id,
    name: updatedTag.name,
    hidden: updatedTag.hidden
  });
}));

// PUT /api/stash/tags/:id/clip-tagging - Toggle tag includeInClipTagging status
router.put('/tags/:id/clip-tagging', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { includeInClipTagging } = req.body;
  
  console.log('🏷️  [Toggle Tag Clip Tagging] Request received');
  console.log('   - Tag ID:', id);
  console.log('   - Include in Clip Tagging:', includeInClipTagging);
  
  // Validate inputs
  if (typeof includeInClipTagging !== 'boolean') {
    return sendBadRequest(res, 'includeInClipTagging must be a boolean');
  }
  
  // Validate tag exists
  const tag = await prisma.stashTag.findUnique({
    where: { id }
  });
  
  if (!tag) {
    return sendNotFound(res, 'Tag not found');
  }
  
  // Update tag includeInClipTagging status in local database
  const updatedTag = await prisma.stashTag.update({
    where: { id },
    data: { includeInClipTagging }
  });
  
  console.log(`   - Updated tag clip tagging status: "${tag.name}" → ${includeInClipTagging ? 'included' : 'excluded'}`);
  
  return sendSuccess(res, {
    id: updatedTag.id,
    name: updatedTag.name,
    includeInClipTagging: updatedTag.includeInClipTagging
  });
}));

// GET /api/stash/clip-tagging-workflow - Load workflow nodes and connections from DB
router.get('/clip-tagging-workflow', asyncHandler(async (req, res) => {
  const nodes = await prisma.clipTaggingWorkflowNode.findMany({
    include: { tag: { select: { id: true, name: true, image: true } } }
  });

  const connections = await prisma.clipTaggingWorkflowConnection.findMany();

  return sendSuccess(res, { nodes, connections });
}));

// POST /api/stash/clip-tagging-workflow/seed - Seed canvas with overlay default flow
router.post('/clip-tagging-workflow/seed', asyncHandler(async (req, res) => {
  // Step names in overlay order and their pixel positions (left→right flow, 240px gap)
  const STEPS = [
    { name: 'Performer Count',   x: 60,   y: 400 },
    { name: 'Performer Race',    x: 300,  y: 400 },
    { name: 'Sex Acts',          x: 540,  y: 400 },
    { name: 'Masturbation',      x: 780,  y: 250 },
    { name: 'Oral Sex',          x: 1020, y: 250 },
    { name: 'Performer Oral',    x: 1260, y: 250 },
    { name: 'Performer Rimming', x: 1500, y: 150 },
    { name: 'Anal Sex',          x: 1740, y: 350 },
    { name: 'Performer Positions', x: 1980, y: 350 },
    { name: 'Cum Shot',          x: 2220, y: 400 },
  ];

  const CONNECTIONS = [
    ['Performer Count',    'Performer Race'],
    ['Performer Race',     'Sex Acts'],
    ['Sex Acts',           'Masturbation'],
    ['Sex Acts',           'Oral Sex'],
    ['Sex Acts',           'Anal Sex'],
    ['Sex Acts',           'Cum Shot'],
    ['Masturbation',       'Oral Sex'],
    ['Masturbation',       'Anal Sex'],
    ['Masturbation',       'Cum Shot'],
    ['Oral Sex',           'Performer Oral'],
    ['Performer Oral',     'Performer Rimming'],
    ['Performer Oral',     'Anal Sex'],
    ['Performer Oral',     'Cum Shot'],
    ['Performer Rimming',  'Anal Sex'],
    ['Performer Rimming',  'Cum Shot'],
    ['Anal Sex',           'Performer Positions'],
    ['Performer Positions','Cum Shot'],
  ];

  const stepNames = STEPS.map((s) => s.name);
  const tags = await prisma.stashTag.findMany({ where: { name: { in: stepNames } } });
  const byName = Object.fromEntries(tags.map((t) => [t.name, t]));

  await prisma.$transaction(async (tx) => {
    await tx.clipTaggingWorkflowConnection.deleteMany();
    await tx.clipTaggingWorkflowNode.deleteMany();

    for (const step of STEPS) {
      const tag = byName[step.name];
      if (!tag) continue;
      await tx.clipTaggingWorkflowNode.create({
        data: { tagId: tag.id, positionX: step.x, positionY: step.y }
      });
    }

    for (const [srcName, tgtName] of CONNECTIONS) {
      const src = byName[srcName];
      const tgt = byName[tgtName];
      if (!src || !tgt) continue;
      await tx.clipTaggingWorkflowConnection.create({
        data: { sourceTagId: src.id, targetTagId: tgt.id }
      });
    }
  });

  const nodes = await prisma.clipTaggingWorkflowNode.findMany({
    include: { tag: { select: { id: true, name: true, image: true } } }
  });
  const connections = await prisma.clipTaggingWorkflowConnection.findMany();

  const missing = stepNames.filter((n) => !byName[n]);
  return sendSuccess(res, { nodes, connections, missing });
}));

// POST /api/stash/clip-tagging-workflow - Save workflow nodes and connections to DB
router.post('/clip-tagging-workflow', asyncHandler(async (req, res) => {
  const { nodes, connections } = req.body;
  console.log('📝 Received workflow save request:', { nodesCount: nodes?.length, connectionsCount: connections?.length, connections });

  if (!Array.isArray(nodes) || !Array.isArray(connections)) {
    return sendBadRequest(res, 'nodes and connections must be arrays');
  }

  await prisma.$transaction(async (tx) => {
    // Rebuild nodes: upsert each, delete any that were removed
    const incomingTagIds = nodes.map((n) => n.tagId);
    console.log('🔄 Incoming tag IDs:', incomingTagIds);

    await tx.clipTaggingWorkflowNode.deleteMany({
      where: { tagId: { notIn: incomingTagIds } }
    });

    for (const node of nodes) {
      await tx.clipTaggingWorkflowNode.upsert({
        where: { tagId: node.tagId },
        create: { tagId: node.tagId, column: node.column ?? 0, positionX: node.positionX, positionY: node.positionY },
        update: { column: node.column ?? 0, positionX: node.positionX, positionY: node.positionY }
      });
    }

    // Rebuild connections: delete all, re-insert
    console.log('🗑️ Deleting all existing connections');
    await tx.clipTaggingWorkflowConnection.deleteMany();
    if (connections.length > 0) {
      console.log('💾 Inserting connections:', connections);
      await tx.clipTaggingWorkflowConnection.createMany({
        data: connections.map((c) => ({
          sourceTagId: c.sourceTagId,
          targetTagId: c.targetTagId
        }))
      });
    }
  });

  const savedNodes = await prisma.clipTaggingWorkflowNode.findMany({
    include: { tag: { select: { id: true, name: true, image: true } } }
  });
  const savedConnections = await prisma.clipTaggingWorkflowConnection.findMany();
  console.log('✅ Saved connections:', savedConnections);

  return sendSuccess(res, { nodes: savedNodes, connections: savedConnections });
}));

// GET /api/stash/clip-tagging-workflow/column-names - Get all column names
router.get('/clip-tagging-workflow/column-names', asyncHandler(async (req, res) => {
  const columnNames = await prisma.clipTaggingWorkflowColumnName.findMany({
    orderBy: { column: 'asc' }
  });
  return sendSuccess(res, { columnNames });
}));

// POST /api/stash/clip-tagging-workflow/column-names - Save column names
router.post('/clip-tagging-workflow/column-names', asyncHandler(async (req, res) => {
  const { columnNames } = req.body;

  if (!Array.isArray(columnNames)) {
    return sendBadRequest(res, 'columnNames must be an array');
  }

  await prisma.$transaction(async (tx) => {
    // Delete old column names
    await tx.clipTaggingWorkflowColumnName.deleteMany();

    // Insert new ones
    for (const colName of columnNames) {
      if (colName.name.trim()) { // Only save non-empty names
        await tx.clipTaggingWorkflowColumnName.create({
          data: {
            column: colName.column,
            name: colName.name
          }
        });
      }
    }
  });

  const saved = await prisma.clipTaggingWorkflowColumnName.findMany({
    orderBy: { column: 'asc' }
  });

  return sendSuccess(res, { columnNames: saved });
}));

// POST /api/stash/tags/merge - Merge multiple tags into one
router.post('/tags/merge', asyncHandler(async (req, res) => {
  const { mainTagId, mergeTagIds } = req.body;
  
  console.log('🔄 [Merge Tags] Request received');
  console.log(`   - Main tag: ${mainTagId}`);
  console.log(`   - Merge tags: ${mergeTagIds?.join(', ')}`);
  
  // Validate inputs
  validateRequiredFieldsDirect({ mainTagId, mergeTagIds }, ['mainTagId', 'mergeTagIds']);
  
  if (!Array.isArray(mergeTagIds) || mergeTagIds.length === 0) {
    return sendBadRequest(res, 'mergeTagIds must be a non-empty array');
  }
  
  if (mergeTagIds.includes(mainTagId)) {
    return sendBadRequest(res, 'Cannot merge a tag into itself');
  }
  
  // Initialize sync service if needed
  if (!stashSyncService && !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }
  
  const syncService = getActiveSyncService();
  
  // Create merge service instance with sync service
  const TagMergeService = require('../services/tagMergeService');
  const mergeService = new TagMergeService(prisma, syncService);
  
  // Perform the merge
  const result = await mergeService.mergeTags(mainTagId, mergeTagIds);
  
  if (!result.success) {
    return sendServerError(res, result.error || 'Failed to merge tags');
  }
  
  // Fire-and-forget: merge wiki pages for the merged tags
  try {
    const StashWikiService = require('../services/StashWikiService');
    const stashWikiService = new StashWikiService();
    stashWikiService.onTagMerged(mergeTagIds, mainTagId).catch(err => 
      console.error('Stash wiki tag-merged hook failed:', err.message)
    );
  } catch (err) { /* wiki service optional */ }
  
  sendSuccess(res, {
    message: `Successfully merged ${result.mergedCount} tag(s) into ${result.mainTag.name}`,
    mainTag: result.mainTag,
    mergedCount: result.mergedCount,
    transferredPerformerTags: result.transferredPerformerTags,
    transferredSceneTags: result.transferredSceneTags,
    transferredPivotTags: result.transferredPivotTags
  });
}));

// GET /tags - Stash tags endpoint
router.get('/tags', asyncHandler(async (req, res) => {
  const { page = 1, perPage = 20, filter = '', rootOnly = 'true', showHidden = 'false' } = req.query;
  
  const skip = (parseInt(page) - 1) * parseInt(perPage);
  const take = parseInt(perPage);
  
  // Build search filter
  let whereClause = {};
  
  // Filter out hidden tags unless showHidden is true
  if (showHidden !== 'true') {
    whereClause.hidden = false;
  }
  
  if (filter) {
    // When searching, find ALL tags that match (parent or child)
    const allMatchingTags = await prisma.stashTag.findMany({
      where: {
        AND: [
          // Apply hidden filter
          showHidden === 'true' ? {} : { hidden: false },
          // Search criteria
          {
            OR: [
              { name: { contains: filter } },
              { description: { contains: filter } }
            ]
          }
        ]
      },
      select: {
        id: true,
        parentTags: {
          include: {
            parentTag: {
              select: {
                id: true,
                parentTags: {
                  include: {
                    parentTag: {
                      select: { id: true }
                    }
                  }
                }
              }
            }
          }
        }
      }
    });
    
    // Build set of all tag IDs to include (matching tags + all their ancestors)
    const tagIdsToInclude = new Set();
    
    for (const tag of allMatchingTags) {
      // Add the matching tag itself
      tagIdsToInclude.add(tag.id);
      
      // Add all parent tags (ancestors)
      for (const parentRel of tag.parentTags) {
        tagIdsToInclude.add(parentRel.parentTag.id);
        
        // Add grandparents
        for (const grandparentRel of parentRel.parentTag.parentTags) {
          tagIdsToInclude.add(grandparentRel.parentTag.id);
        }
      }
    }
    
    // Filter to show only tags in our set
    whereClause = {
      id: { in: Array.from(tagIdsToInclude) }
    };
    
    // When searching, only show root tags (parents will have expanded children)
    if (rootOnly === 'true') {
      whereClause.parentTags = {
        none: {}
      };
    }
  } else {
    // No search filter - apply normal root-only filter
    if (rootOnly === 'true') {
      whereClause.parentTags = {
        none: {}
      };
    }
  }
  
  // Get total count
  const total = await prisma.stashTag.count({
    where: whereClause
  });
  
  // Get tags with usage counts and hierarchy
  const tags = await prisma.stashTag.findMany({
    where: whereClause,
    include: {
      scenes: {
        select: {
          sceneId: true
        }
      },
      performers: {
        select: {
          performerId: true
        }
      },
      parentTags: {
        include: {
          parentTag: {
            select: {
              id: true,
              name: true
            }
          }
        }
      },
      childTags: {
        include: {
          childTag: {
            select: {
              id: true,
              name: true,
              description: true,
              image: true,
              favorite: true,
              hidden: true,
              scenes: {
                select: {
                  sceneId: true
                }
              },
              performers: {
                select: {
                  performerId: true
                }
              },
              childTags: {
                include: {
                  childTag: {
                    select: {
                      id: true,
                      name: true
                    }
                  }
                }
              }
            }
          }
        }
      },
      aliases: {
        select: {
          alias: true
        }
      }
    },
    orderBy: { name: 'asc' },
    skip: skip,
    take: take
  });
  
  // Helper function to check if a tag or its descendants match the filter
  const tagMatchesFilter = (tag, filterText) => {
    if (!filterText) return true;
    
    const lowerFilter = filterText.toLowerCase();
    return tag.name.toLowerCase().includes(lowerFilter) || 
           (tag.description && tag.description.toLowerCase().includes(lowerFilter));
  };
  
  // Recursive function to filter and transform child tags
  const transformChildTag = (childTag, filterText, showHiddenParam) => {
    // Filter out hidden children unless showHidden is true
    if (showHiddenParam !== 'true' && childTag.hidden) {
      return null;
    }
    
    const matches = tagMatchesFilter(childTag, filterText);
    
    // Recursively process grandchildren (safely handle undefined)
    const filteredGrandchildren = (childTag.childTags || [])
      .map(gct => transformChildTag(gct.childTag, filterText, showHiddenParam))
      .filter(child => child !== null);
    
    // Include this tag if it matches OR if any of its descendants match
    if (!matches && filteredGrandchildren.length === 0) {
      return null;
    }
    
    return {
      id: childTag.id,
      name: childTag.name,
      description: childTag.description,
      image: childTag.image,
      favorite: childTag.favorite,
      hidden: childTag.hidden,
      scene_count: (childTag.scenes || []).length,
      performer_count: (childTag.performers || []).length,
      child_count: filteredGrandchildren.length,
      children: filteredGrandchildren
    };
  };
  
  // Transform data to match expected format
  const transformedTags = tags.map(tag => {
    // Filter children recursively based on search (safely handle undefined)
    const filteredChildren = (tag.childTags || [])
      .map(ct => transformChildTag(ct.childTag, filter, showHidden))
      .filter(child => child !== null);
    
    return {
      id: tag.id,
      name: tag.name,
      description: tag.description,
      image: tag.image,
      favorite: tag.favorite,
      ignoreAutoTag: tag.ignoreAutoTag,
      hidden: tag.hidden,
      scene_count: (tag.scenes || []).length,
      performer_count: (tag.performers || []).length,
      parent_count: (tag.parentTags || []).length,
      child_count: filteredChildren.length,
      parents: (tag.parentTags || []).map(pt => pt.parentTag),
      children: filteredChildren,
      aliases: (tag.aliases || []).map(a => a.alias)
    };
  });
  
  res.json({
    success: true,
    data: transformedTags,
    pagination: {
      page: parseInt(page),
      perPage: parseInt(perPage),
      total: total,
      totalPages: Math.ceil(total / parseInt(perPage))
    }
  });
}));

// GET /galleries - Stash galleries endpoint
router.get('/galleries', asyncHandler(async (req, res) => {
  const { page = 1, perPage = 20, filter = '', sortBy = 'title', sortDirection = 'asc' } = req.query;
  
  const skip = (parseInt(page) - 1) * parseInt(perPage);
  const take = parseInt(perPage);
  
  // Build search filter
  const searchFilter = filter ? {
    OR: [
      { title: { contains: filter, mode: 'insensitive' } },
      { details: { contains: filter, mode: 'insensitive' } },
      { photographer: { contains: filter, mode: 'insensitive' } },
      { studio: { contains: filter, mode: 'insensitive' } }
    ]
  } : {};
  
  // Build sort order
  const orderBy = {};
  orderBy[sortBy] = sortDirection.toLowerCase() === 'desc' ? 'desc' : 'asc';
  
  // Get total count
  const total = await prisma.stashGallery.count({
    where: searchFilter
  });
  
  // Get galleries with related data
  const galleries = await prisma.stashGallery.findMany({
    where: searchFilter,
    include: {
      images: {
        select: {
          id: true,
          path: true
        }
      },
      performers: {
        include: {
          performer: {
            select: {
              id: true,
              name: true,
              image: true
            }
          }
        }
      },
      tags: {
        include: {
          tag: {
            select: {
              id: true,
              name: true
            }
          }
        }
      },
      studioObject: {
        select: {
          id: true,
          name: true,
          image: true
        }
      }
    },
    orderBy: orderBy,
    skip: skip,
    take: take
  });
  
  // Transform data to match expected format
  const transformedGalleries = galleries.map(gallery => ({
    id: gallery.id,
    title: gallery.title,
    code: gallery.code,
    date: gallery.date,
    details: gallery.details,
    photographer: gallery.photographer,
    url: gallery.url,
    rating: gallery.rating,
    organized: gallery.organized,
    studio: gallery.studio,
    studioId: gallery.studioId,
    path: gallery.path,
    checksum: gallery.checksum,
    createdAt: gallery.createdAt,
    updatedAt: gallery.updatedAt,
    imageCount: gallery.images.length,
    images: gallery.images,
    performers: gallery.performers.map(p => p.performer),
    tags: gallery.tags.map(t => t.tag),
    studioObject: gallery.studioObject
  }));
  
  res.json({
    success: true,
    data: transformedGalleries,
    pagination: {
      page: parseInt(page),
      perPage: parseInt(perPage),
      total: total,
      totalPages: Math.ceil(total / parseInt(perPage))
    }
  });
}));

// GET /galleries/:id - Get specific gallery by ID
router.get('/galleries/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  const gallery = await prisma.stashGallery.findUnique({
    where: { id: id },
    include: {
      images: {
        select: {
          id: true,
          title: true,
          path: true,
          checksum: true
        }
      },
      performers: {
        include: {
          performer: {
            select: {
              id: true,
              name: true,
              image: true
            }
          }
        }
      },
      tags: {
        include: {
          tag: {
            select: {
              id: true,
              name: true
            }
          }
        }
      },
      studioObject: {
        select: {
          id: true,
          name: true,
          image: true
        }
      }
    }
  });
  
  if (!gallery) {
    return res.status(404).json({ 
      success: false,
      error: 'Gallery not found' 
    });
  }
  
  // Transform data
  const transformedGallery = {
    id: gallery.id,
    title: gallery.title,
    code: gallery.code,
    date: gallery.date,
    details: gallery.details,
    photographer: gallery.photographer,
    url: gallery.url,
    rating: gallery.rating,
    organized: gallery.organized,
    studio: gallery.studio,
    studioId: gallery.studioId,
    path: gallery.path,
    checksum: gallery.checksum,
    createdAt: gallery.createdAt,
    updatedAt: gallery.updatedAt,
    images: gallery.images,
    performers: gallery.performers.map(p => p.performer),
    tags: gallery.tags.map(t => t.tag),
    studioObject: gallery.studioObject
  };
  
  res.json({
    success: true,
    data: transformedGallery
  });
}));

// GET /images/random - Get a random image from all galleries
router.get('/images/random', asyncHandler(async (req, res) => {
  // Get a random image from all galleries
  const totalImages = await prisma.stashImage.count();
  
  if (totalImages === 0) {
    return res.status(404).json({ 
      success: false,
      error: 'No images found' 
    });
  }
  
  // Get a random offset
  const randomOffset = Math.floor(Math.random() * totalImages);
  
  const randomImage = await prisma.stashImage.findMany({
    skip: randomOffset,
    take: 1,
    include: {
      gallery: {
        select: {
          id: true,
          title: true,
          performers: {
            include: {
              performer: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          }
        }
      }
    }
  });
  
  if (randomImage.length === 0) {
    return res.status(404).json({ 
      success: false,
      error: 'No random image found' 
    });
  }
  
  const image = randomImage[0];
  
  res.json({
    success: true,
    data: {
      id: image.id,
      title: image.title,
      path: image.path,
      checksum: image.checksum,
      gallery: {
        id: image.gallery.id,
        title: image.gallery.title,
        performers: image.gallery.performers.map(p => p.performer)
      }
    }
  });
}));

// GET /images/slideshow - Stash random images endpoint for slideshow
router.get('/images/slideshow', asyncHandler(async (req, res) => {
  const { count = 10, includeGalleries = true, includeStandalone = true } = req.query;
  const requestedCount = Math.max(1, Math.min(parseInt(count), 100)); // Limit between 1 and 100
  
  // Build conditions based on what to include
  const conditions = [];
  
  if (includeGalleries === 'true' || includeGalleries === true) {
    // Include images from galleries
    conditions.push({ galleryId: { not: null } });
  }
  
  if (includeStandalone === 'true' || includeStandalone === true) {
    // Include standalone images
    conditions.push({ galleryId: null });
  }
  
  if (conditions.length === 0) {
    return res.status(400).json({ 
      error: 'Must include at least galleries or standalone images' 
    });
  }
  
  // Get total count of matching images
  const totalImages = await prisma.stashImage.count({
    where: {
      OR: conditions
    }
  });
  
  if (totalImages === 0) {
    return res.status(404).json({ 
      success: false,
      error: 'No images found' 
    });
  }
  
  // Get random images
  const images = [];
  const usedOffsets = new Set();
  
  // Try to get the requested number of unique random images
  let attempts = 0;
  const maxAttempts = Math.min(requestedCount * 3, 200); // Avoid infinite loops
  
  while (images.length < requestedCount && attempts < maxAttempts) {
    const randomOffset = Math.floor(Math.random() * totalImages);
    
    if (!usedOffsets.has(randomOffset)) {
      usedOffsets.add(randomOffset);
      
      const randomImages = await prisma.stashImage.findMany({
        where: {
          OR: conditions
        },
        skip: randomOffset,
        take: 1,
        include: {
          gallery: {
            select: {
              id: true,
              title: true,
              performers: {
                include: {
                  performer: {
                    select: {
                      id: true,
                      name: true
                    }
                  }
                }
              }
            }
          },
          performers: {
            include: {
              performer: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          },
          tags: {
            include: {
              tag: {
                select: {
                  id: true,
                  name: true
                }
              }
            }
          },
          studioObject: {
            select: {
              id: true,
              name: true
            }
          }
        }
      });
      
      if (randomImages.length > 0) {
        images.push(randomImages[0]);
      }
    }
    
    attempts++;
  }
  
  // Transform the data
  const transformedImages = images.map(image => ({
    id: image.id,
    title: image.title,
    code: image.code,
    path: image.path,
    checksum: image.checksum,
    photographer: image.photographer,
    studio: image.studio,
    rating: image.rating,
    date: image.date,
    details: image.details,
    gallery: image.gallery ? {
      id: image.gallery.id,
      title: image.gallery.title,
      performers: image.gallery.performers.map(p => p.performer)
    } : null,
    performers: image.performers.map(p => p.performer),
    tags: image.tags.map(t => t.tag),
    studioObject: image.studioObject
  }));
  
  res.json({
    success: true,
    data: transformedImages,
    meta: {
      requested: requestedCount,
      returned: images.length,
      totalAvailable: totalImages
    }
  });
}));

// GET /images - Stash standalone images endpoint
router.get('/images', asyncHandler(async (req, res) => {
  const { page = 1, perPage = 20, filter = '', sortBy = 'title', sortDirection = 'asc' } = req.query;
  
  const skip = (parseInt(page) - 1) * parseInt(perPage);
  const take = parseInt(perPage);
  
  // Build search filter for standalone images (not part of any gallery)
  const searchFilter = {
    galleryId: null, // Only standalone images
    ...(filter ? {
      OR: [
        { title: { contains: filter, mode: 'insensitive' } },
        { code: { contains: filter, mode: 'insensitive' } },
        { details: { contains: filter, mode: 'insensitive' } },
        { photographer: { contains: filter, mode: 'insensitive' } },
        { studio: { contains: filter, mode: 'insensitive' } }
      ]
    } : {})
  };
  
  // Build sort order
  const orderBy = {};
  orderBy[sortBy] = sortDirection.toLowerCase() === 'desc' ? 'desc' : 'asc';
  
  // Get total count
  const total = await prisma.stashImage.count({
    where: searchFilter
  });
  
  // Get standalone images with related data
  const images = await prisma.stashImage.findMany({
    where: searchFilter,
    include: {
      performers: {
        include: {
          performer: {
            select: {
              id: true,
              name: true,
              image: true
            }
          }
        }
      },
      tags: {
        include: {
          tag: {
            select: {
              id: true,
              name: true
            }
          }
        }
      },
      studioObject: {
        select: {
          id: true,
          name: true,
          image: true
        }
      }
    },
    skip: skip,
    take: take,
    orderBy: orderBy
  });
  
  // Transform the data
  const transformedImages = images.map(image => ({
    id: image.id,
    title: image.title,
    code: image.code,
    date: image.date,
    details: image.details,
    photographer: image.photographer,
    url: image.url,
    rating: image.rating,
    organized: image.organized,
    studio: image.studio,
    path: image.path,
    checksum: image.checksum,
    fileModTime: image.fileModTime,
    performers: image.performers.map(p => p.performer),
    tags: image.tags.map(t => t.tag),
    studioObject: image.studioObject
  }));
  
  res.json({
    success: true,
    data: transformedImages,
    pagination: {
      page: parseInt(page),
      perPage: parseInt(perPage),
      total: total,
      totalPages: Math.ceil(total / parseInt(perPage))
    }
  });
}));

// GET /images/next-untagged - Get next image that hasn't been tagged
router.get('/images/next-untagged', asyncHandler(async (req, res) => {
  console.log('📸 Getting next untagged image...');
  
  // First, try to get an image from the same folder as the last processed one
  const lastProcessedImage = await prisma.stashImage.findFirst({
    where: {
      galleryId: null,
      tagged: true
    },
    orderBy: {
      updatedAt: 'desc' // Most recently tagged
    },
    select: {
      path: true
    }
  });
  
  let image = null;
  
  if (lastProcessedImage && lastProcessedImage.path) {
    // Extract folder path (everything before the last slash/backslash)
    const folderPath = lastProcessedImage.path.replace(/[\\/][^\\/]+$/, '');
    console.log(`📁 Last processed folder: ${folderPath}`);
    
    // Try to find an untagged image in the same folder
    image = await prisma.stashImage.findFirst({
      where: {
        galleryId: null,
        tagged: false,
        path: {
          startsWith: folderPath
        }
      },
      include: {
        performers: {
          include: {
            performer: true
          }
        },
        tags: {
          include: {
            tag: true
          }
        },
        studioObject: true,
        gallery: true
      },
      orderBy: {
        path: 'asc' // Alphabetical within folder
      }
    });
    
    if (image) {
      console.log(`📸 Found untagged image in same folder: ${image.id}`);
    }
  }
  
  // If no image found in same folder, get the oldest untagged image from any folder
  if (!image) {
    image = await prisma.stashImage.findFirst({
      where: {
        galleryId: null,
        tagged: false
      },
      include: {
        performers: {
          include: {
            performer: true
          }
        },
        tags: {
          include: {
            tag: true
          }
        },
        studioObject: true,
        gallery: true
      },
      orderBy: [
        { path: 'asc' }, // Group by folder (path prefix)
        { createdAt: 'asc' } // Then oldest first
      ]
    });
    
    if (image) {
      console.log(`📸 Found untagged image from new folder: ${image.id}`);
    }
  }
  
  if (!image) {
    return res.json({
      success: true,
      data: null,
      message: 'No untagged images found'
    });
  }
  
  const transformedImage = {
    id: image.id,
    title: image.title,
    code: image.code,
    date: image.date,
    details: image.details,
    photographer: image.photographer,
    url: image.url,
    rating: image.rating,
    organized: image.organized,
    studio: image.studio,
    studioId: image.studioId,
    path: image.path,
    checksum: image.checksum,
    fileModTime: image.fileModTime,
    tagged: image.tagged,
    performers: image.performers.map(p => p.performer),
    tags: image.tags.map(t => t.tag),
    studioObject: image.studioObject,
    gallery: image.gallery
  };
  
  console.log(`📸 Returning image: ${image.id} from ${image.path}`);
  
  res.json({
    success: true,
    data: transformedImage
  });
}));

// PUT /images/:id/tagged - Mark image as tagged
router.put('/images/:id/tagged', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { tagged = true } = req.body;
  
  console.log(`📸 Marking image ${id} as ${tagged ? 'tagged' : 'untagged'}...`);
  
  const image = await prisma.stashImage.update({
    where: { id },
    data: { tagged }
  });
  
  res.json({
    success: true,
    data: image
  });
}));

// PUT /images/:id/tags - Update image tags
router.put('/images/:id/tags', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { tagIds } = req.body;
  
  console.log(`📸 Updating tags for image ${id}...`, tagIds);
  
  // Delete existing tags in local DB
  await prisma.stashImageTag.deleteMany({
    where: { imageId: id }
  });
  
  // Add new tags in local DB
  if (tagIds && tagIds.length > 0) {
    await prisma.stashImageTag.createMany({
      data: tagIds.map(tagId => ({
        imageId: id,
        tagId
      }))
    });
  }
  
  // Sync to Stash
  try {
    if (!stashSyncService && !stashSyncServiceOptimized) {
      await initializeStashSyncService();
    }
    
    const syncService = getActiveSyncService();
    if (syncService) {
      await syncService.ensureConfigLoaded();
      
      // Verify which tags exist in Stash before syncing
      let validTagIds = tagIds || [];
      if (validTagIds.length > 0) {
        const existingTags = await prisma.stashTag.findMany({
          where: { id: { in: validTagIds } },
          select: { id: true }
        });
        
        const existingTagIds = existingTags.map(t => t.id);
        const missingTagIds = validTagIds.filter(id => !existingTagIds.includes(id));
        
        if (missingTagIds.length > 0) {
          console.warn(`   - ⚠️ Warning: ${missingTagIds.length} tag(s) don't exist in Stash: ${missingTagIds.join(', ')}`);
          console.warn(`   - Syncing only valid tags to Stash`);
          validTagIds = existingTagIds;
        }
      }
      
      const updateMutation = `
        mutation ImageUpdate($input: ImageUpdateInput!) {
          imageUpdate(input: $input) {
            id
          }
        }
      `;
      
      const variables = {
        input: {
          id: id,
          tag_ids: validTagIds
        }
      };
      
      console.log(`   - Syncing ${validTagIds.length} valid tag(s) to Stash...`);
      await syncService.makeGraphQLRequest(updateMutation, variables);
      console.log(`   - ✅ Tags synced to Stash`);
    }
  } catch (error) {
    console.error(`   - ⚠️ Failed to sync tags to Stash:`, error.message);
    // Continue anyway - local DB is updated
  }
  
  // Fetch updated image with tags
  const image = await prisma.stashImage.findUnique({
    where: { id },
    include: {
      tags: {
        include: {
          tag: true
        }
      }
    }
  });
  
  res.json({
    success: true,
    data: {
      id: image.id,
      tags: image.tags.map(t => t.tag)
    }
  });
}));

// PUT /images/:id/performers - Update image performers
router.put('/images/:id/performers', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { performerIds } = req.body;
  
  console.log(`📸 Updating performers for image ${id}...`, performerIds);
  
  // Delete existing performers in local DB
  await prisma.stashImagePerformer.deleteMany({
    where: { imageId: id }
  });
  
  // Add new performers in local DB
  if (performerIds && performerIds.length > 0) {
    await prisma.stashImagePerformer.createMany({
      data: performerIds.map(performerId => ({
        imageId: id,
        performerId
      }))
    });
  }
  
  // Sync to Stash
  try {
    if (!stashSyncService && !stashSyncServiceOptimized) {
      await initializeStashSyncService();
    }
    
    const syncService = getActiveSyncService();
    if (syncService) {
      await syncService.ensureConfigLoaded();
      
      // Verify which performers exist in Stash before syncing
      let validPerformerIds = performerIds || [];
      if (validPerformerIds.length > 0) {
        const existingPerformers = await prisma.stashPerformer.findMany({
          where: { id: { in: validPerformerIds } },
          select: { id: true }
        });
        
        const existingPerformerIds = existingPerformers.map(p => p.id);
        const missingPerformerIds = validPerformerIds.filter(id => !existingPerformerIds.includes(id));
        
        if (missingPerformerIds.length > 0) {
          console.warn(`   - ⚠️ Warning: ${missingPerformerIds.length} performer(s) don't exist in Stash: ${missingPerformerIds.join(', ')}`);
          console.warn(`   - Syncing only valid performers to Stash`);
          validPerformerIds = existingPerformerIds;
        }
      }
      
      const updateMutation = `
        mutation ImageUpdate($input: ImageUpdateInput!) {
          imageUpdate(input: $input) {
            id
          }
        }
      `;
      
      const variables = {
        input: {
          id: id,
          performer_ids: validPerformerIds
        }
      };
      
      console.log(`   - Syncing ${validPerformerIds.length} valid performer(s) to Stash...`);
      await syncService.makeGraphQLRequest(updateMutation, variables);
      console.log(`   - ✅ Performers synced to Stash`);
    }
  } catch (error) {
    console.error(`   - ⚠️ Failed to sync performers to Stash:`, error.message);
    // Continue anyway - local DB is updated
  }
  
  // Fetch updated image with performers
  const image = await prisma.stashImage.findUnique({
    where: { id },
    include: {
      performers: {
        include: {
          performer: true
        }
      }
    }
  });
  
  res.json({
    success: true,
    data: {
      id: image.id,
      performers: image.performers.map(p => p.performer)
    }
  });
}));

// PUT /images/:id/studio - Update image studio
router.put('/images/:id/studio', asyncHandler(async (req, res) => {
  const { id } = req.params;
  const { studioId } = req.body;
  
  console.log(`📸 Updating studio for image ${id}...`, studioId);
  
  // Update studio in local DB
  const image = await prisma.stashImage.update({
    where: { id },
    data: { 
      studioId: studioId || null,
      studio: studioId || null
    },
    include: {
      studioObject: true
    }
  });
  
  // Sync to Stash
  try {
    if (!stashSyncService && !stashSyncServiceOptimized) {
      await initializeStashSyncService();
    }
    
    const syncService = getActiveSyncService();
    if (syncService) {
      await syncService.ensureConfigLoaded();
      
      // Verify studio exists in Stash before syncing
      let validStudioId = studioId;
      if (validStudioId) {
        const existingStudio = await prisma.stashStudio.findUnique({
          where: { id: validStudioId },
          select: { id: true }
        });
        
        if (!existingStudio) {
          console.warn(`   - ⚠️ Warning: Studio ${validStudioId} doesn't exist in Stash`);
          console.warn(`   - Skipping Stash sync for studio`);
          validStudioId = null;
        }
      }
      
      const updateMutation = `
        mutation ImageUpdate($input: ImageUpdateInput!) {
          imageUpdate(input: $input) {
            id
          }
        }
      `;
      
      const variables = {
        input: {
          id: id,
          studio_id: validStudioId || null
        }
      };
      
      console.log(`   - Syncing studio to Stash...`);
      await syncService.makeGraphQLRequest(updateMutation, variables);
      console.log(`   - ✅ Studio synced to Stash`);
    }
  } catch (error) {
    console.error(`   - ⚠️ Failed to sync studio to Stash:`, error.message);
    // Continue anyway - local DB is updated
  }
  
  res.json({
    success: true,
    data: {
      id: image.id,
      studioId: image.studioId,
      studioObject: image.studioObject
    }
  });
}));

// GET /search - Stash search endpoint
router.get('/search', asyncHandler(async (req, res) => {
  const { query, types = 'scene' } = req.query;
  
  if (!query) {
    return res.status(400).json({ error: 'Query parameter is required' });
  }
  
  const searchTypes = types.split(',').map(t => t.trim());
  const results = {};
  
  // Search scenes
  if (searchTypes.includes('scene')) {
    const scenes = await prisma.stashScene.findMany({
      where: {
        OR: [
          { title: { contains: query } },
          { details: { contains: query } },
          { studio: { contains: query } },
          { code: { contains: query } },
          { director: { contains: query } },
          { synopsis: { contains: query } }
        ]
      },
      include: {
        performers: {
          include: {
            performer: {
              select: {
                id: true,
                name: true
              }
            }
          }
        },
        tags: {
          include: {
            tag: {
              select: {
                id: true,
                name: true
              }
            }
          }
        },
        studioObject: true
      },
      take: 20,
      orderBy: { createdAt: 'desc' }
    });
    
    results.scenes = scenes.map(scene => ({
      id: scene.id,
      title: scene.title,
      details: scene.details,
      url: scene.url,
      date: scene.date,
      rating: scene.rating,
      duration: scene.duration,
      studio: scene.studioObject ? { 
        id: scene.studioObject.id, 
        name: scene.studioObject.name,
        url: scene.studioObject.url,
        image: scene.studioObject.image
      } : scene.studio ? { name: scene.studio } : null,
      performers: scene.performers.map(sp => sp.performer),
      tags: scene.tags.map(st => st.tag)
    }));
  }
  
  // Search performers
  if (searchTypes.includes('performer')) {
    const performers = await prisma.stashPerformer.findMany({
      where: {
        OR: [
          { name: { contains: query } },
          { alias: { contains: query } },
          { disambiguation: { contains: query } }
        ]
      },
      include: {
        scenes: {
          select: {
            sceneId: true
          }
        }
      },
      take: 20,
      orderBy: { name: 'asc' }
    });
    
    results.performers = performers.map(performer => ({
      id: performer.id,
      name: performer.name,
      disambiguation: performer.disambiguation,
      alias: performer.alias,
      favorite: performer.favorite,
      birthdate: performer.birthdate,
      image: performer.image,
      scene_count: performer.scenes.length
    }));
  }
  
  // Search studios
  if (searchTypes.includes('studio')) {
    const studios = await prisma.stashStudio.findMany({
      where: {
        name: { contains: query }
      },
      include: {
        scenes: {
          select: {
            id: true
          }
        }
      },
      take: 20,
      orderBy: { name: 'asc' }
    });
    
    results.studios = studios.map(studio => ({
      id: studio.id,
      name: studio.name,
      url: studio.url,
      image: studio.image,
      scene_count: studio.scenes.length
    }));
  }
  
  // Search tags
  if (searchTypes.includes('tag')) {
    const tags = await prisma.stashTag.findMany({
      where: {
        OR: [
          { name: { contains: query } },
          { description: { contains: query } }
        ]
      },
      include: {
        scenes: {
          select: {
            sceneId: true
          }
        }
      },
      take: 20,
      orderBy: { name: 'asc' }
    });
    
    results.tags = tags.map(tag => ({
      id: tag.id,
      name: tag.name,
      description: tag.description,
      image: tag.image,
      scene_count: tag.scenes.length
    }));
  }
  
  res.json({
    success: true,
    query: query,
    results: results
  });
}));

// Stash sync endpoint
router.post('/sync', asyncHandler(async (req, res) => {
  if (!stashSyncService || !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }
  
  const activeSyncService = getActiveSyncService();
  if (!activeSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured',
      message: 'Please configure Stash URL in settings'
    });
  }
  
  // Check if background sync is in progress
  if (stashBackgroundSync && stashBackgroundSync.syncInProgress) {
    return res.status(409).json({
      error: 'Sync already in progress',
      message: 'Background Stash sync is currently running. Please wait for it to complete.'
    });
  }
  
  console.log(`Starting manual Stash full sync (${SYNC_SERVICE_TYPE})...`);
  const startTime = Date.now();
  
  // Use optimized sync if available, fallback to legacy
  const results = SYNC_SERVICE_TYPE === 'optimized' && activeSyncService.fullSyncOptimized
    ? await activeSyncService.fullSyncOptimized()
    : await activeSyncService.fullSync();
  
  const duration = (Date.now() - startTime) / 1000;
  console.log(`Manual Stash sync (${SYNC_SERVICE_TYPE}) completed in ${duration}s`);
  
  res.json({
    success: true,
    message: `Stash sync (${SYNC_SERVICE_TYPE}) completed successfully in ${duration}s`,
    syncType: SYNC_SERVICE_TYPE,
    duration: duration,
    results: results,
    performanceImprovement: results?.performanceImprovement || null
  });
}));

// Sync configuration endpoint
router.get('/sync/config', asyncHandler(async (req, res) => {
  res.json({
    success: true,
    syncType: SYNC_SERVICE_TYPE,
    availableTypes: ['legacy', 'optimized'],
    services: {
      legacy: !!stashSyncService,
      optimized: !!stashSyncServiceOptimized
    },
    configuration: {
      optimizedPageSize: stashSyncServiceOptimized?.pageSize || 500,
      legacyPageSize: 250,
      memoryCache: SYNC_SERVICE_TYPE === 'optimized' ? 'enabled' : 'disabled',
      parallelSync: SYNC_SERVICE_TYPE === 'optimized' ? 'enabled' : 'disabled',
      batchTransactions: SYNC_SERVICE_TYPE === 'optimized' ? 'enabled' : 'disabled'
    }
  });
}));

// Sync benchmark endpoint
router.post('/sync/benchmark', asyncHandler(async (req, res) => {
  if (!stashSyncService || !stashSyncServiceOptimized) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService || !stashSyncServiceOptimized) {
    return res.status(400).json({ 
      error: 'Stash sync services not configured',
      message: 'Please configure Stash URL in settings'
    });
  }
  
  const { testType = 'tags', pageCount = 2 } = req.body;
  
  console.log(`Starting sync performance benchmark (${testType}, ${pageCount} pages)...`);
  
  // Test legacy sync
  console.log('🐌 Testing legacy sync performance...');
  const legacyStart = Date.now();
  let legacyCount = 0;
  
  for (let page = 1; page <= pageCount; page++) {
    let result;
    switch (testType) {
      case 'tags':
        result = await stashSyncService.syncTags(page, 100); // Smaller page size for testing
        legacyCount += result.tags.length;
        break;
      case 'studios':
        result = await stashSyncService.syncStudios(page, 100);
        legacyCount += result.studios.length;
        break;
      case 'performers':
        result = await stashSyncService.syncPerformers(page, 100);
        legacyCount += result.performers.length;
        break;
      default:
        throw new Error(`Unsupported test type: ${testType}`);
    }
  }
  
  const legacyTime = Date.now() - legacyStart;
  
  // Test optimized sync
  console.log('🚀 Testing optimized sync performance...');
  const optimizedStart = Date.now();
  let optimizedCount = 0;
  
  for (let page = 1; page <= pageCount; page++) {
    let result;
    switch (testType) {
      case 'tags':
        result = await stashSyncServiceOptimized.syncTagsOptimized(page);
        optimizedCount += result.tags.length;
        break;
      case 'studios':
        result = await stashSyncServiceOptimized.syncStudiosOptimized(page);
        optimizedCount += result.studios.length;
        break;
      case 'performers':
        result = await stashSyncServiceOptimized.syncPerformersOptimized(page);
        optimizedCount += result.performers.length;
        break;
      default:
        throw new Error(`Unsupported test type: ${testType}`);
    }
  }
  
  const optimizedTime = Date.now() - optimizedStart;
  
  // Calculate performance improvement
  const speedup = (legacyTime / optimizedTime).toFixed(2);
  const timeSaved = legacyTime - optimizedTime;
  const timeSavedPercent = ((timeSaved / legacyTime) * 100).toFixed(1);
  
  console.log(`✅ Benchmark completed - ${speedup}x speedup achieved`);
  
  res.json({
    success: true,
    benchmark: {
      testType,
      pageCount,
      legacy: {
        timeMs: legacyTime,
        count: legacyCount,
        itemsPerSecond: (legacyCount / (legacyTime / 1000)).toFixed(2)
      },
      optimized: {
        timeMs: optimizedTime,
        count: optimizedCount,
        itemsPerSecond: (optimizedCount / (optimizedTime / 1000)).toFixed(2)
      },
      improvement: {
        speedupMultiplier: parseFloat(speedup),
        timeSavedMs: timeSaved,
        timeSavedPercent: parseFloat(timeSavedPercent),
        summary: `${speedup}x faster (${timeSavedPercent}% time saved)`
      }
    }
  });
}));

// Sync scenes endpoint
router.post('/sync/scenes', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured'
    });
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash scenes sync (page ${page})...`);
  
  const results = await stashSyncService.syncScenes(parseInt(page), parseInt(perPage));
  
  res.json({
    success: true,
    message: `Synced ${results.scenes.length} scenes from page ${page}`,
    results: {
      synced: results.scenes.length,
      hasMore: results.hasMore,
      totalCount: results.totalCount
    }
  });
}));

// Sync performers endpoint
router.post('/sync/performers', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured'
    });
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash performers sync (page ${page})...`);
  
  const results = await stashSyncService.syncPerformers(parseInt(page), parseInt(perPage));
  
  res.json({
    success: true,
    message: `Synced ${results.performers.length} performers from page ${page}`,
    results: {
      synced: results.performers.length,
      hasMore: results.hasMore,
      totalCount: results.totalCount
    }
  });
}));

// Sync studios endpoint
router.post('/sync/studios', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured'
    });
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash studios sync (page ${page})...`);
  
  const results = await stashSyncService.syncStudios(parseInt(page), parseInt(perPage));
  
  res.json({
    success: true,
    message: `Synced ${results.studios.length} studios from page ${page}`,
    results: {
      synced: results.studios.length,
      hasMore: results.hasMore,
      totalCount: results.totalCount
    }
  });
}));

// Sync tags endpoint
router.post('/sync/tags', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured'
    });
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash tags sync (page ${page})...`);
  
  const results = await stashSyncService.syncTags(parseInt(page), parseInt(perPage));
  
  res.json({
    success: true,
    message: `Synced ${results.tags.length} tags from page ${page}`,
    results: {
      synced: results.tags.length,
      hasMore: results.hasMore,
      totalCount: results.totalCount
    }
  });
}));

// Sync galleries endpoint
router.post('/sync/galleries', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured'
    });
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash galleries sync (page ${page})...`);
  
  const results = await stashSyncService.syncGalleries(parseInt(page), parseInt(perPage));
  
  res.json({
    success: true,
    message: `Synced ${results.galleries.length} galleries from page ${page}`,
    results: {
      synced: results.galleries.length,
      hasMore: results.hasMore,
      totalCount: results.totalCount
    }
  });
}));

// Sync groups/movies endpoint
router.post('/sync/groups', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return sendBadRequest(res, 'Stash sync service not configured');
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash groups sync (page ${page})...`);
  
  const results = await stashSyncService.syncGroups(parseInt(page), parseInt(perPage));
  
  sendSuccess(res, {
    synced: results.groups.length,
    hasMore: results.hasMore,
    totalCount: results.totalCount
  }, `Synced ${results.groups.length} groups from page ${page}`);
}));

// Sync images endpoint
router.post('/sync/images', asyncHandler(async (req, res) => {
  if (!stashSyncService) {
    await initializeStashSyncService();
  }
  
  if (!stashSyncService) {
    return res.status(400).json({ 
      error: 'Stash sync service not configured'
    });
  }
  
  const { page = 1, perPage = 100 } = req.body;
  console.log(`Starting Stash standalone images sync (page ${page})...`);
  
  const results = await stashSyncService.syncAllImages(parseInt(page), parseInt(perPage));
  
  res.json({
    success: true,
    message: `Synced ${results.images.length} standalone images from page ${page}`,
    results: {
      synced: results.images.length,
      hasMore: results.hasMore,
      total: results.total,
      page: results.page
    }
  });
}));

// Get Stash sync status
router.get('/sync/status', asyncHandler(async (req, res) => {
  const backgroundSyncStatus = stashBackgroundSync ? stashBackgroundSync.getSyncStatus() : null;
  
  res.json({
    backgroundSync: backgroundSyncStatus,
    serviceInitialized: !!stashSyncService,
    configuration: {
      stashUrlConfigured: !!(await prisma.settings.findFirst())?.stashUrl,
      stashApiKeyConfigured: !!(await prisma.settings.findFirst())?.stashApiKey
    }
  });
}));

// Get background sync status
router.get('/background-sync-status', asyncHandler(async (req, res) => {
  const status = stashBackgroundSync.getSyncStatus();
  res.json(status);
}));

// Start background sync
router.post('/background-sync/start', asyncHandler(async (req, res) => {
  await stashBackgroundSync.start();
  res.json({ message: 'Stash background sync service started successfully' });
}));

// Stop background sync
router.post('/background-sync/stop', asyncHandler(async (req, res) => {
  await stashBackgroundSync.stop();
  res.json({ message: 'Stash background sync service stopped successfully' });
}));

// Force background sync now
router.post('/background-sync/force-now', asyncHandler(async (req, res) => {
  const result = await stashBackgroundSync.forceSyncNow();
  res.json({ message: 'Stash background sync completed', result });
}));

// Comprehensive cleanup: Remove orphaned entities
router.post('/cleanup/orphaned-entities', asyncHandler(async (req, res) => {
  try {
    // Ensure sync service is initialized
    if (!stashSyncService && !stashSyncServiceOptimized) {
      console.log('⚠️ Stash sync services not initialized, initializing now...');
      await initializeStashSyncService();
    }

    const activeSyncService = getActiveSyncService();
    if (!activeSyncService) {
      return sendServerError(res, 'Stash sync service not available');
    }

    console.log(`🧹 Starting comprehensive cleanup via ${SYNC_SERVICE_TYPE} sync service...`);
    
    let cleanupResults;
    if (SYNC_SERVICE_TYPE === 'optimized') {
      cleanupResults = await activeSyncService.cleanupOrphanedEntitiesOptimized(true);
    } else {
      cleanupResults = await activeSyncService.cleanupOrphanedEntities(true);
    }

    const totalCleaned = Object.values(cleanupResults).reduce((sum, count) => sum + count, 0);
    
    sendSuccess(res, {
      message: `Comprehensive cleanup completed using ${SYNC_SERVICE_TYPE} service`,
      totalEntitiesRemoved: totalCleaned,
      details: cleanupResults,
      serviceType: SYNC_SERVICE_TYPE
    });

  } catch (error) {
    logError('Error during comprehensive cleanup:', error);
    sendServerError(res, `Comprehensive cleanup failed: ${error.message}`);
  }
}));

// Test cleanup (dry run) - Check what would be cleaned up without doing it
router.post('/cleanup/test', asyncHandler(async (req, res) => {
  try {
    // Ensure sync service is initialized
    if (!stashSyncService && !stashSyncServiceOptimized) {
      console.log('⚠️ Stash sync services not initialized, initializing now...');
      await initializeStashSyncService();
    }

    const activeSyncService = getActiveSyncService();
    if (!activeSyncService) {
      return sendServerError(res, 'Stash sync service not available');
    }

    console.log(`🔍 Testing cleanup to see what would be removed (dry run)...`);
    
    // Run cleanup with enableCleanup=false to see what would be cleaned
    let cleanupResults;
    if (SYNC_SERVICE_TYPE === 'optimized') {
      cleanupResults = await activeSyncService.cleanupOrphanedEntitiesOptimized(false);
    } else {
      cleanupResults = await activeSyncService.cleanupOrphanedEntities(false);
    }

    sendSuccess(res, {
      message: `Cleanup test completed using ${SYNC_SERVICE_TYPE} service (no entities were actually removed)`,
      wouldBeRemoved: cleanupResults,
      serviceType: SYNC_SERVICE_TYPE,
      dryRun: true
    });

  } catch (error) {
    logError('Error during cleanup test:', error);
    sendServerError(res, `Cleanup test failed: ${error.message}`);
  }
}));

// Get tags that are used on clips
router.get('/clips/tags', asyncHandler(async (req, res) => {
  console.log('🏷️ Getting tags used on clips...');
  
  // Get all unique tags that are associated with clips
  const clipTags = await prisma.stashClipTag.findMany({
    include: {
      tag: {
        select: {
          id: true,
          name: true,
          favorite: true
        }
      }
    },
    distinct: ['tagId']
  });

  // Transform to just the tag data with clip count
  const tags = await Promise.all(
    clipTags.map(async (clipTag) => {
      // Count how many clips use this tag
      const clipCount = await prisma.stashClipTag.count({
        where: { tagId: clipTag.tagId }
      });
      
      return {
        ...clipTag.tag,
        clip_count: clipCount
      };
    })
  );

  // Sort by clip count descending
  tags.sort((a, b) => b.clip_count - a.clip_count);

  console.log(`🏷️ Found ${tags.length} tags used on clips`);
  
  res.json({
    success: true,
    data: tags
  });
}));

// Get clips with pagination and filtering


// GET /clips/:id/tags - Get tags for a specific clip
router.get('/clips/:id/tags', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  
  console.log('🏷️ GET /clips/:id/tags - Looking for clip:', {
    rawId: req.params.id,
    parsedId: clipId,
    isNaN: isNaN(clipId)
  });
  
  if (isNaN(clipId)) {
    return sendBadRequest(res, 'Invalid clip ID');
  }
  
  const clip = await prisma.stashClip.findUnique({
    where: { id: clipId },
    include: {
      tags: {
        include: {
          tag: {
            include: {
              parentTags: {
                include: {
                  parentTag: {
                    select: {
                      id: true,
                      name: true
                    }
                  }
                }
              },
              childTags: {
                include: {
                  childTag: {
                    select: {
                      id: true,
                      name: true
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  });
  
  console.log('🔍 Clip lookup result:', {
    clipId: clipId,
    found: !!clip,
    clipDbId: clip?.id,
    tagsCount: clip?.tags?.length || 0,
    tags: clip?.tags?.map(ct => ({ 
      clipTagId: ct.id,
      tagId: ct.tagId, 
      tagName: ct.tag?.name 
    })) || []
  });
  
  if (!clip) {
    return sendNotFound(res, 'Clip not found');
  }
  
  console.log(`🏷️ Returning ${clip.tags.length} tags for clip ${clipId}`);
  
  res.json({
    clipId: clip.id,
    tags: clip.tags
  });
}));

// POST /clips/:id/tags - Add tags to a clip
router.post('/clips/:id/tags', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  const { tagIds } = req.body;
  
  console.log(`🏷️ POST /clips/:id/tags - Request details:`, {
    clipId,
    tagIds,
    tagIdsType: typeof tagIds,
    tagIdsIsArray: Array.isArray(tagIds),
    bodyKeys: Object.keys(req.body)
  });
  
  if (isNaN(clipId)) {
    return sendBadRequest(res, 'Invalid clip ID');
  }
  
  if (!Array.isArray(tagIds) || tagIds.length === 0) {
    return sendBadRequest(res, 'tagIds must be a non-empty array');
  }
  
  // Verify clip exists, if not try to create it from scene data
  let clip = await prisma.stashClip.findUnique({
    where: { id: clipId }
  });
  
  if (!clip) {
    console.log(`⚠️ Clip ${clipId} not found, attempting to create from scene data...`);
    
    // Try to find the clip's scene and clip data to create it
    // This might happen when clips are generated on-the-fly
    // For now, we'll return a 404 but log that we should create it
    // In a future update, we could auto-create the clip here
    return sendNotFound(res, 'Clip not found. Please ensure the clip has been generated and synced.');
  }
  
  console.log(`🔍 Clip found: ${clipId}, verifying tags exist:`, tagIds);
  
  // Verify all tags exist
  const tags = await prisma.stashTag.findMany({
    where: { id: { in: tagIds } }
  });
  
  console.log(`🔍 Tags verification:`, {
    requestedTags: tagIds,
    foundTags: tags.map(t => ({ id: t.id, name: t.name })),
    requestedCount: tagIds.length,
    foundCount: tags.length
  });
  
  if (tags.length !== tagIds.length) {
    return sendBadRequest(res, 'One or more tag IDs are invalid', {
      requestedTags: tagIds,
      foundTags: tags.map(t => t.id),
      missingTags: tagIds.filter(id => !tags.find(t => t.id === id))
    });
  }
  
  // Create clip-tag associations (skip duplicates)
  const createdTags = [];
  for (const tagId of tagIds) {
    const existing = await prisma.stashClipTag.findUnique({
      where: {
        clipId_tagId: {
          clipId: clipId,
          tagId: tagId
        }
      }
    });
    
    console.log(`🔍 Checking if tag ${tagId} already exists on clip:`, {
      clipId,
      tagId,
      exists: !!existing
    });
    
    if (!existing) {
      const created = await prisma.stashClipTag.create({
        data: {
          clipId: clipId,
          tagId: tagId
        },
        include: {
          tag: true
        }
      });
      console.log(`✅ Created clip-tag relationship:`, {
        clipId: created.clipId,
        tagId: created.tagId,
        tagName: created.tag?.name
      });
      createdTags.push(created);
    } else {
      console.log(`⏭️ Skipping duplicate tag ${tagId} on clip ${clipId}`);
    }
  }
  
  console.log(`✅ Added ${createdTags.length} tags to clip ${clipId}`);
  
  // Verify the tags were actually added by fetching them back
  const verifyClip = await prisma.stashClip.findUnique({
    where: { id: clipId },
    include: {
      tags: {
        include: {
          tag: true
        }
      }
    }
  });
  
  console.log(`🔍 Post-save verification - Clip ${clipId} now has ${verifyClip.tags.length} tags:`, 
    verifyClip.tags.map(ct => ({ tagId: ct.tagId, tagName: ct.tag?.name }))
  );
  
  res.json({
    message: `Added ${createdTags.length} tag(s) to clip`,
    clipId: clipId,
    addedTags: createdTags,
    totalTags: verifyClip.tags.length
  });
}));

// DELETE /clips/:id/tags/:tagId - Remove a tag from a clip
router.delete('/clips/:id/tags/:tagId', asyncHandler(async (req, res) => {
  const clipId = parseInt(req.params.id);
  const { tagId } = req.params;
  
  if (isNaN(clipId)) {
    return sendBadRequest(res, 'Invalid clip ID');
  }
  
  if (!tagId) {
    return sendBadRequest(res, 'Tag ID is required');
  }
  
  // Check if association exists
  const clipTag = await prisma.stashClipTag.findUnique({
    where: {
      clipId_tagId: {
        clipId: clipId,
        tagId: tagId
      }
    }
  });
  
  if (!clipTag) {
    return sendNotFound(res, 'Tag not associated with this clip');
  }
  
  // Delete the association
  await prisma.stashClipTag.delete({
    where: {
      clipId_tagId: {
        clipId: clipId,
        tagId: tagId
      }
    }
  });
  
  console.log(`✅ Removed tag ${tagId} from clip ${clipId}`);
  
  res.json({
    message: 'Tag removed from clip successfully',
    clipId: clipId,
    tagId: tagId
  });
}));

// GET /api/stash/gevi-image-proxy - Proxy GEVI images to avoid CORS issues
router.get('/gevi-image-proxy', asyncHandler(async (req, res) => {
  const { url } = req.query;

  if (!url) {
    return sendBadRequest(res, 'Image URL is required');
  }

  // Validate it's a GEVI URL
  if (!url.startsWith('https://gayeroticvideoindex.com/')) {
    return sendBadRequest(res, 'Only GEVI images are allowed');
  }

  try {
    const axios = require('axios');
    const response = await axios.get(url, {
      responseType: 'stream',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': 'https://gayeroticvideoindex.com/'
      }
    });

    // Set appropriate headers
    res.set({
      'Content-Type': response.headers['content-type'] || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400' // Cache for 24 hours
    });

    // Pipe the image data
    response.data.pipe(res);
  } catch (error) {
    console.error('❌ Error proxying GEVI image:', error.message);
    return sendServerError(res, 'Failed to proxy image');
  }
}));

// GET /api/stash/external-image-proxy - Proxy external scraper images to avoid CORS issues
router.get('/external-image-proxy', asyncHandler(async (req, res) => {
  const { url } = req.query;

  if (!url) {
    return sendBadRequest(res, 'Image URL is required');
  }

  // Validate it's an HTTP(S) URL
  if (!url.startsWith('http://') && !url.startsWith('https://')) {
    return sendBadRequest(res, 'Invalid image URL');
  }

  try {
    const axios = require('axios');
    const parsedUrl = new URL(url);
    
    const response = await axios.get(url, {
      responseType: 'stream',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Referer': `${parsedUrl.protocol}//${parsedUrl.hostname}/`
      }
    });

    // Set appropriate headers
    res.set({
      'Content-Type': response.headers['content-type'] || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400' // Cache for 24 hours
    });

    // Pipe the image data
    response.data.pipe(res);
  } catch (error) {
    console.error('❌ Error proxying external image:', error.message);
    return sendServerError(res, 'Failed to proxy image');
  }
}));

// POST /api/stash/scenes/merge - Merge multiple scenes into one
router.post('/scenes/merge', asyncHandler(async (req, res) => {
  const { primarySceneId, mergeSceneIds, mergedData } = req.body;

  if (!primarySceneId || !mergeSceneIds || mergeSceneIds.length === 0) {
    return sendBadRequest(res, 'Primary scene ID and merge scene IDs are required');
  }

  if (!mergedData.keepFileFromSceneId) {
    return sendBadRequest(res, 'keepFileFromSceneId is required to determine which file to keep');
  }

  console.log(`🔀 Merging ${mergeSceneIds.length} scenes into scene ${primarySceneId}`);
  console.log(`📁 Keeping file from scene ${mergedData.keepFileFromSceneId}`);

  try {
    const allSceneIds = [primarySceneId, ...mergeSceneIds];

    // Fetch all scenes to merge with pivot data
    const scenes = await prisma.stashScene.findMany({
      where: { id: { in: allSceneIds } },
      include: {
        studioObject: true,
        performers: {
          include: {
            performer: true,
            tags: {
              include: {
                tag: true
              }
            }
          }
        },
        tags: {
          include: {
            tag: true
          }
        },
        groups: {
          include: {
            group: true
          }
        }
      }
    });

    if (scenes.length !== allSceneIds.length) {
      return sendBadRequest(res, 'One or more scenes not found');
    }

    const primaryScene = scenes.find(s => s.id === primarySceneId);
    const mergeScenes = scenes.filter(s => s.id !== primarySceneId);
    const keepFileScene = scenes.find(s => s.id === mergedData.keepFileFromSceneId);

    if (!keepFileScene) {
      return sendBadRequest(res, 'Scene with file to keep not found');
    }

    // Collect all unique performers from all scenes with their pivot data
    const performerDataMap = new Map(); // Map<performerId, { notes, tagIds }>
    
    scenes.forEach(scene => {
      scene.performers.forEach(sp => {
        const performerId = sp.performerId;
        
        if (!performerDataMap.has(performerId)) {
          // First time seeing this performer, initialize with their data
          const tagIds = new Set(sp.tags.map(t => t.tagId));
          performerDataMap.set(performerId, {
            notes: sp.notes || null,
            tagIds: tagIds
          });
        } else {
          // Performer already exists, merge the data
          const existing = performerDataMap.get(performerId);
          
          // Keep existing notes if present, otherwise use new notes
          if (!existing.notes && sp.notes) {
            existing.notes = sp.notes;
          }
          
          // Merge tag IDs (union of all tags across scenes)
          sp.tags.forEach(t => existing.tagIds.add(t.tagId));
        }
      });
    });

    const allPerformerIds = Array.from(performerDataMap.keys());
    
    console.log(`👥 Merging ${allPerformerIds.length} unique performers with their action codes/tags`);

    // Collect all unique tags from all scenes
    const allTagIds = new Set();
    scenes.forEach(scene => {
      scene.tags.forEach(t => allTagIds.add(t.tagId));
    });

    // Collect all unique groups (movies/compilations) from all scenes with scene numbers
    const groupDataMap = new Map(); // Map<groupId, sceneIndex>
    
    scenes.forEach(scene => {
      scene.groups.forEach(sg => {
        const groupId = sg.groupId;
        
        if (!groupDataMap.has(groupId)) {
          // First time seeing this group, store with scene index
          groupDataMap.set(groupId, {
            sceneIndex: sg.sceneIndex
          });
        } else {
          // Group already exists, keep existing scene index if present, otherwise use new one
          const existing = groupDataMap.get(groupId);
          if (existing.sceneIndex === null && sg.sceneIndex !== null) {
            existing.sceneIndex = sg.sceneIndex;
          }
        }
      });
    });

    const allGroupIds = Array.from(groupDataMap.keys());
    
    if (allGroupIds.length > 0) {
      console.log(`🎬 Merging ${allGroupIds.length} movie/compilation links`);
    }

    // Collect all unique URLs from all scenes
    const allUrls = new Set();
    scenes.forEach(scene => {
      if (scene.url) allUrls.add(scene.url);
      if (scene.geviUrl) allUrls.add(scene.geviUrl);
    });

    // Collect all episode URLs from all scenes
    const allEpisodeUrls = [];
    const episodeUrlSet = new Set(); // Track unique URLs to avoid duplicates
    
    scenes.forEach(scene => {
      if (scene.episodeUrls) {
        try {
          // episodeUrls is stored as JSON string
          const urls = typeof scene.episodeUrls === 'string' 
            ? JSON.parse(scene.episodeUrls) 
            : scene.episodeUrls;
          if (Array.isArray(urls)) {
            urls.forEach(urlItem => {
              // Handle both formats: plain strings and objects with url property
              let urlString = null;
              let urlLabel = 'Episode URL';
              
              if (typeof urlItem === 'string') {
                // Format: ["url1", "url2", ...]
                urlString = urlItem;
              } else if (urlItem && urlItem.url) {
                // Format: [{url: "...", label: "..."}, ...]
                urlString = urlItem.url;
                urlLabel = urlItem.label || 'Episode URL';
              }
              
              // Avoid duplicates
              if (urlString && !episodeUrlSet.has(urlString)) {
                episodeUrlSet.add(urlString);
                allEpisodeUrls.push({
                  url: urlString,
                  label: urlLabel
                });
              }
            });
          }
        } catch (e) {
          console.error(`Failed to parse episodeUrls for scene ${scene.id}:`, e);
        }
      }
    });

    // Add all collected URLs to episodeUrls if they're not already there
    // This ensures we don't lose any URLs from url or geviUrl fields
    const selectedUrl = mergedData.url || primaryScene.url;
    const selectedGeviUrl = mergedData.geviUrl || primaryScene.geviUrl;
    
    Array.from(allUrls).forEach(url => {
      // Don't add if it's the selected primary url or geviUrl (they go in their dedicated fields)
      // But do add to episodeUrls if not already there
      if (!episodeUrlSet.has(url)) {
        episodeUrlSet.add(url);
        allEpisodeUrls.push({
          url: url,
          label: url === selectedGeviUrl ? 'GEVI' : 'Scene URL'
        });
      }
    });

    // Convert episodeUrls array to JSON string for storage
    const combinedEpisodeUrls = JSON.stringify(allEpisodeUrls);

    console.log(`📎 Combining URLs: ${allUrls.size} unique URLs from url/geviUrl fields, ${allEpisodeUrls.length} total episode URLs after combining`);

    // Prepare file information from the scene we're keeping the file from
    const fileData = {
      path: keepFileScene.path,
      fileSize: keepFileScene.fileSize ? Number(keepFileScene.fileSize) : null,
      duration: keepFileScene.duration,
      width: keepFileScene.width,
      height: keepFileScene.height,
      bitrate: keepFileScene.bitrate,
      frameRate: keepFileScene.frameRate,
      videoCodec: keepFileScene.videoCodec,
      fileModTime: keepFileScene.fileModTime,
      osHash: keepFileScene.osHash,
      checksum: keepFileScene.checksum,
      phash: keepFileScene.phash
    };

    // Update primary scene with merged data and file information
    const updatedScene = await prisma.stashScene.update({
      where: { id: primarySceneId },
      data: {
        title: mergedData.title || primaryScene.title,
        date: mergedData.date || primaryScene.date,
        details: mergedData.details || primaryScene.details,
        url: mergedData.url || primaryScene.url,
        stashId: mergedData.stashId || primaryScene.stashId,
        geviUrl: mergedData.geviUrl || primaryScene.geviUrl,
        episodeUrls: combinedEpisodeUrls, // Combined episode URLs from all scenes
        studioId: mergedData.studio?.id || primaryScene.studioId,
        // Update file information
        ...fileData
      },
      include: {
        studioObject: true,
        performers: {
          include: {
            performer: true,
            tags: {
              include: {
                tag: true
              }
            }
          }
        },
        tags: true
      }
    });

    // Clear existing performer relationships and their pivot data
    await prisma.stashScenePerformer.deleteMany({
      where: { sceneId: primarySceneId }
    });

    // Recreate performer relationships with merged pivot data
    for (const performerId of allPerformerIds) {
      const performerData = performerDataMap.get(performerId);
      
      // Create the scene-performer relationship
      await prisma.stashScenePerformer.create({
        data: {
          sceneId: primarySceneId,
          performerId: performerId,
          notes: performerData.notes
        }
      });

      // Create the performer tag relationships (action codes)
      if (performerData.tagIds.size > 0) {
        await prisma.stashScenePerformerTag.createMany({
          data: Array.from(performerData.tagIds).map(tagId => ({
            sceneId: primarySceneId,
            performerId: performerId,
            tagId: tagId
          }))
        });
        
        console.log(`   ✓ Merged ${performerData.tagIds.size} action codes for performer ${performerId}`);
      }
    }

    // Update scene tags (separate from performer tags)
    await prisma.stashSceneTag.deleteMany({
      where: { sceneId: primarySceneId }
    });
    
    await prisma.stashSceneTag.createMany({
      data: Array.from(allTagIds).map(tagId => ({
        sceneId: primarySceneId,
        tagId: tagId
      }))
    });

    // Update scene groups (movies/compilations) with scene numbers
    await prisma.stashGroupScene.deleteMany({
      where: { sceneId: primarySceneId }
    });
    
    if (allGroupIds.length > 0) {
      for (const groupId of allGroupIds) {
        const groupData = groupDataMap.get(groupId);
        
        await prisma.stashGroupScene.create({
          data: {
            sceneId: primarySceneId,
            groupId: groupId,
            sceneIndex: groupData.sceneIndex
          }
        });
        
        console.log(`   ✓ Linked to movie/compilation ${groupId}${groupData.sceneIndex ? ` (scene #${groupData.sceneIndex})` : ''}`);
      }
    }

    // Update in Stash via GraphQL
    try {
      const stashService = getActiveSyncService();
      
      if (!stashService) {
        console.warn('⚠️ Stash service not available - skipping Stash update');
        throw new Error('Stash service not available');
      }
      
      // Fetch fresh scene data with all relationships for Stash update
      const freshScene = await prisma.stashScene.findUnique({
        where: { id: primarySceneId },
        include: {
          studioObject: true,
          performers: {
            include: {
              performer: true
            }
          },
          tags: {
            include: {
              tag: true
            }
          },
          groups: {
            include: {
              group: true
            }
          }
        }
      });
      
      const updateMutation = `
        mutation SceneUpdate($input: SceneUpdateInput!) {
          sceneUpdate(input: $input) {
            id
            title
            date
            details
            url
            studio { id name }
            performers { id name }
            tags { id name }
            movies { movie { id name } scene_index }
          }
        }
      `;

      // Prepare movies input with scene numbers from merged data
      // Use mergedData.groups if available (includes all collected groups), otherwise fall back to fresh data
      const moviesInput = (mergedData.groups && mergedData.groups.length > 0)
        ? mergedData.groups.map(g => ({
            movie_id: g.id,
            scene_index: g.sceneIndex
          })).filter(m => m.movie_id) // Only include if movie has ID
        : freshScene.groups.map(sg => ({
            movie_id: sg.group.id,
            scene_index: sg.sceneIndex
          })).filter(m => m.movie_id);

      // CRITICAL: Determine which scene to update in Stash
      // If the file we're keeping is from a different scene than the primary,
      // we need to update the kept file's scene in Stash (since Stash ties scenes to files)
      // and then delete the others including the original primary scene
      const stashSceneIdToUpdate = mergedData.keepFileFromSceneId;
      const isKeepingDifferentFile = primaryScene.id !== mergedData.keepFileFromSceneId;
      
      if (isKeepingDifferentFile) {
        console.log(`⚠️ IMPORTANT: Keeping file from scene ${mergedData.keepFileFromSceneId}, not primary scene ${primaryScene.id}`);
        console.log(`   Will update scene ${stashSceneIdToUpdate} in Stash (the one with the kept file)`);
        console.log(`   Will delete scene ${primaryScene.id} in Stash (original primary, but file not kept)`);
      }

      const stashInput = {
        id: stashSceneIdToUpdate, // Use the scene with the kept file
        title: freshScene.title,
        date: freshScene.date,
        details: freshScene.details,
        url: freshScene.url,
        studio_id: freshScene.studioObject?.id || null,
        performer_ids: freshScene.performers.map(sp => sp.performer.id).filter(Boolean),
        tag_ids: freshScene.tags.map(st => st.tag.id).filter(Boolean),
        movies: moviesInput
      };

      console.log(`📤 Updating scene ${stashSceneIdToUpdate} in Stash with:`, {
        title: stashInput.title,
        performers: stashInput.performer_ids?.length || 0,
        tags: stashInput.tag_ids?.length || 0,
        movies: stashInput.movies?.length || 0
      });

      const updateResult = await stashService.makeGraphQLRequest(updateMutation, {
        input: stashInput
      });

      if (updateResult.errors) {
        console.error(`❌ GraphQL errors updating scene:`, updateResult.errors);
        throw new Error(`Failed to update scene in Stash: ${updateResult.errors.map(e => e.message).join(', ')}`);
      }

      console.log(`✅ Updated primary scene in Stash: ${primaryScene.id}`);
      if (moviesInput.length > 0) {
        console.log(`   ✓ Updated ${moviesInput.length} movie/compilation link(s) in Stash`);
      }

      // Delete merged scenes from Stash (including their files if not the kept file)
      // IMPORTANT: Delete ALL scenes EXCEPT the one we just updated (the kept file's scene)
      const allScenesToConsider = [primaryScene, ...mergeScenes];
      const scenesToDeleteFromStash = allScenesToConsider.filter(scene => scene.id !== stashSceneIdToUpdate);
      
      console.log(`🗑️ Deleting ${scenesToDeleteFromStash.length} scene(s) from Stash (keeping scene ${stashSceneIdToUpdate})...`);
      
      for (const scene of scenesToDeleteFromStash) {
        console.log(`   Processing scene ${scene.id} (title: ${scene.title})`);
        
        if (!scene.id) {
          console.log(`   ⚠️ Skipping scene - no ID found`);
          continue;
        }
        
        // Delete the file from disk if this is NOT the scene with the file we're keeping
        const deleteFile = scene.id !== mergedData.keepFileFromSceneId;
        
        console.log(`   🗑️ Deleting scene ${scene.id} from Stash (deleteFile: ${deleteFile})`);
        
        const deleteMutation = `
          mutation SceneDestroy($id: ID!, $deleteFile: Boolean!) {
            sceneDestroy(input: { id: $id, delete_file: $deleteFile })
          }
        `;
        
        try {
          await stashService.makeGraphQLRequest(deleteMutation, { 
            id: scene.id,
            deleteFile: deleteFile
          });
          
          console.log(`   ✅ Successfully deleted scene ${scene.id} from Stash`);
        } catch (deleteError) {
          console.error(`   ❌ Failed to delete scene ${scene.id} from Stash:`, deleteError.message);
        }
      }
      
      console.log(`✅ Finished deleting merged scenes from Stash`);
      console.log(`✅ Scene ${stashSceneIdToUpdate} remains in Stash with merged data and kept file`);

    } catch (stashError) {
      console.error('❌ CRITICAL: Failed to update Stash:', stashError.message);
      console.error('   Stack:', stashError.stack);
      // Still continue with local merge, but make the error very visible
      console.error('⚠️  WARNING: Scenes merged locally but NOT in Stash!');
      console.error('⚠️  You may need to manually merge the scenes in Stash.');
    }

    // Delete merged scenes from local database
    await prisma.stashScene.deleteMany({
      where: { id: { in: mergeSceneIds } }
    });

    console.log(`✅ Merged ${mergeSceneIds.length} scenes into scene ${primarySceneId}`);
    sendSuccess(res, {
      scene: updatedScene,
      mergedCount: mergeSceneIds.length,
      keptFile: keepFileScene.path
    });

  } catch (error) {
    console.error('Failed to merge scenes:', error);
    return sendServerError(res, `Failed to merge scenes: ${error.message}`);
  }
}));

// POST /api/stash/scenes/duplicates - Find duplicate scenes using Stash's perceptual hash comparison
router.post('/scenes/duplicates', asyncHandler(async (req, res) => {
  const { distance = 0, durationDiff = -1 } = req.body;
  
  console.log(`🔍 [Find Duplicates] Searching for duplicate scenes`);
  console.log(`   - Distance (phash): ${distance}`);
  console.log(`   - Duration diff: ${durationDiff}s`);
  
  // Initialize Stash sync service if not already initialized
  if (!stashSyncService && !stashSyncServiceOptimized) {
    console.log('   - Initializing Stash sync service...');
    await initializeStashSyncService();
  }
  
  const syncService = getActiveSyncService();
  
  if (!syncService) {
    console.error('   - ❌ Sync service not available');
    return sendServerError(res, 'Stash sync service not initialized');
  }
  
  // Call the findDuplicateScenes method - returns object with success, groups, etc.
  const result = await syncService.findDuplicateScenes(distance, durationDiff);
  
  if (!result.success) {
    console.error(`   - ❌ Error from service: ${result.error}`);
    return sendServerError(res, result.error || 'Failed to find duplicate scenes');
  }
  
  let duplicateGroups = result.groups || [];
  
  // Filter out dismissed duplicate groups
  const dismissedGroups = await prisma.stashDismissedDuplicateGroup.findMany();
  const dismissedSceneIdSets = dismissedGroups.map(d => {
    const sceneIds = JSON.parse(d.sceneIds);
    return new Set(sceneIds);
  });
  
  // Filter groups by checking if the group's scene IDs match any dismissed group
  // Also filter out groups with more than 6 scenes
  const filteredGroups = duplicateGroups.filter(group => {
    // Filter out groups with more than 6 scenes
    if (group.length > 6) {
      return false;
    }
    
    const groupSceneIds = group.map(scene => scene.id).sort();
    
    // Check if this group matches any dismissed group
    const isDismissed = dismissedSceneIdSets.some(dismissedSet => {
      if (dismissedSet.size !== groupSceneIds.length) return false;
      return groupSceneIds.every(id => dismissedSet.has(id));
    });
    
    return !isDismissed;
  });
  
  const filteredCount = duplicateGroups.length - filteredGroups.length;
  if (filteredCount > 0) {
    console.log(`   - 🙈 Filtered out ${filteredCount} dismissed group(s)`);
  }
  
  duplicateGroups = filteredGroups;

  const findScenesQuery = `
    query FindScenesWithFiles($filter: FindFilterType!) {
      findScenes(filter: $filter) {
        count
        scenes {
          id
          title
          date
          rating100
          files {
            id
            path
            size
            duration
            width
            height
            video_codec
            fingerprints {
              type
              value
            }
          }
          paths {
            screenshot
            preview
            sprite
          }
          studio {
            name
          }
          performers {
            id
            name
          }
        }
      }
    }
  `;
  const graphQLRequest = syncService.makeGraphQLRequestWithRetry || syncService.makeGraphQLRequest;
  const fileDuplicateScenes = [];
  const pageSize = 250;
  let page = 1;
  let sceneCount = Infinity;

  while ((page - 1) * pageSize < sceneCount) {
    const result = await graphQLRequest.call(syncService, findScenesQuery, {
      filter: {
        page,
        per_page: pageSize,
        sort: 'created_at',
        direction: 'DESC'
      }
    });
    const findScenesResult = result.findScenes || {};
    const scenes = findScenesResult.scenes || [];
    sceneCount = findScenesResult.count || 0;
    fileDuplicateScenes.push(...findScenesWithDuplicateFiles(scenes));

    if (scenes.length === 0) break;
    page++;
  }

  duplicateGroups.push(...fileDuplicateScenes.map(scene => [scene]));

  if (duplicateGroups.length === 0) {
    console.log(`   - No duplicate scenes or identical files found (after filtering dismissed groups)`);
    return sendSuccess(res, {
      groups: [],
      totalGroups: 0,
      totalScenes: 0,
      parameters: { distance, durationDiff }
    });
  }
  
  console.log(`   - ✅ Found ${duplicateGroups.length} group(s) of duplicates`);
  console.log(`   - Total scenes in duplicate groups: ${duplicateGroups.reduce((sum, group) => sum + group.length, 0)}`);
  
  // Log some stats about each group
  duplicateGroups.forEach((group, idx) => {
    console.log(`   - Group ${idx + 1}: ${group.length} scenes`);
    group.forEach((scene, sceneIdx) => {
      const fileInfo = scene.files?.[0];
      const resolution = fileInfo ? `${fileInfo.width}x${fileInfo.height}` : 'unknown';
      const size = fileInfo ? `${(fileInfo.size / 1024 / 1024 / 1024).toFixed(2)}GB` : 'unknown';
      console.log(`     ${sceneIdx + 1}. ${scene.title || 'Untitled'} (${resolution}, ${size})`);
    });
  });
  
  const totalScenes = duplicateGroups.reduce((sum, group) => sum + group.length, 0);
  
  sendSuccess(res, {
    groups: duplicateGroups,
    totalGroups: duplicateGroups.length,
    totalScenes: totalScenes,
    parameters: { distance, durationDiff }
  });
}));

// POST /api/stash/scenes/duplicates/dismiss - Mark a duplicate group as dismissed
router.post('/scenes/duplicates/dismiss', asyncHandler(async (req, res) => {
  const { sceneIds } = req.body;
  
  if (!sceneIds || !Array.isArray(sceneIds) || sceneIds.length < 2) {
    return sendBadRequest(res, 'Scene IDs array with at least 2 scenes is required');
  }
  
  // Sort scene IDs for consistency (so same group is always identified the same way)
  const sortedSceneIds = [...sceneIds].sort();
  const sceneIdsJson = JSON.stringify(sortedSceneIds);
  
  console.log(`🙈 Dismissing duplicate group with ${sceneIds.length} scenes`);
  
  // Upsert to handle case where it's already dismissed
  const dismissed = await prisma.stashDismissedDuplicateGroup.upsert({
    where: { sceneIds: sceneIdsJson },
    update: { dismissedAt: new Date() },
    create: { sceneIds: sceneIdsJson }
  });
  
  sendSuccess(res, { dismissed: true, id: dismissed.id });
}));

// DELETE /api/stash/scenes/duplicates/dismiss/:id - Un-dismiss a duplicate group
router.delete('/scenes/duplicates/dismiss/:id', asyncHandler(async (req, res) => {
  const { id } = req.params;
  
  await prisma.stashDismissedDuplicateGroup.delete({
    where: { id: parseInt(id) }
  });
  
  console.log(`👁️ Un-dismissed duplicate group ${id}`);
  
  sendSuccess(res, { undismissed: true });
}));

// GET /api/stash/scenes/duplicates/dismissed - Get all dismissed duplicate groups
router.get('/scenes/duplicates/dismissed', asyncHandler(async (req, res) => {
  const dismissed = await prisma.stashDismissedDuplicateGroup.findMany({
    orderBy: { dismissedAt: 'desc' }
  });
  
  sendSuccess(res, { 
    dismissed: dismissed.map(d => ({
      id: d.id,
      sceneIds: JSON.parse(d.sceneIds),
      dismissedAt: d.dismissedAt
    }))
  });
}));

  // Mount scene-performer metadata routes (mounted at router root, routes handle their own paths)
  const scenePerformerRoutes = require('./stash/scenePerformers');
  router.use(scenePerformerRoutes);

  // Match cast names from scraper results against local stash performers
  router.post('/scraper/match-cast', asyncHandler(async (req, res) => {
    const { cast } = req.body;
    if (!cast) {
      return sendBadRequest(res, 'cast is required');
    }

    const castList = Array.isArray(cast)
      ? cast
      : String(cast).split(',').map(n => n.trim()).filter(Boolean);

    if (castList.length === 0) {
      return res.json({ success: true, matched: [], unmatched: [] });
    }

    const allPerformers = await prisma.stashPerformer.findMany();

    const matched = [];
    const unmatched = [];

    for (const castName of castList) {
      const nameLower = castName.toLowerCase();
      const nameNorm = nameLower.replace(/\s+/g, '');
      let found = null;
      let matchedVia = 'name';
      let matchedAlias = null;

      for (const p of allPerformers) {
        // Check primary name
        const pLower = p.name.toLowerCase();
        if (pLower === nameLower || pLower.replace(/\s+/g, '') === nameNorm) {
          found = p; matchedVia = 'name'; break;
        }
        // Check aliases
        if (p.alias) {
          const aliases = p.alias.split(',').map(a => a.trim());
          for (const a of aliases) {
            const aLower = a.toLowerCase();
            if (aLower === nameLower || aLower.replace(/\s+/g, '') === nameNorm) {
              found = p; matchedVia = 'alias'; matchedAlias = a; break;
            }
          }
          if (found) break;
        }
        // Check name + disambiguation
        if (p.disambiguation) {
          const combined = `${p.name} ${p.disambiguation}`.toLowerCase();
          if (combined === nameLower || combined.replace(/\s+/g, '') === nameNorm) {
            found = p; matchedVia = 'name+disambiguation'; break;
          }
        }
      }

      if (found) {
        matched.push({ id: found.id, name: found.name, matchedVia, matchedAlias });
      } else {
        unmatched.push(castName);
      }
    }

    return res.json({ success: true, matched, unmatched });
  }));

  // Match keywords from scraper results against local stash tags
  router.post('/scraper/match-keywords', asyncHandler(async (req, res) => {
    const { keywords } = req.body;
    if (!keywords) {
      return sendBadRequest(res, 'keywords is required');
    }

    // Support comma-separated string or array
    const keywordList = Array.isArray(keywords)
      ? keywords
      : String(keywords).split(',').map(k => k.trim()).filter(Boolean);

    if (keywordList.length === 0) {
      return res.json({ success: true, matched: [], unmatched: [] });
    }

    const { matched, unmatched } = await geviScraper.matchTags(keywordList, prisma);
    return res.json({ success: true, matched, unmatched });
  }));

  // Proxy: GHeaven scraper filename lookup
  router.get('/scraper/gheaven/lookup-filename', asyncHandler(async (req, res) => {
    const { filename } = req.query;
    if (!filename) {
      return sendBadRequest(res, 'Filename is required');
    }
    const fetch = require('node-fetch');
    const baseUrl = process.env.GHEAVEN_SCRAPER_URL || 'http://192.168.1.252:5001';
    const upstream = `${baseUrl.replace(/\/+$/, '')}/api/scrape/gheaven/lookup-filename?filename=${encodeURIComponent(filename)}`;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      const response = await fetch(upstream, { signal: controller.signal }).finally(() => clearTimeout(timeout));
      const data = await response.json();
      res.status(response.status).json(data);
    } catch (err) {
      // The GHeaven companion scraper is optional and may be offline; degrade gracefully.
      console.warn(`⚠️  GHeaven scraper lookup unavailable (${baseUrl}): ${err.message}`);
      res.json({ success: false, count: 0, unavailable: true });
    }
  }));

  return router;
}

module.exports = createStashRouter;
