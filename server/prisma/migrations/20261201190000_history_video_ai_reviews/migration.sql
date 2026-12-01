CREATE TABLE "HistoryVideoAiReview" (
  "id" INTEGER NOT NULL PRIMARY KEY,
  "videoId" INTEGER NOT NULL,
  "initialEventId" INTEGER,
  "status" TEXT NOT NULL DEFAULT 'queued',
  "earliestDate" TEXT,
  "suggestion" TEXT,
  "error" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "HistoryVideoAiReview_videoId_fkey" FOREIGN KEY ("videoId") REFERENCES "HistoryVideo" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "HistoryVideoAiReview_videoId_key" ON "HistoryVideoAiReview"("videoId");
