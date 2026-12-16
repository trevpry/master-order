const express = require('express');
const { asyncHandler, sendBadRequest, sendSuccess } = require('../../utils/responses');
const { listImages, listGalleries } = require('../../services/stashImageLibraryService');

module.exports = function createImageLibraryRouter(getGraphql) {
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
  return router;
};
