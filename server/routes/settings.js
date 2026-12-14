const express = require('express');
const router = express.Router();
const prisma = require('../prismaClient'); // Use shared singleton instance
const stashService = require('../stashService');
const { reloadStashSyncServices } = require('./stash/shared');
const { sendNotFound, sendSuccess, sendServerError, asyncHandler, logError } = require('../utils/responses');
const { getIgnoredCollections } = require('../utils/collectionSettings');

/**
 * EDDIE LIFE MANAGEMENT - SETTINGS ROUTES
 * 
 * This module handles TWO DISTINCT settings systems:
 * 
 * 1. 🎬 MEDIA SETTINGS (/api/settings)
 *    - Purpose: Media system configuration (Plex, APIs, sync settings)
 *    - Frontend: client/src/modules/media/pages/settings/index.jsx
 *    - Scope: System/infrastructure configuration
 * 
 * 2. 🏠 EDDIE SETTINGS (/api/settings/eddie)
 *    - Purpose: Personal dashboard settings (weather, preferences)
 *    - Frontend: client/src/modules/eddie/pages/EddieSettings.jsx
 *    - Scope: Personal/dashboard configuration
 * 
 * Both use the same database table but serve different purposes.
 */

// ============================================================================
// 🎬 MEDIA SETTINGS ROUTES - System Configuration
// Frontend: client/src/modules/media/pages/settings/index.jsx
// ============================================================================

// GET /api/settings - Get all settings (main settings)
router.get('/', asyncHandler(async (req, res) => {
  let settings = await prisma.settings.findUnique({
    where: { id: 1 }
  });
  
  // If no settings exist, create default settings
  if (!settings) {
    settings = await prisma.settings.create({
      data: { 
        id: 1,
        tvGeneralPercent: 50,
        moviesGeneralPercent: 50,
        customOrderPercent: 0,
        partiallyWatchedCollectionPercent: 75,
        demoMode: false,
        christmasFilterEnabled: false,
        plexSyncInterval: 12,
        stashSyncInterval: 24
      }
    });
  }

  // Parse JSON fields if they exist
  const parseArraySetting = (value) => {
    if (!value) return [];
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') {
      try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
      } catch (_error) {
        return value.split(',').map(entry => entry.trim()).filter(Boolean);
      }
    }
    return [];
  };

  const parsedSettings = {
    ...settings,
    ignoredCollections: getIgnoredCollections(settings),
    ignoredMovieCollections: settings.ignoredMovieCollections ? 
      (typeof settings.ignoredMovieCollections === 'string' ? 
        JSON.parse(settings.ignoredMovieCollections) : settings.ignoredMovieCollections) : [],
    ignoredTVCollections: settings.ignoredTVCollections ? 
      (typeof settings.ignoredTVCollections === 'string' ? 
        JSON.parse(settings.ignoredTVCollections) : settings.ignoredTVCollections) : [],
    mediaTypeLimiters: settings.mediaTypeLimiters ?
      (typeof settings.mediaTypeLimiters === 'string' ?
        JSON.parse(settings.mediaTypeLimiters) : settings.mediaTypeLimiters) : null,
    filenameParserSpaceSeparators: parseArraySetting(settings.filenameParserSpaceSeparators),
    filenameParserPerformerSeparators: parseArraySetting(settings.filenameParserPerformerSeparators)
  };

  res.json(parsedSettings);
}));

// POST /api/settings - Update media settings
router.post('/', asyncHandler(async (req, res) => {
  const settingsData = req.body;
  
  // Handle array fields that need to be stringified
  const processedData = { ...settingsData };
  if (Array.isArray(settingsData.ignoredCollections)) {
    // Single unified list; keep the legacy per-type columns in step so older readers agree
    const unified = JSON.stringify(settingsData.ignoredCollections);
    processedData.ignoredCollections = unified;
    processedData.ignoredMovieCollections = unified;
    processedData.ignoredTVCollections = unified;
  } else {
    if (settingsData.ignoredMovieCollections && Array.isArray(settingsData.ignoredMovieCollections)) {
      processedData.ignoredMovieCollections = JSON.stringify(settingsData.ignoredMovieCollections);
    }
    if (settingsData.ignoredTVCollections && Array.isArray(settingsData.ignoredTVCollections)) {
      processedData.ignoredTVCollections = JSON.stringify(settingsData.ignoredTVCollections);
    }
  }
  if (settingsData.filenameParserSpaceSeparators && Array.isArray(settingsData.filenameParserSpaceSeparators)) {
    processedData.filenameParserSpaceSeparators = JSON.stringify(settingsData.filenameParserSpaceSeparators);
  }
  if (settingsData.filenameParserPerformerSeparators && Array.isArray(settingsData.filenameParserPerformerSeparators)) {
    processedData.filenameParserPerformerSeparators = JSON.stringify(settingsData.filenameParserPerformerSeparators);
  }

  // Allow explicit clear for background image storage path
  if (Object.prototype.hasOwnProperty.call(settingsData, 'backgroundImageStoragePath')) {
    const trimmedPath = typeof settingsData.backgroundImageStoragePath === 'string'
      ? settingsData.backgroundImageStoragePath.trim()
      : '';
    processedData.backgroundImageStoragePath = trimmedPath || null;
  }
  for (const [field, label] of [['bookOrbitUrl', 'BookOrbit'], ['chaptarrUrl', 'Chaptarr']]) {
    if (!Object.prototype.hasOwnProperty.call(settingsData, field)) continue;
    const value = typeof settingsData[field] === 'string' ? settingsData[field].trim() : '';
    if (value) {
      let url;
      try {
        url = new URL(value);
      } catch {
        return res.status(400).json({ error: `Invalid ${label} URL` });
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        return res.status(400).json({ error: `${label} URL must be an HTTP(S) URL without credentials, query, or fragment` });
      }
    }
    processedData[field] = value.replace(/\/+$/, '') || null;
  }
  for (const [field, label] of [['bookOrbitApiKey', 'BookOrbit'], ['chaptarrApiKey', 'Chaptarr'], ['discogsToken', 'Discogs']]) {
    if (!Object.prototype.hasOwnProperty.call(settingsData, field)) continue;
    const value = settingsData[field];
    if (value !== null && typeof value !== 'string') {
      return res.status(400).json({ error: `${label} API key must be a string or null` });
    }
    const trimmed = value?.trim() || '';
    if (/[\x00-\x1f\x7f]/.test(trimmed)) {
      return res.status(400).json({ error: `${label} API key must not contain control characters` });
    }
    processedData[field] = trimmed || null;
  }
  
  // Remove any undefined or null values
  Object.keys(processedData).forEach(key => {
    if (key === 'backgroundImageStoragePath' || key === 'bookOrbitUrl' || key === 'chaptarrUrl' ||
        key === 'bookOrbitApiKey' || key === 'chaptarrApiKey' || key === 'discogsToken') {
      return;
    }
    if (processedData[key] === undefined || processedData[key] === null || processedData[key] === '') {
      delete processedData[key];
    }
  });

  // Update or create settings record (ID 1 is the main settings record)
  const settings = await prisma.settings.upsert({
    where: { id: 1 },
    update: processedData,
    create: { id: 1, ...processedData }
  });

  try {
    require('../databaseUtils').clearSettingsCache();
  } catch (_error) {
    // cache is best-effort
  }
  if (Object.prototype.hasOwnProperty.call(settingsData, 'jellyfinSyncInterval')) {
    require('../services/jellyfinBackgroundSync').scheduleNextSync().catch(() => {});
  }

  // Reload cached Stash clients after Stash settings change so the app does not keep using stale URLs.
  if (Object.prototype.hasOwnProperty.call(settingsData, 'stashUrl') || Object.prototype.hasOwnProperty.call(settingsData, 'stashApiKey')) {
    try {
      stashService.configure(settings.stashUrl || null, settings.stashApiKey || null);
      await reloadStashSyncServices();
      console.log('🔄 Reloaded Stash service configuration after settings update');
    } catch (error) {
      console.warn('Could not reload Stash sync service config:', error.message);
    }
  }

  console.log('Media settings saved successfully:', settings.id);
  res.json({ message: 'Settings saved successfully', settings });
}));

// ============================================================================
// 🏠 EDDIE SETTINGS ROUTES - Personal Dashboard Configuration  
// Frontend: client/src/modules/eddie/pages/EddieSettings.jsx
// ============================================================================

// GET /api/settings/eddie - Get Eddie settings (specific endpoint for Eddie interface)
router.get('/eddie', asyncHandler(async (req, res) => {
  let eddieSettings = await prisma.eddieSettings.findFirst();
  
  if (!eddieSettings) {
    // Create default Eddie settings if none exist
    eddieSettings = await prisma.eddieSettings.create({
      data: {
        timezone: 'UTC',
        weatherEnabled: false,
        weatherApiKey: '',
        weatherLocation: '',
        weatherUnits: 'metric'
      }
    });
  }

  res.json(eddieSettings);
}));

// PUT /api/settings/eddie - Update Eddie settings
router.put('/eddie', asyncHandler(async (req, res) => {
  const { 
    timezone,
    weatherEnabled, 
    weatherApiKey, 
    weatherLocation, 
    weatherUnits 
  } = req.body;

  // Prepare update data - only include defined fields
  const updateData = {};
  if (timezone !== undefined) updateData.timezone = timezone || 'UTC';
  if (weatherEnabled !== undefined) updateData.weatherEnabled = weatherEnabled;
  if (weatherApiKey !== undefined) updateData.weatherApiKey = weatherApiKey?.trim() || null;
  if (weatherLocation !== undefined) updateData.weatherLocation = weatherLocation?.trim() || null;
  if (weatherUnits !== undefined) updateData.weatherUnits = weatherUnits || 'metric';

  let eddieSettings;
  
  // Check if Eddie settings record exists
  const existingSettings = await prisma.eddieSettings.findFirst();

  if (existingSettings) {
    // Update existing Eddie settings
    eddieSettings = await prisma.eddieSettings.update({
      where: { id: existingSettings.id },
      data: updateData
    });
  } else {
    // Create new Eddie settings
    eddieSettings = await prisma.eddieSettings.create({
      data: {
        timezone: 'UTC',
        weatherEnabled: false,
        weatherUnits: 'metric',
        ...updateData
      }
    });
  }

  console.log('Eddie settings saved successfully:', eddieSettings.id);
  res.json({ message: 'Eddie settings saved successfully', settings: eddieSettings });
}));

module.exports = router;
