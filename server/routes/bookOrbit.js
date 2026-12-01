const express = require('express');
const BookOrbitService = require('../services/BookOrbitService');
const { asyncHandler } = require('../utils/responses');

function createBookOrbitRouter(prisma) {
  const router = express.Router();
  const service = new BookOrbitService(prisma);

  router.get('/covers/:id', asyncHandler(async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(Number(req.params.id))) {
      return res.status(400).json({ error: 'Invalid BookOrbit book ID' });
    }
    const response = await service.cover(req.params.id);
    res.set('Content-Type', response.headers['content-type'] || 'image/jpeg');
    res.set('Cache-Control', 'private, max-age=3600');
    response.data.on('error', error => res.destroy(error));
    response.data.pipe(res);
  }));
  return router;
}

module.exports = createBookOrbitRouter;
