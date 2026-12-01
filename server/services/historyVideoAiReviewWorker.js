const prisma = require('../prismaClient');
const { HistoryVideoAiReviewService } = require('./historyVideoAiReviewService');

module.exports = new HistoryVideoAiReviewService(prisma);
