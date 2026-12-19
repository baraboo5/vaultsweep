export const APP_NAME = 'VaultSweep';
export const APP_VERSION = '0.1.0';
export const DB_FILENAME = 'vaultsweep.db';

export const PROMPT_VERSION = 'nsfw-screen-v1';

export const ANALYSIS_STATUSES = [
  'pending',
  'analyzing',
  'safe',
  'flagged',
  'uncertain',
  'error',
];

export const REVIEW_STATUSES = [
  'pending',
  'kept',
  'lock_queued',
  'locked',
  'lock_failed',
];

export const SCAN_STATES = ['queued', 'running', 'paused', 'completed', 'failed', 'cancelled'];
export const SCAN_PHASES = ['enumerate', 'analyze', 'done'];

export const IMAGE_PREVIEW_SIZE = 'preview';
export const DEFAULT_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_LOGIN_FAILURES = 8;
export const LOGIN_FAILURE_WINDOW_MS = 10 * 60 * 1000;
export const MAX_JSON_BODY_BYTES = 64 * 1024;
export const MAX_CATEGORIES = 6;
