const WikiService = require('./WikiService');

class WikiChatWorker {
  constructor(wikiService = new WikiService()) {
    this.wikiService = wikiService;
    this.running = null;
    this.timer = null;
  }

  run(batchSize = 20) {
    if (this.running) return this.running;
    this.running = this.wikiService.backfillChatExtraction(batchSize)
      .finally(() => { this.running = null; });
    return this.running;
  }

  wake() {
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
    if (this.running) await this.running;
  }
}

module.exports = new WikiChatWorker();
module.exports.WikiChatWorker = WikiChatWorker;
