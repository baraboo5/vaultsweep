import { PROMPT_VERSION } from './constants.js';
import { getMeta, setMeta, withTransaction } from './db.js';
import { nowIso, safeJsonParse } from './util.js';

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

function mapAsset(row) {
  if (!row) {
    return null;
  }
  const { categories_json: categoriesJson, ...rest } = row;
  return {
    ...rest,
    categories: safeJsonParse(categoriesJson, []),
  };
}

function mapScan(row) {
  if (!row) {
    return null;
  }
  return { ...row, force: Boolean(row.force) };
}

export class Store {
  constructor(db, { now = () => Date.now() } = {}) {
    this.db = db;
    this.now = now;
  }

  #timestamp() {
    return nowIso(this.now());
  }

  getMeta(key) {
    return getMeta(this.db, key);
  }

  setMeta(key, value) {
    setMeta(this.db, key, value);
  }

  getScan(id) {
    return mapScan(this.db.prepare('SELECT * FROM scan_runs WHERE id = ?').get(id));
  }

  getActiveScan() {
    return mapScan(
      this.db
        .prepare(
          "SELECT * FROM scan_runs WHERE state IN ('queued', 'running', 'paused') ORDER BY id DESC LIMIT 1",
        )
        .get(),
    );
  }

  getCurrentScan() {
    return mapScan(
      this.db
        .prepare(
          "SELECT * FROM scan_runs WHERE state IN ('queued', 'running', 'paused', 'failed') ORDER BY id DESC LIMIT 1",
        )
        .get(),
    );
  }

  getLatestScan() {
    return mapScan(this.db.prepare('SELECT * FROM scan_runs ORDER BY id DESC LIMIT 1').get());
  }

  createScan({ force = false } = {}) {
    return withTransaction(this.db, () => {
      if (this.getCurrentScan()) {
        throw new StoreError(
          'SCAN_ACTIVE',
          'A scan is already running, paused, or waiting to be retried. Resume it or cancel it first.',
        );
      }
      const nowTs = this.#timestamp();
      const result = this.db
        .prepare(
          `INSERT INTO scan_runs
            (state, phase, force, created_at, updated_at)
           VALUES ('queued', 'enumerate', ?, ?, ?)`,
        )
        .run(force ? 1 : 0, nowTs, nowTs);
      return this.getScan(Number(result.lastInsertRowid));
    });
  }

  #ensureAnalysisRun() {
    const current = this.getCurrentScan();
    if (current) {
      if (current.state === 'failed') {
        const nowTs = this.#timestamp();
        this.db
          .prepare(
            `UPDATE scan_runs
                SET state = 'queued', error = NULL, finished_at = NULL, updated_at = ?
              WHERE id = ?`,
          )
          .run(nowTs, current.id);
        return this.getScan(current.id);
      }
      return current;
    }
    const nowTs = this.#timestamp();
    const result = this.db
      .prepare(
        `INSERT INTO scan_runs
          (state, phase, force, created_at, updated_at)
         VALUES ('queued', 'analyze', 0, ?, ?)`,
      )
      .run(nowTs, nowTs);
    return this.getScan(Number(result.lastInsertRowid));
  }

  markScanRunning(id) {
    const nowTs = this.#timestamp();
    this.db
      .prepare(
        `UPDATE scan_runs
           SET state = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
         WHERE id = ? AND state = 'queued'`,
      )
      .run(nowTs, nowTs, id);
    return this.getScan(id);
  }

  applySearchPage(
    runId,
    { items, nextCursor, force = false, model, promptVersion = PROMPT_VERSION },
  ) {
    return withTransaction(this.db, () => {
      const run = this.getScan(runId);
      if (!run) {
        throw new StoreError('SCAN_MISSING', 'The scan no longer exists.');
      }
      const nowTs = this.#timestamp();
      const getExisting = this.db.prepare(
        'SELECT immich_id, filename, media_type, created_at, analysis_status, review_status, model, prompt_version FROM assets WHERE immich_id = ?',
      );
      const insert = this.db.prepare(
        `INSERT INTO assets
          (immich_id, filename, media_type, created_at, analysis_status, review_status, first_seen_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', 'pending', ?, ?)`,
      );
      const updateMetadata = this.db.prepare(
        'UPDATE assets SET filename = ?, media_type = ?, created_at = ?, updated_at = ? WHERE immich_id = ?',
      );
      const resetAnalysis = this.db.prepare(
        `UPDATE assets
            SET analysis_status = 'pending',
                verdict = NULL,
                confidence = NULL,
                categories_json = '[]',
                reason = '',
                model = '',
                prompt_version = '',
                analyzed_at = NULL,
                analysis_attempts = 0,
                next_attempt_at = NULL,
                last_error = NULL,
                updated_at = ?
          WHERE immich_id = ?`,
      );

      for (const item of items) {
        const existing = getExisting.get(item.id);
        const mediaType = item.mediaType === 'VIDEO' ? 'VIDEO' : 'IMAGE';
        if (!existing) {
          insert.run(item.id, item.filename ?? '', mediaType, item.createdAt ?? null, nowTs, nowTs);
          continue;
        }
        updateMetadata.run(
          item.filename || existing.filename || '',
          mediaType,
          item.createdAt ?? existing.created_at ?? null,
          nowTs,
          item.id,
        );
        if (existing.review_status !== 'pending') {
          continue;
        }
        const policyChanged =
          existing.model !== model || existing.prompt_version !== promptVersion;
        if (force || policyChanged) {
          resetAnalysis.run(nowTs, item.id);
        }
      }

      const phase = nextCursor ? 'enumerate' : 'analyze';
      this.db
        .prepare(
          `UPDATE scan_runs
              SET cursor = ?, discovered = discovered + ?, phase = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(nextCursor, items.length, phase, nowTs, runId);
      return this.getScan(runId);
    });
  }

  claimPendingAnalysis() {
    return withTransaction(this.db, () => {
      const nowTs = this.#timestamp();
      const row = this.db
        .prepare(
          `SELECT * FROM assets
            WHERE analysis_status = 'pending'
              AND review_status = 'pending'
              AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            ORDER BY COALESCE(created_at, '') ASC, immich_id ASC
            LIMIT 1`,
        )
        .get(nowTs);
      if (!row) {
        return null;
      }
      const result = this.db
        .prepare(
          `UPDATE assets
              SET analysis_status = 'analyzing',
                  analysis_attempts = analysis_attempts + 1,
                  next_attempt_at = NULL,
                  last_error = NULL,
                  updated_at = ?
            WHERE immich_id = ? AND analysis_status = 'pending'`,
        )
        .run(nowTs, row.immich_id);
      if (Number(result.changes) !== 1) {
        return null;
      }
      return this.getAsset(row.immich_id);
    });
  }

  completeAnalysis(assetId, result, { runId = null } = {}) {
    return withTransaction(this.db, () => {
      const nowTs = this.#timestamp();
      const status = result.verdict;
      if (!['safe', 'flagged', 'uncertain'].includes(status)) {
        throw new StoreError('ANALYSIS_INVALID', 'Unexpected analysis verdict.');
      }
      const update = this.db
        .prepare(
          `UPDATE assets
              SET analysis_status = ?,
                  verdict = ?,
                  confidence = ?,
                  categories_json = ?,
                  reason = ?,
                  model = ?,
                  prompt_version = ?,
                  analyzed_at = ?,
                  analysis_attempts = CASE WHEN analysis_attempts = 0 THEN 1 ELSE analysis_attempts END,
                  next_attempt_at = NULL,
                  last_error = NULL,
                  review_status = CASE WHEN review_status = 'locked' THEN 'locked' ELSE 'pending' END,
                  updated_at = ?
            WHERE immich_id = ?`,
        )
        .run(
          status,
          status,
          result.confidence,
          JSON.stringify(result.categories ?? []),
          result.reason ?? '',
          result.model ?? '',
          result.promptVersion ?? PROMPT_VERSION,
          nowTs,
          nowTs,
          assetId,
        );
      if (Number(update.changes) !== 1) {
        throw new StoreError('ASSET_MISSING', 'The asset disappeared while it was analyzed.');
      }
      if (runId) {
        this.db
          .prepare(
            `UPDATE scan_runs
                SET analyzed = analyzed + 1,
                    flagged = flagged + ?,
                    uncertain = uncertain + ?,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(status === 'flagged' ? 1 : 0, status === 'uncertain' ? 1 : 0, nowTs, runId);
      }
      return this.getAsset(assetId);
    });
  }

  failAnalysis(
    assetId,
    { runId = null, error, retryable = false, maxAttempts = 2, retryBaseMs = 2000 },
  ) {
    return withTransaction(this.db, () => {
      const row = this.db
        .prepare('SELECT * FROM assets WHERE immich_id = ?')
        .get(assetId);
      if (!row) {
        return null;
      }
      const nowMs = this.now();
      const nowTs = nowIso(nowMs);
      const attempts = Number(row.analysis_attempts);
      const canRetry = retryable && attempts < maxAttempts;
      if (canRetry) {
        const delay = Math.min(
          Math.max(0, Number(retryBaseMs)) * 2 ** Math.max(0, attempts - 1),
          5 * 60 * 1000,
        );
        this.db
          .prepare(
            `UPDATE assets
                SET analysis_status = 'pending',
                    next_attempt_at = ?,
                    last_error = ?,
                    updated_at = ?
              WHERE immich_id = ?`,
          )
          .run(nowIso(nowMs + delay), error, nowTs, assetId);
        return this.getAsset(assetId);
      }

      this.db
        .prepare(
          `UPDATE assets
              SET analysis_status = 'error',
                  verdict = NULL,
                  confidence = NULL,
                  categories_json = '[]',
                  reason = '',
                  analyzed_at = ?,
                  next_attempt_at = NULL,
                  last_error = ?,
                  updated_at = ?
            WHERE immich_id = ?`,
        )
        .run(nowTs, error, nowTs, assetId);
      if (runId) {
        this.db
          .prepare(
            `UPDATE scan_runs
                SET analyzed = analyzed + 1,
                    errors = errors + 1,
                    updated_at = ?
              WHERE id = ?`,
          )
          .run(nowTs, runId);
      }
      return this.getAsset(assetId);
    });
  }

  countPendingAnalysis() {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM assets
          WHERE analysis_status IN ('pending', 'analyzing')`,
      )
      .get();
    return Number(row?.count ?? 0);
  }

  completeScanIfIdle(id) {
    return withTransaction(this.db, () => {
      const run = this.getScan(id);
      if (!run || run.phase !== 'analyze' || !['queued', 'running'].includes(run.state)) {
        return false;
      }
      if (this.countPendingAnalysis() !== 0) {
        return false;
      }
      const nowTs = this.#timestamp();
      this.db
        .prepare(
          `UPDATE scan_runs
              SET state = 'completed', phase = 'done', finished_at = ?, updated_at = ?, error = NULL
            WHERE id = ?`,
        )
        .run(nowTs, nowTs, id);
      return true;
    });
  }

  failScan(id, error) {
    const nowTs = this.#timestamp();
    this.db
      .prepare(
        `UPDATE scan_runs
            SET state = 'failed', error = ?, finished_at = ?, updated_at = ?
          WHERE id = ? AND state IN ('queued', 'running')`,
      )
      .run(error, nowTs, nowTs, id);
    return this.getScan(id);
  }

  pauseScan() {
    return withTransaction(this.db, () => {
      const active = this.getActiveScan();
      if (!active || !['queued', 'running'].includes(active.state)) {
        return null;
      }
      const nowTs = this.#timestamp();
      this.db
        .prepare(
          `UPDATE scan_runs SET state = 'paused', updated_at = ?
            WHERE id = ? AND state IN ('queued', 'running')`,
        )
        .run(nowTs, active.id);
      return this.getScan(active.id);
    });
  }

  resumeScan() {
    return withTransaction(this.db, () => {
      const active = this.getCurrentScan();
      if (!active || !['paused', 'failed'].includes(active.state)) {
        return null;
      }
      const nowTs = this.#timestamp();
      this.db
        .prepare(
          `UPDATE scan_runs
              SET state = 'queued', error = NULL, finished_at = NULL, updated_at = ?
            WHERE id = ?`,
        )
        .run(nowTs, active.id);
      return this.getScan(active.id);
    });
  }

  cancelScan() {
    return withTransaction(this.db, () => {
      const active = this.getCurrentScan();
      if (!active) {
        return null;
      }
      const nowTs = this.#timestamp();
      this.db
        .prepare(
          `UPDATE scan_runs
              SET state = 'cancelled', finished_at = ?, updated_at = ?
            WHERE id = ?`,
        )
        .run(nowTs, nowTs, active.id);
      return this.getScan(active.id);
    });
  }

  nextQueuedLock() {
    return mapAsset(
      this.db
        .prepare(
          `SELECT * FROM assets
            WHERE review_status = 'lock_queued'
            ORDER BY COALESCE(lock_requested_at, '') ASC, immich_id ASC
            LIMIT 1`,
        )
        .get(),
    );
  }

  markLocked(assetId) {
    const nowTs = this.#timestamp();
    const result = this.db
      .prepare(
        `UPDATE assets
            SET review_status = 'locked', locked_at = ?, lock_error = NULL, updated_at = ?
          WHERE immich_id = ? AND review_status = 'lock_queued'`,
      )
      .run(nowTs, nowTs, assetId);
    return Number(result.changes) === 1;
  }

  markLockFailed(assetId, error) {
    const nowTs = this.#timestamp();
    const result = this.db
      .prepare(
        `UPDATE assets
            SET review_status = 'lock_failed', lock_error = ?, updated_at = ?
          WHERE immich_id = ? AND review_status = 'lock_queued'`,
      )
      .run(error, nowTs, assetId);
    return Number(result.changes) === 1;
  }

  getAsset(assetId) {
    return mapAsset(this.db.prepare('SELECT * FROM assets WHERE immich_id = ?').get(assetId));
  }

  keepAssets(ids) {
    return withTransaction(this.db, () => {
      const nowTs = this.#timestamp();
      const statement = this.db.prepare(
        `UPDATE assets
            SET review_status = 'kept', lock_error = NULL, updated_at = ?
          WHERE immich_id = ?
            AND review_status IN ('pending', 'lock_failed')
            AND analysis_status IN ('flagged', 'uncertain')`,
      );
      let kept = 0;
      let skipped = 0;
      for (const id of ids) {
        const result = statement.run(nowTs, id);
        if (Number(result.changes) === 1) {
          kept += 1;
        } else {
          skipped += 1;
        }
      }
      return { kept, skipped, requested: ids.length };
    });
  }

  queueLockAssets(ids) {
    return withTransaction(this.db, () => {
      const nowTs = this.#timestamp();
      const get = this.db.prepare('SELECT * FROM assets WHERE immich_id = ?');
      const update = this.db.prepare(
        `UPDATE assets
            SET review_status = 'lock_queued',
                lock_requested_at = ?,
                lock_error = NULL,
                updated_at = ?
          WHERE immich_id = ?
            AND review_status IN ('pending', 'lock_failed')
            AND analysis_status IN ('flagged', 'uncertain')`,
      );
      const summary = {
        requested: ids.length,
        queued: 0,
        alreadyQueued: 0,
        alreadyLocked: 0,
        skipped: 0,
      };
      for (const id of ids) {
        const row = get.get(id);
        if (!row) {
          summary.skipped += 1;
          continue;
        }
        if (row.review_status === 'locked') {
          summary.alreadyLocked += 1;
          continue;
        }
        if (row.review_status === 'lock_queued') {
          summary.alreadyQueued += 1;
          continue;
        }
        const result = update.run(nowTs, nowTs, id);
        if (Number(result.changes) === 1) {
          summary.queued += 1;
        } else {
          summary.skipped += 1;
        }
      }
      return summary;
    });
  }

  returnKeptToQueue(assetId) {
    const nowTs = this.#timestamp();
    const result = this.db
      .prepare(
        `UPDATE assets
            SET review_status = 'pending', updated_at = ?
          WHERE immich_id = ?
            AND review_status = 'kept'
            AND analysis_status IN ('flagged', 'uncertain')`,
      )
      .run(nowTs, assetId);
    return Number(result.changes) === 1;
  }

  requeueFailedAnalysis(assetId) {
    return withTransaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM assets WHERE immich_id = ?').get(assetId);
      if (!row || row.analysis_status !== 'error' || row.review_status !== 'pending') {
        return { requeued: false, run: null };
      }
      const nowTs = this.#timestamp();
      this.db
        .prepare(
          `UPDATE assets
              SET analysis_status = 'pending',
                  verdict = NULL,
                  confidence = NULL,
                  categories_json = '[]',
                  reason = '',
                  analyzed_at = NULL,
                  analysis_attempts = 0,
                  next_attempt_at = NULL,
                  last_error = NULL,
                  updated_at = ?
            WHERE immich_id = ?`,
        )
        .run(nowTs, assetId);
      const run = this.#ensureAnalysisRun();
      return { requeued: true, run };
    });
  }

  reconcileOnStartup() {
    return withTransaction(this.db, () => {
      const run = this.getCurrentScan();
      if (run && (run.state === 'queued' || run.state === 'running')) {
        const nowTs = this.#timestamp();
        this.db
          .prepare("UPDATE scan_runs SET state = 'queued', updated_at = ? WHERE id = ?")
          .run(nowTs, run.id);
      }
      const nowTs = this.#timestamp();
      const reset = this.db
        .prepare(
          `UPDATE assets
              SET analysis_status = 'pending', next_attempt_at = ?, updated_at = ?
            WHERE analysis_status = 'analyzing'`,
        )
        .run(nowTs, nowTs);
      return { resetInterruptedAnalyses: Number(reset.changes) };
    });
  }

  getCounts() {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS tracked,
           COALESCE(SUM(CASE WHEN review_status = 'pending' AND analysis_status = 'flagged' THEN 1 ELSE 0 END), 0) AS flaggedPending,
           COALESCE(SUM(CASE WHEN review_status = 'pending' AND analysis_status = 'uncertain' THEN 1 ELSE 0 END), 0) AS uncertainPending,
           COALESCE(SUM(CASE WHEN analysis_status = 'safe' AND review_status != 'locked' THEN 1 ELSE 0 END), 0) AS safe,
           COALESCE(SUM(CASE WHEN review_status = 'locked' THEN 1 ELSE 0 END), 0) AS locked,
           COALESCE(SUM(CASE WHEN review_status = 'kept' THEN 1 ELSE 0 END), 0) AS kept,
           COALESCE(SUM(CASE WHEN review_status = 'lock_queued' THEN 1 ELSE 0 END), 0) AS lockQueued,
           COALESCE(SUM(CASE WHEN review_status = 'lock_failed' THEN 1 ELSE 0 END), 0) AS lockFailed,
           COALESCE(SUM(CASE WHEN analysis_status = 'error' AND review_status = 'pending' THEN 1 ELSE 0 END), 0) AS analysisErrors,
           COALESCE(SUM(CASE WHEN analysis_status IN ('pending', 'analyzing') THEN 1 ELSE 0 END), 0) AS awaitingAnalysis
         FROM assets`,
      )
      .get();
    const counts = {
      tracked: Number(row.tracked),
      flaggedPending: Number(row.flaggedPending),
      uncertainPending: Number(row.uncertainPending),
      pendingReview: Number(row.flaggedPending) + Number(row.uncertainPending),
      safe: Number(row.safe),
      locked: Number(row.locked),
      kept: Number(row.kept),
      lockQueued: Number(row.lockQueued),
      lockFailed: Number(row.lockFailed),
      analysisErrors: Number(row.analysisErrors),
      needsAttention: Number(row.lockFailed) + Number(row.analysisErrors),
      awaitingAnalysis: Number(row.awaitingAnalysis),
    };
    return counts;
  }

  listReviewQueue({ verdict = null, limit = 48, offset = 0 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 48, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    const conditions = ["review_status = 'pending'", "analysis_status IN ('flagged', 'uncertain')"];
    const params = [];
    if (verdict === 'flagged' || verdict === 'uncertain') {
      conditions.push('analysis_status = ?');
      params.push(verdict);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM assets
          WHERE ${conditions.join(' AND ')}
          ORDER BY CASE analysis_status WHEN 'flagged' THEN 0 ELSE 1 END,
                   confidence DESC,
                   COALESCE(created_at, '') DESC,
                   immich_id ASC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, safeLimit, safeOffset);
    return rows.map(mapAsset);
  }

  countReviewQueue({ verdict = null } = {}) {
    const conditions = ["review_status = 'pending'", "analysis_status IN ('flagged', 'uncertain')"];
    const params = [];
    if (verdict === 'flagged' || verdict === 'uncertain') {
      conditions.push('analysis_status = ?');
      params.push(verdict);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS count FROM assets WHERE ${conditions.join(' AND ')}`)
      .get(...params);
    return Number(row?.count ?? 0);
  }

  listActivity({ filter = 'all', limit = 50, offset = 0 } = {}) {
    const filters = {
      all: "(review_status IN ('locked', 'kept', 'lock_failed') OR analysis_status = 'error')",
      locked: "review_status = 'locked'",
      kept: "review_status = 'kept'",
      needs_attention: "(review_status = 'lock_failed' OR analysis_status = 'error')",
    };
    const where = filters[filter] ?? filters.all;
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    return this.db
      .prepare(
        `SELECT * FROM assets
          WHERE ${where}
          ORDER BY updated_at DESC, immich_id DESC
          LIMIT ? OFFSET ?`,
      )
      .all(safeLimit, safeOffset)
      .map(mapAsset);
  }

  countActivity(filter = 'all') {
    const filters = {
      all: "(review_status IN ('locked', 'kept', 'lock_failed') OR analysis_status = 'error')",
      locked: "review_status = 'locked'",
      kept: "review_status = 'kept'",
      needs_attention: "(review_status = 'lock_failed' OR analysis_status = 'error')",
    };
    const where = filters[filter] ?? filters.all;
    return Number(this.db.prepare(`SELECT COUNT(*) AS count FROM assets WHERE ${where}`).get().count);
  }

  deleteStaleSessions(nowMs) {
    const cutoff = nowIso(nowMs);
    return Number(
      this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(cutoff).changes,
    );
  }
}

export function uniqueIds(ids, { max = 500 } = {}) {
  if (!Array.isArray(ids)) {
    throw new StoreError('VALIDATION', 'IDs must be an array.');
  }
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id.trim().length > 0))];
  if (unique.length === 0) {
    throw new StoreError('VALIDATION', 'At least one asset ID is required.');
  }
  if (unique.length > max) {
    throw new StoreError('VALIDATION', `At most ${max} asset IDs can be changed at once.`);
  }
  return unique;
}
