const express = require('express');
const { asyncHandler, sendBadRequest, sendSuccess } = require('../../utils/responses');
const { listImages, listGalleries, getGalleryDetails, parseGalleryPerformers, addGalleryImagePerformers } = require('../../services/stashImageLibraryService');

module.exports = function createImageLibraryRouter(getGraphql, prisma) {
  const router = express.Router();

  for (const [path, list] of [['/images', listImages], ['/galleries', listGalleries]]) {
    router.get(path, asyncHandler(async (req, res) => {
      const page = Number(req.query.page ?? 1);
      const perPage = Number(req.query.perPage ?? 40);
      const { search = '', missingPerformers = 'false', galleryId } = req.query;
      if (!Number.isSafeInteger(page) || page < 1 || !Number.isInteger(perPage) || perPage < 1 || perPage > 100 ||
          typeof search !== 'string' || !['true', 'false'].includes(missingPerformers) ||
          (galleryId !== undefined && (path !== '/images' || typeof galleryId !== 'string' || !galleryId.trim()))) {
        return sendBadRequest(res, 'Invalid image library parameters');
      }
      const graphql = await getGraphql();
      if (!graphql) return res.status(503).json({ success: false, error: 'Stash is not configured or reachable' });
      const data = await list(graphql, {
        page, perPage, search: search.trim(), missingPerformers: missingPerformers === 'true', galleryId
      });
      return sendSuccess(res, data);
    }));
  }

  router.get('/galleries/:id', asyncHandler(async (req, res) => {
    const graphql = await getGraphql();
    if (!graphql) return res.status(503).json({ success: false, error: 'Stash is not configured or reachable' });
    try {
      return sendSuccess(res, await getGalleryDetails(graphql, req.params.id));
    } catch (error) {
      if (!error.status) console.error('Error loading gallery:', error);
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  }));

  router.post('/galleries/:id/parse-performers', asyncHandler(async (req, res) => {
    const graphql = await getGraphql();
    if (!graphql) return res.status(503).json({ success: false, error: 'Stash is not configured or reachable' });
    try {
      return sendSuccess(res, await parseGalleryPerformers(graphql, req.params.id));
    } catch (error) {
      if (!error.status) console.error('Error parsing gallery performers:', error);
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  }));

  router.post('/galleries/:id/image-performers', asyncHandler(async (req, res) => {
    const { performerIds } = req.body || {};
    if (!Array.isArray(performerIds) || performerIds.length === 0 ||
        performerIds.some(id => typeof id !== 'string' || !id.trim() || id !== id.trim())) {
      return sendBadRequest(res, 'Select at least one valid performer');
    }
    const graphql = await getGraphql();
    if (!graphql) return res.status(503).json({ success: false, error: 'Stash is not configured or reachable' });
    try {
      return sendSuccess(res, await addGalleryImagePerformers(graphql, prisma, req.params.id, performerIds));
    } catch (error) {
      if (!error.status) console.error('Error adding gallery image performers:', error);
      return res.status(error.status || 500).json({ success: false, error: error.message });
    }
  }));
  return router;
};
