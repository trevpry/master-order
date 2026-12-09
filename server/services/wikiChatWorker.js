const WikiService = require('./WikiService');

class WikiChatWorker {
  constructor(wikiService = new WikiService()) {
    this.wikiService = wikiService;
    this.running = null;
    this.timer = null;
    this.backfillPromise = null;
    this.backfillStatus = { state: 'idle' };
  }

  run(batchSize = 20, onProgress) {
    if (this.running) return this.running;
    this.running = this.wikiService.backfillChatExtraction(batchSize, onProgress)
      .finally(() => { this.running = null; });
    return this.running;
  }

  getBackfillStatus() {
    return this.backfillStatus;
  }

  startBackfill(batchSize = 0) {
    if (this.backfillPromise) return this.getBackfillStatus();
    this.backfillStatus = {
      state: 'running', processed: 0, failed: 0, skippedNoAssistant: 0,
      withUpdates: 0, noUpdates: 0, errors: [], startedAt: new Date().toISOString()
    };
    // Let the HTTP request return before starting potentially slow model calls.
    this.backfillPromise = Promise.resolve().then(async () => {
      if (this.running) await this.running;
      return this.run(batchSize, progress => {
        this.backfillStatus = { ...this.backfillStatus, ...progress };
      });
    }).then(result => {
      this.backfillStatus = {
        ...this.backfillStatus, ...result, state: 'completed', finishedAt: new Date().toISOString()
      };
    }).catch(error => {
      console.error('Wiki chat backfill failed:', error);
      this.backfillStatus = {
        ...this.backfillStatus, state: 'failed', error: error.message, finishedAt: new Date().toISOString()
      };
    }).finally(() => { this.backfillPromise = null; });
    return this.getBackfillStatus();
  }

  wake() {
    if (this.backfillPromise) return;
    this.run().catch(error => console.error('Wiki chat worker failed:', error));
  }

  start() {
    if (this.timer) return;
    this.wake();
    this.timer = setInterval(() => this.wake(), 60 * 1000);
    this.timer.unref();
  }

  async stop() {
    clearInterval(this.timer);
    this.timer = null;
    if (this.backfillPromise) await this.backfillPromise;
    if (this.running) await this.running;
  }
}

module.exports = new WikiChatWorker();
module.exports.WikiChatWorker = WikiChatWorker;
