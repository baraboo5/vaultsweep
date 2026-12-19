import { PROMPT_VERSION } from './constants.js';
import { UpstreamError, isRetryableError } from './errors.js';
import { asErrorMessage, redact, sleep, truncate } from './util.js';

const SILENT_LOGGER = {
  info() {},
  warn() {},
  error() {},
};

export class Worker {
  constructor({
    store,
    immich,
    model,
    config,
    logger = console,
    now = () => Date.now(),
  }) {
    this.store = store;
    this.immich = immich;
    this.model = model;
    this.config = config;
    this.logger = logger ?? SILENT_LOGGER;
    this.now = now;
    this.running = false;
    this.abortController = null;
    this.loopPromise = null;
  }

  #errorMessage(error) {
    return truncate(
      redact(asErrorMessage(error), [this.config.immich.apiKey, this.config.openai.apiKey]),
      500,
    );
  }

  async #refreshOwner() {
    const user = await this.immich.getCurrentUser();
    this.store.setMeta('immich_owner_id', user.id);
    return user.id;
  }

  async #processNextLock() {
    const asset = this.store.nextQueuedLock();
    if (!asset) {
      return false;
    }
    try {
      await this.immich.lockAssets([asset.immich_id]);
      this.store.markLocked(asset.immich_id);
      this.logger.info(`Moved asset ${asset.immich_id} to Immich Locked.`);
    } catch (error) {
      const message = this.#errorMessage(error);
      this.store.markLockFailed(asset.immich_id, message);
      this.logger.error(`Could not lock asset ${asset.immich_id}: ${message}`);
    }
    return true;
  }

  async #enumerate(scan, ownerId) {
    try {
      const page = await this.immich.searchImagesPage({
        cursor: scan.cursor,
        ownerId,
        limit: 1000,
      });
      if (page.nextCursor && page.nextCursor === scan.cursor) {
        throw new UpstreamError(
          'immich',
          'protocol',
          'Immich returned the same search cursor again; scanning stopped to avoid a loop.',
        );
      }
      this.store.applySearchPage(scan.id, {
        items: page.items,
        nextCursor: page.nextCursor,
        force: scan.force,
        model: this.config.openai.model,
        promptVersion: PROMPT_VERSION,
      });
    } catch (error) {
      const message = this.#errorMessage(error);
      this.store.failScan(scan.id, message);
      this.logger.error(`Scan #${scan.id} stopped during enumeration: ${message}`);
    }
    return true;
  }

  async #analyze(asset, runId) {
    try {
      const preview = await this.immich.fetchPreview(asset.immich_id);
      const result = await this.model.classifyImage(preview);
      this.store.completeAnalysis(asset.immich_id, result, { runId });
    } catch (error) {
      const message = this.#errorMessage(error);
      this.store.failAnalysis(asset.immich_id, {
        runId,
        error: message,
        retryable: isRetryableError(error),
        maxAttempts: this.config.worker.maxAnalysisAttempts,
        retryBaseMs: this.config.worker.retryBaseMs,
      });
    }
  }

  /**
   * Perform at most one unit of work. Returns true when work was performed,
   * false when the worker is idle (including waiting for a retry deadline).
   */
  async runOnce() {
    if (await this.#processNextLock()) {
      return true;
    }

    const active = this.store.getActiveScan();
    if (!active || active.state === 'paused') {
      return false;
    }

    let scan = active;
    const wasQueued = scan.state === 'queued';
    if (wasQueued) {
      scan = this.store.markScanRunning(scan.id);
    }

    let ownerId = this.store.getMeta('immich_owner_id');
    if (wasQueued && scan.phase === 'enumerate') {
      try {
        ownerId = await this.#refreshOwner();
      } catch (error) {
        const message = this.#errorMessage(error);
        this.store.failScan(scan.id, message);
        this.logger.error(`Scan #${scan.id} stopped before enumeration: ${message}`);
        return true;
      }
    }

    if (scan.phase === 'enumerate') {
      if (!ownerId) {
        try {
          ownerId = await this.#refreshOwner();
        } catch (error) {
          const message = this.#errorMessage(error);
          this.store.failScan(scan.id, message);
          this.logger.error(`Scan #${scan.id} stopped before enumeration: ${message}`);
          return true;
        }
      }
      return this.#enumerate(scan, ownerId);
    }

    if (scan.phase === 'analyze') {
      const asset = this.store.claimPendingAnalysis();
      if (asset) {
        await this.#analyze(asset, scan.id);
        return true;
      }
      if (this.store.countPendingAnalysis() === 0) {
        this.store.completeScanIfIdle(scan.id);
      }
      return false;
    }

    return false;
  }

  async #loop() {
    while (this.running) {
      let worked = false;
      try {
        worked = await this.runOnce();
      } catch (error) {
        this.logger.error(`Worker loop error: ${this.#errorMessage(error)}`);
      }
      if (!this.running) {
        break;
      }
      if (!worked) {
        await sleep(this.config.worker.pollMs, this.abortController?.signal);
      }
    }
  }

  start() {
    if (this.loopPromise) {
      return this.loopPromise;
    }
    this.running = true;
    this.abortController = new AbortController();
    this.loopPromise = this.#loop().finally(() => {
      this.loopPromise = null;
      this.running = false;
    });
    return this.loopPromise;
  }

  async stop() {
    this.running = false;
    this.abortController?.abort();
    if (this.loopPromise) {
      await this.loopPromise;
    }
  }
}
