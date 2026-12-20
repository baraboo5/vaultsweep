import { createWriteStream } from 'node:fs';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  IMMICH_REQUIRED_PERMISSIONS,
  MAX_PREVIEW_BYTES,
} from './constants.js';
import { UpstreamError } from './errors.js';
import { isRetryableStatus, redact, truncate } from './util.js';

export const SCAN_FILTER = {
  type: { in: ['IMAGE', 'VIDEO'] },
  visibility: { notIn: ['locked', 'hidden'] },
  isOffline: { eq: false },
};

function versionParts(data) {
  if (data && typeof data === 'object') {
    const major = Number(data.major);
    const minor = Number(data.minor);
    const patch = Number(data.patch);
    if ([major, minor, patch].every((value) => Number.isFinite(value))) {
      return { major, minor, patch };
    }
  }
  const text = typeof data === 'string' ? data : JSON.stringify(data ?? '');
  const match = text.match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (match) {
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  }
  return null;
}

function normalizedAsset(item, ownerId) {
  if (!item || typeof item !== 'object' || typeof item.id !== 'string') {
    return null;
  }
  if (item.type !== undefined && !['IMAGE', 'VIDEO'].includes(item.type)) {
    return null;
  }
  if (item.ownerId !== undefined && ownerId && item.ownerId !== ownerId) {
    return null;
  }
  if (item.visibility !== undefined && !['timeline', 'archive'].includes(item.visibility)) {
    return null;
  }
  if (item.isOffline === true || item.isTrashed === true) {
    return null;
  }
  const createdAt = item.fileCreatedAt ?? item.createdAt ?? null;
  return {
    id: item.id,
    filename: typeof item.originalFileName === 'string' ? item.originalFileName : '',
    mediaType: item.type === 'VIDEO' ? 'VIDEO' : 'IMAGE',
    createdAt: typeof createdAt === 'string' ? createdAt : null,
    ownerId: typeof item.ownerId === 'string' ? item.ownerId : null,
    visibility: typeof item.visibility === 'string' ? item.visibility : null,
  };
}

export class ImmichClient {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.apiUrl = config.immich.apiUrl;
    this.apiKey = config.immich.apiKey;
    this.timeoutMs = config.immich.timeoutMs;
    this.fetchImpl = fetchImpl;
  }

  async #fetch(path, { method = 'GET', body, headers = {}, timeoutMs = this.timeoutMs } = {}) {
    const url = `${this.apiUrl}${path}`;
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: {
          accept: 'application/json',
          'x-api-key': this.apiKey,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'follow',
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const suffix = timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s`
        : `could not be reached (${redact(error?.cause?.code ?? error?.message ?? 'network error', [this.apiKey])})`;
      throw new UpstreamError('immich', timedOut ? 'timeout' : 'network', `Immich ${suffix}.`, {
        retryable: true,
        cause: error,
      });
    }
    return response;
  }

  async #httpError(response, context) {
    let text = '';
    try {
      text = await response.text();
    } catch {
      // The status code is still enough to classify the error.
    }
    let detail = '';
    try {
      const parsed = JSON.parse(text);
      detail = typeof parsed?.message === 'string'
        ? parsed.message
        : Array.isArray(parsed?.message)
          ? parsed.message.join('; ')
          : '';
    } catch {
      detail = text;
    }
    const kindByStatus = {
      401: 'auth',
      403: 'permission',
      404: 'not_found',
      429: 'rate_limited',
    };
    const kind = kindByStatus[response.status] ?? (response.status >= 500 ? 'server' : 'http');
    const prefix = {
      auth: 'Immich rejected the API key',
      permission: 'Immich denied this API key permission',
      not_found: `${context} was not found in Immich`,
      rate_limited: 'Immich rate-limited the request',
      server: 'Immich reported a server error',
      http: 'Immich request failed',
    }[kind];
    const suffix = detail ? `: ${truncate(redact(detail, [this.apiKey]), 300)}` : '';
    return new UpstreamError(
      'immich',
      kind,
      `${prefix} (HTTP ${response.status})${suffix}`,
      { status: response.status, retryable: isRetryableStatus(response.status) },
    );
  }

  async #readJson(response, context) {
    const text = await response.text();
    if (!text) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      throw new UpstreamError('immich', 'protocol', `Immich returned invalid JSON for ${context}.`, {
        cause: error,
      });
    }
  }

  async #json(path, options = {}) {
    const response = await this.#fetch(path, options);
    if (!response.ok) {
      throw await this.#httpError(response, options.context ?? path);
    }
    return this.#readJson(response, options.context ?? path);
  }

  async getVersion() {
    const data = await this.#json('/server/version', { context: 'server version' });
    const version = versionParts(data);
    if (!version) {
      throw new UpstreamError('immich', 'protocol', 'Immich returned an unrecognized server version.');
    }
    return version;
  }

  async getApiKeyInfo() {
    const data = await this.#json('/api-keys/me', { context: 'current API key' });
    if (!data || typeof data !== 'object') {
      throw new UpstreamError('immich', 'protocol', 'Immich returned an invalid API key response.');
    }
    return {
      name: typeof data.name === 'string' ? data.name : '',
      permissions: Array.isArray(data.permissions) ? data.permissions.filter((p) => typeof p === 'string') : [],
    };
  }

  async getCurrentUser() {
    const data = await this.#json('/users/me', { context: 'current user' });
    if (!data || typeof data.id !== 'string') {
      throw new UpstreamError('immich', 'protocol', 'Immich returned an invalid current-user response.');
    }
    return { id: data.id };
  }

  async diagnose() {
    const errors = [];
    let version = null;
    let versionSupported = false;
    let apiKeyName = '';
    let permissions = [];
    let keyInfoFetched = false;
    let ownerId = null;
    let missingPermissions = [];

    try {
      version = await this.getVersion();
      versionSupported = version.major === 4;
      if (!versionSupported) {
        errors.push(`Immich v4.x is required; this server reports v${version.major}.${version.minor}.${version.patch}.`);
      }
    } catch (error) {
      errors.push(error.message);
    }

    try {
      const info = await this.getApiKeyInfo();
      keyInfoFetched = true;
      apiKeyName = info.name;
      permissions = info.permissions;
      if (!permissions.includes('all')) {
        missingPermissions = IMMICH_REQUIRED_PERMISSIONS.filter((permission) => !permissions.includes(permission));
      }
    } catch (error) {
      errors.push(error.message);
    }

    if (keyInfoFetched && missingPermissions.length === 0) {
      try {
        ownerId = (await this.getCurrentUser()).id;
      } catch (error) {
        errors.push(error.message);
      }
    }

    if (keyInfoFetched && missingPermissions.length > 0) {
      errors.push(`Immich API key is missing: ${missingPermissions.join(', ')}.`);
    }

    return {
      ok:
        errors.length === 0 &&
        versionSupported &&
        missingPermissions.length === 0 &&
        Boolean(ownerId),
      version: version ? `v${version.major}.${version.minor}.${version.patch}` : null,
      versionSupported,
      apiKeyName,
      permissions,
      requiredPermissions: [...IMMICH_REQUIRED_PERMISSIONS],
      missingPermissions,
      ownerId,
      errors,
    };
  }

  /**
   * Search one cursor page of images and videos owned by `ownerId`.
   * The v4 filter excludes locked/hidden media and offline files. The response
   * is also clamped client-side so future server changes cannot broaden it.
   */
  async searchMediaPage({ cursor = null, ownerId, limit = 1000 } = {}) {
    if (!ownerId) {
      throw new UpstreamError('immich', 'usage', 'An owner ID is required before searching Immich.');
    }
    // Immich v4 rejects deprecated flat fields such as `withDeleted` when they
    // are combined with `filter` and `orderBy`. The filter already excludes
    // hidden, locked, and offline items; deleted items are excluded by default.
    const body = {
      filter: SCAN_FILTER,
      orderBy: { field: 'fileCreatedAt', direction: 'desc' },
      size: Math.min(Math.max(Number(limit) || 1000, 1), 1000),
      withStacked: true,
      withExif: false,
      ...(cursor ? { cursor } : {}),
    };
    const data = await this.#json('/search/metadata', {
      method: 'POST',
      body,
      context: 'asset search',
    });
    if (!data || typeof data !== 'object' || !Array.isArray(data.assets?.items)) {
      throw new UpstreamError('immich', 'protocol', 'Immich returned an invalid asset search response.');
    }
    const items = data.assets.items
      .map((item) => normalizedAsset(item, ownerId))
      .filter(Boolean);
    return {
      items,
      nextCursor: typeof data.assets.nextCursor === 'string' && data.assets.nextCursor
        ? data.assets.nextCursor
        : null,
      rawCount: data.assets.items.length,
    };
  }

  async fetchPreview(assetId) {
    if (typeof assetId !== 'string' || !assetId) {
      throw new UpstreamError('immich', 'usage', 'A valid asset ID is required.');
    }
    const path = `/assets/${encodeURIComponent(assetId)}/thumbnail?size=preview`;
    const response = await this.#fetch(path, {
      headers: { accept: 'image/*' },
    });
    if (!response.ok) {
      throw await this.#httpError(response, `preview for asset ${assetId}`);
    }
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (!contentType.startsWith('image/')) {
      throw new UpstreamError('immich', 'protocol', `Immich returned a non-image preview for asset ${assetId}.`);
    }
    const declaredLength = Number(response.headers.get('content-length') ?? 0);
    if (declaredLength > MAX_PREVIEW_BYTES) {
      throw new UpstreamError('immich', 'too_large', `Preview for asset ${assetId} is too large to analyze.`);
    }
    let buffer;
    try {
      buffer = Buffer.from(await response.arrayBuffer());
    } catch (error) {
      throw new UpstreamError('immich', 'network', 'Could not read the image preview from Immich.', {
        retryable: true,
        cause: error,
      });
    }
    if (buffer.length === 0) {
      throw new UpstreamError('immich', 'protocol', `Immich returned an empty preview for asset ${assetId}.`);
    }
    if (buffer.length > MAX_PREVIEW_BYTES) {
      throw new UpstreamError('immich', 'too_large', `Preview for asset ${assetId} is too large to analyze.`);
    }
    return { buffer, contentType };
  }

  async downloadVideo(assetId, destinationPath, {
    maxBytes = 512 * 1024 * 1024,
    timeoutMs = this.timeoutMs,
  } = {}) {
    if (typeof assetId !== 'string' || !assetId) {
      throw new UpstreamError('immich', 'usage', 'A valid asset ID is required.');
    }
    if (typeof destinationPath !== 'string' || !destinationPath) {
      throw new UpstreamError('immich', 'usage', 'A destination path is required for video analysis.');
    }
    const response = await this.#fetch(
      `/assets/${encodeURIComponent(assetId)}/video/playback`,
      {
        headers: { accept: 'video/*, application/octet-stream' },
        timeoutMs,
      },
    );
    if (!response.ok) {
      throw await this.#httpError(response, `video for asset ${assetId}`);
    }
    if (!response.body) {
      throw new UpstreamError('immich', 'protocol', `Immich returned an empty video stream for asset ${assetId}.`);
    }
    const limitLabel = `${Math.max(1, Math.round(maxBytes / (1024 * 1024)))} MB`;
    const declaredLength = Number(response.headers.get('content-length') ?? 0);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new UpstreamError(
        'immich',
        'too_large',
        `Video for asset ${assetId} is larger than the ${limitLabel} analysis limit.`,
      );
    }
    let received = 0;
    const limiter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > maxBytes) {
          callback(new UpstreamError(
            'immich',
            'too_large',
            `Video for asset ${assetId} is larger than the ${limitLabel} analysis limit.`,
          ));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(
        Readable.fromWeb(response.body),
        limiter,
        createWriteStream(destinationPath, { flags: 'wx', mode: 0o600 }),
      );
    } catch (error) {
      if (error instanceof UpstreamError) {
        throw error;
      }
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new UpstreamError(
        'immich',
        timedOut ? 'timeout' : 'network',
        timedOut
          ? `Video download for asset ${assetId} timed out after ${Math.round(timeoutMs / 1000)}s.`
          : `Could not download video for asset ${assetId}.`,
        { retryable: true, cause: error },
      );
    }
    if (received === 0) {
      throw new UpstreamError('immich', 'protocol', `Immich returned an empty video for asset ${assetId}.`);
    }
    return { bytes: received };
  }

  async lockAssets(ids) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.some((id) => typeof id !== 'string' || !id)) {
      throw new UpstreamError('immich', 'usage', 'At least one asset ID is required to lock assets.');
    }
    const response = await this.#fetch('/assets', {
      method: 'PATCH',
      body: { ids, visibility: 'locked' },
    });
    if (!response.ok) {
      throw await this.#httpError(response, 'asset update');
    }
    // Drain the response body so the connection can be reused; 204 is expected.
    try {
      await response.arrayBuffer();
    } catch {
      // The write already succeeded according to the status code.
    }
  }
}
