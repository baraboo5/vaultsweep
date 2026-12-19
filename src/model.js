import {
  MAX_CATEGORIES,
  PROMPT_VERSION,
  SAFE_CONFIDENCE_FLOOR,
} from './constants.js';
import { UpstreamError } from './errors.js';
import {
  ALLOWED_VERDICTS,
  SYSTEM_PROMPT,
  USER_PROMPT,
} from './prompt.js';
import { redact, truncate } from './util.js';

function modelBadOutput(message) {
  return new UpstreamError('model', 'invalid_output', message, { retryable: true });
}

function extractTextContent(message) {
  const content = message?.content;
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') {
          return part;
        }
        return typeof part?.text === 'string' ? part.text : '';
      })
      .join('');
  }
  return '';
}

function parseJsonObject(content) {
  const text = content.trim();
  if (!text) {
    throw modelBadOutput('The model returned an empty classification.');
  }
  const fenced = text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const attempts = [candidate];
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    attempts.push(candidate.slice(firstBrace, lastBrace + 1));
  }
  for (const attempt of attempts) {
    try {
      const parsed = JSON.parse(attempt);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      // Try the next extraction.
    }
  }
  throw modelBadOutput('The model response did not contain a valid JSON object.');
}

function normalizeCategories(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const raw of value) {
    if (typeof raw !== 'string') {
      continue;
    }
    const category = raw.trim().toLowerCase().replace(/\s+/g, '_').slice(0, 40);
    if (!category || category === 'none' || seen.has(category)) {
      continue;
    }
    seen.add(category);
    result.push(category);
    if (result.length >= MAX_CATEGORIES) {
      break;
    }
  }
  return result;
}

/**
 * Validate the model's JSON and apply the app's conservative screen policy.
 * A model that says "safe" with low confidence is queued as "uncertain".
 */
export function parseClassification(content, { model = '' } = {}) {
  const parsed = parseJsonObject(content);
  const modelVerdict = String(parsed.verdict ?? '').trim().toLowerCase();
  if (!ALLOWED_VERDICTS.includes(modelVerdict)) {
    throw modelBadOutput('The model returned an unsupported verdict.');
  }
  const rawConfidence = typeof parsed.confidence === 'string' ? Number(parsed.confidence) : parsed.confidence;
  if (typeof rawConfidence !== 'number' || !Number.isFinite(rawConfidence) || rawConfidence < 0 || rawConfidence > 1) {
    throw modelBadOutput('The model returned an invalid confidence value.');
  }
  const confidence = Math.round(rawConfidence * 1000) / 1000;
  const categories = normalizeCategories(parsed.categories);
  const reason = truncate(
    typeof parsed.reason === 'string' ? parsed.reason.replace(/\s+/g, ' ').trim() : '',
    300,
  );

  let analysisStatus;
  if (modelVerdict === 'nsfw') {
    analysisStatus = 'flagged';
  } else if (modelVerdict === 'uncertain') {
    analysisStatus = 'uncertain';
  } else if (confidence < SAFE_CONFIDENCE_FLOOR) {
    analysisStatus = 'uncertain';
  } else {
    analysisStatus = 'safe';
  }

  return {
    verdict: analysisStatus,
    modelVerdict,
    confidence,
    categories,
    reason: reason || (analysisStatus === 'uncertain' && modelVerdict === 'safe'
      ? 'Low-confidence safe result; queued for review.'
      : ''),
    model,
    promptVersion: PROMPT_VERSION,
  };
}

function endpointError(service, kind, message, extra = {}) {
  return new UpstreamError(service, kind, message, extra);
}

export class OpenAIClient {
  constructor(config, { fetchImpl = globalThis.fetch } = {}) {
    this.chatUrl = config.openai.chatCompletionsUrl;
    this.model = config.openai.model;
    this.apiKey = config.openai.apiKey;
    this.timeoutMs = config.openai.timeoutMs;
    this.maxTokens = config.openai.maxTokens;
    this.fetchImpl = fetchImpl;
  }

  async #chat(body, { timeoutMs = this.timeoutMs, context = 'classification' } = {}) {
    const headers = {
      'content-type': 'application/json',
      accept: 'application/json',
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    let response;
    try {
      response = await this.fetchImpl(this.chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      const suffix = timedOut
        ? `timed out after ${Math.round(timeoutMs / 1000)}s`
        : `could not be reached (${redact(error?.cause?.code ?? error?.message ?? 'network error', [this.apiKey])})`;
      throw endpointError('model', timedOut ? 'timeout' : 'network', `Local model ${suffix}.`, {
        retryable: true,
        cause: error,
      });
    }
    if (!response.ok) {
      let detail = '';
      try {
        const text = await response.text();
        try {
          const parsed = JSON.parse(text);
          detail = typeof parsed?.error?.message === 'string'
            ? parsed.error.message
            : typeof parsed?.message === 'string'
              ? parsed.message
              : text;
        } catch {
          detail = text;
        }
      } catch {
        // Use the status alone.
      }
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      const kind = response.status === 401 || response.status === 403
        ? 'auth'
        : response.status === 404
          ? 'not_found'
          : response.status === 429
            ? 'rate_limited'
            : response.status >= 500
              ? 'server'
              : 'http';
      const suffix = detail ? `: ${truncate(redact(detail, [this.apiKey]), 300)}` : '';
      throw endpointError(
        'model',
        kind,
        `Local model request failed (HTTP ${response.status})${suffix}`,
        { status: response.status, retryable },
      );
    }
    let data;
    try {
      data = await response.json();
    } catch (error) {
      throw endpointError('model', 'invalid_response', 'Local model returned invalid JSON.', {
        retryable: true,
        cause: error,
      });
    }
    if (!Array.isArray(data?.choices) || data.choices.length === 0) {
      throw endpointError('model', 'invalid_response', 'Local model response did not contain a choice.', {
        status: response.status,
        retryable: true,
      });
    }
    return { data, response };
  }

  async testConnection() {
    const body = {
      model: this.model,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      temperature: 0,
      max_tokens: 8,
      stream: false,
    };
    const { data } = await this.#chat(body, { context: 'connection test' });
    const text = extractTextContent(data.choices[0]?.message).trim();
    if (!text) {
      throw endpointError('model', 'invalid_response', 'Local model connection test returned no text.', {
        retryable: false,
      });
    }
    return { ok: true, model: this.model, reply: truncate(text, 80) };
  }

  async classifyImage({ buffer, contentType }) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw endpointError('model', 'usage', 'An image buffer is required for classification.');
    }
    if (typeof contentType !== 'string' || !contentType.startsWith('image/')) {
      throw endpointError('model', 'usage', 'A valid image content type is required for classification.');
    }
    const dataUrl = `data:${contentType};base64,${buffer.toString('base64')}`;
    const body = {
      model: this.model,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: [
            { type: 'text', text: USER_PROMPT },
            { type: 'image_url', image_url: { url: dataUrl } },
          ],
        },
      ],
      temperature: 0,
      max_tokens: this.maxTokens,
      stream: false,
    };
    const { data } = await this.#chat(body);
    const content = extractTextContent(data.choices[0]?.message);
    const classification = parseClassification(content, { model: this.model });
    return classification;
  }
}
