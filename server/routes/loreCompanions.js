const express = require('express');
const { asyncHandler, sendSuccess, sendCreated } = require('../utils/responses');
const { LoreCompanionService } = require('../services/loreCompanionService');

function createLoreCompanionsRouter(prisma) {
  const router = express.Router();
  const service = new LoreCompanionService(prisma);
  router.get('/', asyncHandler(async (req, res) => sendSuccess(res, await service.list())));
  router.get('/orders', asyncHandler(async (req, res) => sendSuccess(res, await prisma.customOrder.findMany({
    orderBy: { name: 'asc' }, select: { id: true, name: true }
  }))));
  router.post('/', asyncHandler(async (req, res) => sendCreated(res, await service.create(req.body))));
  router.get('/:id', asyncHandler(async (req, res) => sendSuccess(res, await service.get(req.params.id))));
  router.put('/:id', asyncHandler(async (req, res) => sendSuccess(res, await service.save(req.params.id, req.body))));
  router.get('/:id/order-progress', asyncHandler(async (req, res) => {
    const companion = await service.get(req.params.id);
    sendSuccess(res, await service.orderContext(companion.customOrderId));
  }));
  router.post('/:id/export', asyncHandler(async (req, res) => sendSuccess(res, await service.exportPrompt(req.params.id, req.body))));
  router.post('/:id/import/preview', asyncHandler(async (req, res) => sendSuccess(res, await service.previewImport(req.params.id, req.body))));
  router.post('/:id/import', asyncHandler(async (req, res) => sendSuccess(res, await service.importUpdate(req.params.id, req.body))));
  return router;
}

module.exports = createLoreCompanionsRouter;
