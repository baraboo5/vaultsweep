import { spawn } from 'node:child_process';
import { UpstreamError } from './errors.js';
import { truncate } from './util.js';

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 16 * 1024;

/**
 * Pick evenly spaced seek positions from just after the start to just before
 * the end of the clip. Sampling several positions is what catches explicit
 * content that appears in the middle of a video but not on its poster frame.
 */
export function frameSampleTimes(durationSeconds, count = 6) {
  const duration = Number(durationSeconds);
  const samples = Math.min(Math.max(Math.trunc(Number(count) || 1), 1), 12);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new UpstreamError('video', 'protocol', 'The video duration is missing or invalid.');
  }
  const lastSeekableTime = Math.max(0, duration - 0.05);
  return Array.from({ length: samples }, (_, index) => {
    const ratio = samples === 1 ? 0.5 : 0.05 + (0.9 * index) / (samples - 1);
    return Math.round(Math.min(lastSeekableTime, duration * ratio) * 1000) / 1000;
  });
}

/**
 * Spawn ffmpeg/ffprobe without a shell, enforce a timeout, collect stdout as a
 * Buffer, and cap both stdout and stderr so a bad file cannot exhaust memory.
 */
export function runMediaCommand(command, args, {
  timeoutMs = 30000,
  maxOutputBytes = MAX_FRAME_BYTES,
} = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      reject(new UpstreamError('video', 'network', `Could not start ${command} for video analysis.`, { cause: error }));
      return;
    }
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let tooLarge = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // The process may already have exited.
      }
    }, timeoutMs);

    const finish = (error, value) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    child.stdout.on('data', (chunk) => {
      if (settled) {
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxOutputBytes) {
        tooLarge = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // The process may already have exited.
        }
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) {
        return;
      }
      const remaining = MAX_STDERR_BYTES - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on('error', (error) => {
      if (error?.code === 'ENOENT') {
        finish(new UpstreamError(
          'video',
          'unavailable',
          `Video analysis needs ${command} installed and available in the container.`,
          { cause: error },
        ));
      } else {
        finish(new UpstreamError('video', 'network', `Could not run ${command} for video analysis.`, {
          cause: error,
        }));
      }
    });
    child.on('close', (code) => {
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (timedOut) {
        finish(new UpstreamError(
          'video',
          'timeout',
          `${command} timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s while processing the video.`,
          { retryable: true },
        ));
        return;
      }
      if (tooLarge) {
        finish(new UpstreamError(
          'video',
          'too_large',
          `The extracted video frame exceeded the ${Math.round(maxOutputBytes / 1024)} KB analysis limit.`,
        ));
        return;
      }
      if (code !== 0) {
        const detail = stderr ? ` ${truncate(stderr.replace(/\s+/g, ' '), 240)}` : '';
        finish(new UpstreamError(
          'video',
          'protocol',
          `${command} could not process the video (exit ${code}).${detail}`,
        ));
        return;
      }
      finish(null, {
        stdout: Buffer.concat(stdoutChunks),
        stderr,
      });
    });
  });
}

function formatSeconds(seconds) {
  return `${seconds.toFixed(1)}s`;
}

/**
 * Probe a downloaded video and extract evenly spaced JPEG frames.
 * Frames live only in memory until Worker sends them to the model.
 */
export class VideoProcessor {
  constructor({
    ffmpegPath = 'ffmpeg',
    ffprobePath = 'ffprobe',
    commandRunner = runMediaCommand,
  } = {}) {
    this.ffmpegPath = ffmpegPath;
    this.ffprobePath = ffprobePath;
    this.commandRunner = commandRunner;
  }

  async #durationSeconds(filePath, timeoutMs) {
    const { stdout } = await this.commandRunner(
      this.ffprobePath,
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { timeoutMs, maxOutputBytes: 4096 },
    );
    const text = stdout.toString('utf8').trim().split(/\s+/)[0];
    const duration = Number(text);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new UpstreamError('video', 'protocol', 'ffprobe could not determine the video duration.');
    }
    return duration;
  }

  async extractFrames(filePath, { count = 6, width = 1280, timeoutMs = 30000 } = {}) {
    const durationSeconds = await this.#durationSeconds(filePath, timeoutMs);
    const frameWidth = Math.min(Math.max(Math.trunc(Number(width) || 1280), 320), 4096);
    const times = frameSampleTimes(durationSeconds, count);
    const frames = [];
    for (const atSeconds of times) {
      const { stdout } = await this.commandRunner(
        this.ffmpegPath,
        [
          '-hide_banner',
          '-loglevel', 'error',
          '-ss', atSeconds.toFixed(3),
          '-i', filePath,
          '-an',
          '-frames:v', '1',
          '-vf', `scale=${frameWidth}:-2`,
          '-f', 'image2pipe',
          '-vcodec', 'mjpeg',
          '-q:v', '3',
          'pipe:1',
        ],
        { timeoutMs, maxOutputBytes: MAX_FRAME_BYTES },
      );
      if (!stdout || stdout.length === 0) {
        throw new UpstreamError('video', 'protocol', `ffmpeg returned an empty frame at ${formatSeconds(atSeconds)}.`);
      }
      frames.push({
        buffer: stdout,
        contentType: 'image/jpeg',
        atSeconds: Math.round(atSeconds * 1000) / 1000,
      });
    }
    return { durationSeconds, frames };
  }
}
