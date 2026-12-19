import test from 'node:test';
import assert from 'node:assert/strict';
import { OpenAIClient, parseClassification } from '../src/model.js';
import { UpstreamError } from '../src/errors.js';
import { readJsonBody, sendJson, startHttpServer } from './helpers.js';

function clientFor(url, overrides = {}) {
  return new OpenAIClient({
    openai: {
      chatCompletionsUrl: `${url}/v1/chat/completions`,
      model: 'test-vision-model',
      apiKey: '',
      timeoutMs: 5000,
      maxTokens: 300,
      ...overrides,
    },
  });
}

function completion(content) {
  return {
    choices: [{ index: 0, message: { role: 'assistant', content } }],
  };
}

test('parseClassification maps model verdicts and sanitizes fields', () => {
  const result = parseClassification(
    JSON.stringify({
      verdict: 'nsfw',
      confidence: 0.94,
      categories: ['Explicit Nudity', 'none', 'explicit_nudity', 12],
      reason: '  Visible   explicit content.  ',
    }),
    { model: 'test-vision-model' },
  );
  assert.equal(result.verdict, 'flagged');
  assert.equal(result.modelVerdict, 'nsfw');
  assert.equal(result.confidence, 0.94);
  assert.deepEqual(result.categories, ['explicit_nudity']);
  assert.equal(result.reason, 'Visible explicit content.');
  assert.equal(result.model, 'test-vision-model');
});

test('parseClassification accepts fenced JSON and low-confidence safe becomes uncertain', () => {
  const fenced = parseClassification(
    '```json\n{"verdict":"safe","confidence":0.35,"categories":[],"reason":""}\n```',
  );
  assert.equal(fenced.verdict, 'uncertain');
  assert.equal(fenced.modelVerdict, 'safe');
  assert.match(fenced.reason, /Low-confidence safe result/);

  const confident = parseClassification('{"verdict":"safe","confidence":0.9,"categories":["none"],"reason":"Portrait."}');
  assert.equal(confident.verdict, 'safe');
  const uncertain = parseClassification('{"verdict":"uncertain","confidence":0.7,"categories":[],"reason":"Too blurry."}');
  assert.equal(uncertain.verdict, 'uncertain');
});

test('parseClassification rejects malformed or out-of-range output', () => {
  const invalid = [
    '',
    'not json',
    '{"verdict":"maybe","confidence":0.9}',
    '{"verdict":"safe","confidence":1.2}',
    '{"verdict":"safe","confidence":"not a number"}',
    '[]',
  ];
  for (const content of invalid) {
    assert.throws(
      () => parseClassification(content),
      (error) => error instanceof UpstreamError && error.kind === 'invalid_output' && error.retryable === true,
    );
  }
});

test('classifyImage sends one vision chat-completions request with a base64 data URL', async (t) => {
  let captured;
  const server = await startHttpServer(async (req, res) => {
    captured = { method: req.method, path: req.url, body: await readJsonBody(req) };
    const messageContent = [
      { type: 'text', text: '{"verdict":"nsfw","confidence":0.91,"categories":["explicit_nudity"],"reason":"Explicit image."}' },
    ];
    return sendJson(res, 200, completion(messageContent));
  });
  t.after(server.close);

  const bytes = Buffer.from([1, 2, 3, 4]);
  const result = await clientFor(server.url).classifyImage({ buffer: bytes, contentType: 'image/jpeg' });
  assert.equal(captured.method, 'POST');
  assert.equal(captured.path, '/v1/chat/completions');
  assert.equal(captured.body.model, 'test-vision-model');
  assert.equal(captured.body.temperature, 0);
  assert.equal(captured.body.max_tokens, 300);
  assert.equal(captured.body.stream, false);
  assert.equal(captured.body.messages[0].role, 'system');
  assert.match(captured.body.messages[0].content, /Return ONLY one JSON object/);
  const userContent = captured.body.messages[1].content;
  assert.equal(userContent[0].type, 'text');
  assert.equal(userContent[1].type, 'image_url');
  assert.equal(userContent[1].image_url.url, `data:image/jpeg;base64,${bytes.toString('base64')}`);
  assert.equal(result.verdict, 'flagged');
  assert.equal(result.model, 'test-vision-model');
});

test('classifyImage adds bearer auth only when an API key is configured', async (t) => {
  const authHeaders = [];
  const server = await startHttpServer(async (req, res) => {
    authHeaders.push(req.headers.authorization ?? null);
    return sendJson(res, 200, completion('{"verdict":"safe","confidence":0.95,"categories":[],"reason":"Portrait."}'));
  });
  t.after(server.close);

  await clientFor(server.url).classifyImage({ buffer: Buffer.from('x'), contentType: 'image/png' });
  await clientFor(server.url, { apiKey: 'model-secret' }).classifyImage({
    buffer: Buffer.from('x'),
    contentType: 'image/png',
  });
  assert.deepEqual(authHeaders, [null, 'Bearer model-secret']);
});

test('model errors are classified, retryable when appropriate, and redact the API key', async (t) => {
  let status = 429;
  let body = { message: 'slow down' };
  const server = await startHttpServer(async (req, res) => sendJson(res, status, body));
  t.after(server.close);
  const client = clientFor(server.url, { apiKey: 'model-secret' });

  await assert.rejects(
    () => client.classifyImage({ buffer: Buffer.from('x'), contentType: 'image/jpeg' }),
    (error) => error instanceof UpstreamError && error.kind === 'rate_limited' && error.retryable === true,
  );
  status = 401;
  body = { error: { message: 'bad key model-secret' } };
  await assert.rejects(
    () => client.classifyImage({ buffer: Buffer.from('x'), contentType: 'image/jpeg' }),
    (error) => {
      assert.ok(error instanceof UpstreamError);
      assert.equal(error.kind, 'auth');
      assert.equal(error.retryable, false);
      assert.doesNotMatch(error.message, /model-secret/);
      return true;
    },
  );
  status = 200;
  body = { choices: [] };
  await assert.rejects(
    () => client.testConnection(),
    (error) => error instanceof UpstreamError && error.kind === 'invalid_response' && error.retryable === true,
  );
});

test('testConnection makes a small text-only request', async (t) => {
  let captured;
  const server = await startHttpServer(async (req, res) => {
    captured = await readJsonBody(req);
    return sendJson(res, 200, completion('OK'));
  });
  t.after(server.close);
  const result = await clientFor(server.url).testConnection();
  assert.deepEqual(result, { ok: true, model: 'test-vision-model', reply: 'OK' });
  assert.equal(captured.max_tokens, 8);
  assert.equal(captured.messages[0].content, 'Reply with OK.');
});
