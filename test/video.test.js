import test from 'node:test';
import assert from 'node:assert/strict';
import { VideoProcessor, frameSampleTimes } from '../src/video.js';
import { UpstreamError } from '../src/errors.js';

test('frameSampleTimes spreads samples across the clip and handles short or invalid durations', () => {
  assert.deepEqual(frameSampleTimes(100, 6), [5, 23, 41, 59, 77, 95]);
  assert.deepEqual(frameSampleTimes(10, 1), [5]);
  assert.deepEqual(frameSampleTimes(0.01, 3), [0, 0, 0]);
  assert.equal(frameSampleTimes(10, 99).length, 12);
  assert.ok(frameSampleTimes(10, 6).every((time, index, list) => time >= 0 && (index === 0 || time > list[index - 1])));
  assert.throws(
    () => frameSampleTimes(0, 6),
    (error) => error instanceof UpstreamError && error.kind === 'protocol',
  );
  assert.throws(() => frameSampleTimes(Number.NaN, 6), /duration is missing or invalid/);
});

test('VideoProcessor probes duration and extracts evenly spaced JPEG frames with ffmpeg', async () => {
  const calls = [];
  const runner = async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'ffprobe-test') {
      return { stdout: Buffer.from('12.5\n'), stderr: '' };
    }
    return { stdout: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), stderr: '' };
  };
  const processor = new VideoProcessor({
    ffmpegPath: 'ffmpeg-test',
    ffprobePath: 'ffprobe-test',
    commandRunner: runner,
  });
  const result = await processor.extractFrames('/tmp/source.mp4', {
    count: 3,
    width: 960,
    timeoutMs: 1234,
  });
  assert.equal(result.durationSeconds, 12.5);
  assert.deepEqual(result.frames.map((frame) => frame.atSeconds), [0.625, 6.25, 11.875]);
  assert.ok(result.frames.every((frame) => frame.contentType === 'image/jpeg'));
  assert.ok(result.frames.every((frame) => frame.buffer.length === 4));
  assert.equal(calls.length, 4);
  assert.equal(calls[0].command, 'ffprobe-test');
  assert.ok(calls[0].args.includes('format=duration'));
  const firstExtraction = calls[1];
  assert.equal(firstExtraction.command, 'ffmpeg-test');
  assert.equal(firstExtraction.args[firstExtraction.args.indexOf('-ss') + 1], '0.625');
  assert.ok(firstExtraction.args.includes('scale=960:-2'));
  assert.equal(firstExtraction.args.at(-1), 'pipe:1');
  assert.equal(firstExtraction.options.timeoutMs, 1234);
  assert.equal(firstExtraction.options.maxOutputBytes, 8 * 1024 * 1024);
});

test('VideoProcessor fails clearly when duration or frame output is invalid', async () => {
  const missingDuration = new VideoProcessor({
    commandRunner: async () => ({ stdout: Buffer.from('N/A\n'), stderr: '' }),
  });
  await assert.rejects(
    () => missingDuration.extractFrames('/tmp/source.mp4'),
    (error) => error instanceof UpstreamError && error.kind === 'protocol' && /duration/.test(error.message),
  );

  const emptyFrame = new VideoProcessor({
    commandRunner: async (command) => command === 'ffprobe'
      ? { stdout: Buffer.from('5\n'), stderr: '' }
      : { stdout: Buffer.alloc(0), stderr: '' },
  });
  await assert.rejects(
    () => emptyFrame.extractFrames('/tmp/source.mp4', { count: 2 }),
    (error) => error instanceof UpstreamError && error.kind === 'protocol' && /empty frame/.test(error.message),
  );
});
