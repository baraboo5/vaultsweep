import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROMPT_VERSION } from './constants.js';
import { UpstreamError, isRetryableError } from './errors.js';
import { combineFrameClassifications } from './model.js';
import { asErrorMessage, redact, sleep, truncate } from './util.js';
import { VideoProcessor } from './video.js';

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
    videoProcessor = new VideoProcessor(),
  }) {
    this.store = store;
    this.immich = immich;
    this.model = model;
    this.config = config;
    this.logger = logger ?? SILENT_LOGGER;
    this.now = now;
    this.videoProcessor = videoProcessor;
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
      const page = await this.immich.searchMediaPage({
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

  #videoSettings() {
    const video = this.config.video ?? {};
    return {
      frameCount: video.frameCount ?? 6,
      frameWidth: video.frameWidth ?? 1280,
      maxBytes: video.maxBytes ?? 512 * 1024 * 1024,
      downloadTimeoutMs: video.downloadTimeoutMs ?? 300000,
      frameTimeoutMs: video.frameTimeoutMs ?? 30000,
    };
  }

  async #analyzeVideo(asset) {
    const settings = this.#videoSettings();
    const workDir = await mkdtemp(join(tmpdir(), 'vaultsweep-video-'));
    try {
      const filePath = join(workDir, 'source-video');
      await this.immich.downloadVideo(asset.immich_id, filePath, {
        maxBytes: settings.maxBytes,
        timeoutMs: settings.downloadTimeoutMs,
      });
      const extraction = await this.videoProcessor.extractFrames(filePath, {
        count: settings.frameCount,
        width: settings.frameWidth,
        timeoutMs: settings.frameTimeoutMs,
      });
      if (!Array.isArray(extraction?.frames) || extraction.frames.length === 0) {
        throw new UpstreamError('video', 'protocol', 'No video frames could be extracted for analysis.');
      }
      const results = [];
      for (const frame of extraction.frames) {
        results.push(await this.model.classifyImage({
          buffer: frame.buffer,
          contentType: frame.contentType || 'image/jpeg',
        }));
      }
      return combineFrameClassifications(
        results,
        extraction.frames.map((frame) => frame.atSeconds),
      );
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async #analyze(asset, runId) {
    try {
      let result;
      if (asset.media_type === 'VIDEO') {
        result = await this.#analyzeVideo(asset);
      } else {
        const preview = await this.immich.fetchPreview(asset.immich_id);
        result = await this.model.classifyImage(preview);
      }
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
