import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { basename, isAbsolute, resolve } from 'node:path';

const MAX_INPUT_BYTES = 8 * 1024 ** 3;
const MAX_PROBE_OUTPUT = 2 * 1024 ** 2;
const MAX_TOOL_OUTPUT_BYTES = 16 * 1024 ** 2;
const MAX_FRAME_DATA_BYTES = 8 * 1024 ** 2;
const MAX_AUDIO_BYTES = 4 * 1024 ** 2;
const MAX_PROBE_MS = 15_000;
const MAX_FFMPEG_MS = 45_000;
const MAX_SEGMENT_MS = 300_000;
const MAX_CLIP_SECONDS = 60;
const MAX_FPS = 8;
const MAX_FRAMES = 240;
const MAX_DIMENSION = 1920;
const MAX_PIXELS = 2_073_600;
const MAX_JPEG_BYTES = 2 * 1024 ** 2;
const MAX_PLAYLIST_SNIFF = 8192;
const ALLOWED_FORMATS = new Set([
  'aac', 'ac3', 'aiff', 'ape', 'asf', 'avi', 'caf', 'flac', 'matroska', 'mov', 'mp3',
  'mpeg', 'mpegts', 'ogg', 'wav', 'webm', 'w64', 'wavpack', 'amr', 'amrnb', 'amrwb',
  'mp4', 'm4a', 'm4b', 'm4v', '3gp', '3g2', 'mj2',
]);
const PLAYLIST_EXTENSIONS = new Set([
  '.asx', '.cue', '.m3u', '.m3u8', '.pls', '.ram', '.smil', '.xspf',
]);

function mediaError(code, name = 'MediaInputError') {
  const error = new Error(code === 'ABORTED' ? 'Media operation aborted.' : 'Media input could not be processed.');
  error.name = code === 'ABORTED' ? 'AbortError' : name;
  error.code = code;
  return error;
}

function checkAbort(signal) {
  if (signal?.aborted) throw mediaError('ABORTED');
}

function safePath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.includes('\0') || !isAbsolute(path)) {
    throw mediaError('INVALID_INPUT');
  }
  const absolute = resolve(path);
  if (!isAbsolute(absolute)) throw mediaError('INVALID_INPUT');
  return absolute;
}

async function assertLocalRegularFile(path, signal) {
  checkAbort(signal);
  const absolute = safePath(path);
  let info;
  try {
    info = await lstat(absolute);
  } catch {
    throw mediaError('INPUT_UNAVAILABLE');
  }
  if (!info.isFile() || info.isSymbolicLink() || info.size <= 0 || info.size > MAX_INPUT_BYTES) {
    throw mediaError('INVALID_INPUT');
  }
  checkAbort(signal);
  return { path: absolute, info };
}

async function sniffPlaylist(path, signal) {
  checkAbort(signal);
  const extension = basename(path).toLowerCase().match(/\.[^.]+$/)?.[0];
  if (extension && PLAYLIST_EXTENSIONS.has(extension)) throw mediaError('PLAYLIST_UNSUPPORTED');
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(MAX_PLAYLIST_SNIFF);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    checkAbort(signal);
    const header = buffer.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (/^(?:#EXTM3U|\[playlist\]|<asx\b|<smil\b|<\?xml[\s\S]{0,512}<playlist\b|FILE\s+"[^\r\n]+"\s*\r?\n\s*TRACK\s+)/i.test(header)) {
      throw mediaError('PLAYLIST_UNSUPPORTED');
    }
  } catch (error) {
    if (error?.code === 'PLAYLIST_UNSUPPORTED' || error?.code === 'ABORTED') throw error;
    if (error?.code === 'ENOENT' || error?.code === 'ELOOP' || error?.code === 'EACCES') {
      throw mediaError('INPUT_UNAVAILABLE');
    }
    throw mediaError('INPUT_UNAVAILABLE');
  } finally {
    await handle?.close().catch(() => {});
  }
}

function executable(envName, fallback) {
  const configured = process.env[envName];
  if (configured === undefined || configured === '') return fallback;
  if (!isAbsolute(configured) || configured.includes('\0')) throw mediaError('INVALID_TOOL');
  return configured;
}

function runBounded(command, args, { signal, timeoutMs, maxOutputBytes }) {
  checkAbort(signal);
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    let settled = false;
    let chunks = [];
    let outputBytes = 0;
    let timedOut = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      child?.kill('SIGKILL');
      rejectPromise(mediaError(code));
    };
    const onAbort = () => fail('ABORTED');

    const timer = setTimeout(() => {
      timedOut = true;
      fail('TIMEOUT');
    }, timeoutMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      fail('TOOL_UNAVAILABLE');
      return;
    }

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      if (outputBytes + chunk.length > maxOutputBytes) {
        fail('OUTPUT_LIMIT');
        return;
      }
      chunks.push(chunk);
      outputBytes += chunk.length;
    });
    child.on('error', () => fail('TOOL_UNAVAILABLE'));
    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) {
        fail('TIMEOUT');
        return;
      }
      if (code !== 0) {
        fail('TOOL_FAILED');
        return;
      }
      settled = true;
      cleanup();
      resolvePromise(Buffer.concat(chunks, outputBytes));
    });
  });
}

function parseFps(value) {
  if (typeof value !== 'string' || value.length > 32) return undefined;
  const match = /^(\d+)\/(\d+)$/.exec(value);
  if (!match) {
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric > 0 && numeric <= 240 ? numeric : undefined;
  }
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (denominator === 0) return undefined;
  const result = numerator / denominator;
  return Number.isFinite(result) && result > 0 && result <= 240 ? result : undefined;
}

function finitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function mimeFor(formatNames, hasVideo, hasAudio) {
  const names = formatNames.split(',').map((item) => item.trim().toLowerCase());
  if (names.length === 0 || names.some((name) => !ALLOWED_FORMATS.has(name))) return undefined;
  const has = (...candidates) => candidates.some((name) => names.includes(name));
  if (has('webm')) return hasVideo ? 'video/webm' : hasAudio ? 'audio/webm' : undefined;
  if (has('mp4', 'm4a', 'm4b', 'm4v', '3gp', '3g2', 'mj2', 'mov')) {
    return hasVideo ? 'video/mp4' : hasAudio ? 'audio/mp4' : undefined;
  }
  if (has('matroska')) return hasVideo ? 'video/x-matroska' : hasAudio ? 'audio/x-matroska' : undefined;
  if (hasVideo) {
    if (has('avi')) return 'video/x-msvideo';
    if (has('mpeg')) return 'video/mpeg';
    if (has('mpegts')) return 'video/mp2t';
    if (has('asf')) return 'video/x-ms-asf';
    return undefined;
  }
  if (!hasAudio) return undefined;
  if (has('aac')) return 'audio/aac';
  if (has('ac3')) return 'audio/ac3';
  if (has('aiff')) return 'audio/aiff';
  if (has('ape')) return 'audio/ape';
  if (has('caf')) return 'audio/x-caf';
  if (has('flac')) return 'audio/flac';
  if (has('mp3')) return 'audio/mpeg';
  if (has('ogg')) return 'audio/ogg';
  if (has('wav', 'w64')) return 'audio/wav';
  if (has('wavpack')) return 'audio/wavpack';
  if (has('amr', 'amrnb', 'amrwb')) return 'audio/amr';
  return undefined;
}

/** Inspect one local audio/video container using ffprobe; playlists and unknown formats are rejected. */
export async function probe(path, signal) {
  const { path: localPath, info } = await assertLocalRegularFile(path, signal);
  await sniffPlaylist(localPath, signal);
  const current = await lstat(localPath).catch(() => null);
  if (!current?.isFile() || current.isSymbolicLink() || current.dev !== info.dev || current.ino !== info.ino) {
    throw mediaError('INPUT_CHANGED');
  }

  const executablePath = executable('FFPROBE_PATH', 'ffprobe');
  const output = await runBounded(executablePath, [
    '-v', 'error',
    '-protocol_whitelist', 'file,pipe',
    '-show_entries', 'format=format_name,duration:stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration',
    '-of', 'json',
    '-i', localPath,
  ], { signal, timeoutMs: MAX_PROBE_MS, maxOutputBytes: MAX_PROBE_OUTPUT });
  const afterProbe = await lstat(localPath).catch(() => null);
  if (!afterProbe?.isFile() || afterProbe.isSymbolicLink() || afterProbe.dev !== info.dev || afterProbe.ino !== info.ino
    || afterProbe.size !== info.size || afterProbe.mtimeMs !== info.mtimeMs || afterProbe.ctimeMs !== info.ctimeMs) {
    throw mediaError('INPUT_CHANGED');
  }
  checkAbort(signal);

  let parsed;
  try {
    parsed = JSON.parse(output.toString('utf8'));
  } catch {
    throw mediaError('PROBE_INVALID');
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const video = streams.find((stream) => stream?.codec_type === 'video' && finitePositive(stream.width) && finitePositive(stream.height));
  const hasAudio = streams.some((stream) => stream?.codec_type === 'audio');
  if (!video && !hasAudio) throw mediaError('NO_MEDIA_STREAM');
  const isVideo = Boolean(video);
  const formatNames = typeof parsed.format?.format_name === 'string' ? parsed.format.format_name : '';
  const mime = mimeFor(formatNames, isVideo, hasAudio);
  if (!mime) throw mediaError('UNSUPPORTED_CONTAINER');

  const durations = [Number(parsed.format?.duration)];
  for (const stream of streams) durations.push(Number(stream?.duration));
  const duration = durations.filter((value) => Number.isFinite(value) && value > 0).sort((a, b) => b - a)[0];
  if (!finitePositive(duration) || duration > 24 * 60 * 60) throw mediaError('INVALID_DURATION');

  const result = { kind: isVideo ? 'video' : 'audio', mime, duration, hasAudio };
  if (isVideo) {
    result.width = video.width;
    result.height = video.height;
    const fps = parseFps(video.avg_frame_rate) ?? parseFps(video.r_frame_rate);
    if (fps) result.fps = fps;
  }
  return result;
}

function boundedNumber(value, min, max) {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function jpegFrames(buffer) {
  const frames = [];
  let search = 0;
  while (search < buffer.length) {
    const start = buffer.indexOf(Buffer.from([0xff, 0xd8]), search);
    if (start < 0) break;
    const end = buffer.indexOf(Buffer.from([0xff, 0xd9]), start + 2);
    if (end < 0) break;
    const jpeg = buffer.subarray(start, end + 2);
    if (jpeg.length > MAX_JPEG_BYTES) throw mediaError('OUTPUT_LIMIT');
    frames.push(jpeg);
    if (frames.length > MAX_FRAMES) throw mediaError('OUTPUT_LIMIT');
    search = end + 2;
  }
  return frames;
}

function errorOutputItem(call, message) {
  const metadata = call?.type === 'video_metadata_call';
  const callId = typeof call?.call_id === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(call.call_id)
    ? call.call_id
    : 'unknown';
  return {
    type: metadata ? 'video_metadata_call_output' : 'video_read_call_output',
    execution: 'client',
    call_id: callId,
    status: 'completed',
    output: message,
  };
}

function validateCall(call, asset) {
  if (!call || typeof call !== 'object' || typeof call.call_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(call.call_id)) {
    throw mediaError('INVALID_CALL');
  }
  if (call.type !== 'video_metadata_call' && call.type !== 'video_read_call') throw mediaError('INVALID_CALL');
  if (call.execution !== undefined && call.execution !== 'client') throw mediaError('INVALID_CALL');
  if (!asset || asset.kind !== 'video' || typeof asset.path !== 'string' || asset.path.length === 0 || !finitePositive(asset.duration)) {
    throw mediaError('INVALID_ASSET');
  }
  if (call.video_id !== undefined && call.video_id !== asset.id) throw mediaError('ASSET_MISMATCH');
  if (!finitePositive(asset.width) || !finitePositive(asset.height) || asset.width > 100_000 || asset.height > 100_000) {
    throw mediaError('INVALID_ASSET');
  }
  return call;
}

function metadataOutput(call, asset) {
  const output = {
    duration_seconds: asset.duration,
    width: asset.width,
    height: asset.height,
    has_audio: asset.hasAudio === true,
  };
  if (finitePositive(asset.fps)) output.source_fps = asset.fps;
  return {
    type: 'video_metadata_call_output',
    execution: 'client',
    call_id: call.call_id,
    status: 'completed',
    output,
  };
}

function videoReadOptions(call, asset) {
  const start = call.start_seconds ?? 0;
  const end = call.end_seconds ?? asset.duration;
  if (!boundedNumber(start, 0, asset.duration) || !boundedNumber(end, 0, asset.duration) || end <= start) {
    throw mediaError('INVALID_RANGE');
  }
  const span = end - start;
  if (span > MAX_CLIP_SECONDS) throw mediaError('CLIP_LIMIT');
  const requested = call.modalities ?? ['frames'];
  if (!Array.isArray(requested) || requested.length === 0 || requested.some((item) => item !== 'frames' && item !== 'audio')) {
    throw mediaError('INVALID_MODALITIES');
  }
  const modalities = new Set(requested);
  const frames = call.frames ?? {};
  const fps = frames.fps ?? 1;
  if (!boundedNumber(fps, 0.01, MAX_FPS)) throw mediaError('INVALID_FPS');
  const count = Math.ceil(span * fps - 1e-9);
  if (count > MAX_FRAMES) throw mediaError('FRAME_LIMIT');

  let crop;
  if (frames.crop !== undefined) {
    const value = frames.crop;
    if (!value || !Number.isSafeInteger(value.x) || !Number.isSafeInteger(value.y) || !Number.isSafeInteger(value.width) || !Number.isSafeInteger(value.height)
      || value.x < 0 || value.y < 0 || value.width <= 0 || value.height <= 0
      || value.x + value.width > asset.width || value.y + value.height > asset.height) {
      throw mediaError('INVALID_CROP');
    }
    crop = value;
  }

  const size = frames.size ?? { width: 768, height: 432 };
  if (!size || !Number.isSafeInteger(size.width) || !Number.isSafeInteger(size.height)
    || size.width < 2 || size.height < 2 || size.width > MAX_DIMENSION || size.height > MAX_DIMENSION
    || size.width * size.height > MAX_PIXELS) {
    throw mediaError('INVALID_FRAME_SIZE');
  }
  return { start, end, span, fps, count, modalities, crop, size };
}

async function readFrames(path, options, signal) {
  await assertLocalRegularFile(path, signal);
  await sniffPlaylist(path, signal);
  const filters = [];
  if (options.crop) {
    filters.push(`crop=${options.crop.width}:${options.crop.height}:${options.crop.x}:${options.crop.y}`);
  }
  filters.push(`scale=${options.size.width}:${options.size.height}:force_original_aspect_ratio=decrease:force_divisible_by=2`);
  filters.push(`pad=${options.size.width}:${options.size.height}:(ow-iw)/2:(oh-ih)/2`);
  filters.push('setsar=1');
  filters.push('setpts=PTS-STARTPTS');
  filters.push(`fps=fps=${options.fps}:start_time=0`);
  const command = executable('FFMPEG_PATH', 'ffmpeg');
  const output = await runBounded(command, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'file,pipe',
    '-i', path,
    '-ss', String(options.start),
    '-t', String(options.span),
    '-map', '0:v:0', '-an', '-sn', '-dn',
    '-vf', filters.join(','),
    '-frames:v', String(options.count),
    '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', '5', 'pipe:1',
  ], { signal, timeoutMs: MAX_FFMPEG_MS, maxOutputBytes: MAX_FRAME_DATA_BYTES });
  return jpegFrames(output);
}

async function readAudio(path, options, signal) {
  await assertLocalRegularFile(path, signal);
  await sniffPlaylist(path, signal);
  const command = executable('FFMPEG_PATH', 'ffmpeg');
  return runBounded(command, [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'file,pipe',
    '-i', path,
    '-ss', String(options.start),
    '-t', String(options.span),
    '-map', '0:a:0', '-vn', '-sn', '-dn',
    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le',
    '-f', 'wav', 'pipe:1',
  ], { signal, timeoutMs: MAX_FFMPEG_MS, maxOutputBytes: MAX_AUDIO_BYTES });
}

/** Cut one local media range into a small model-friendly segment file.
 * Audio becomes mono MP3; video becomes H.264/AAC MP4 bounded in width and frame rate.
 * The caller owns the temporary output directory.
 */
export async function cutSegment(asset, options, signal) {
  checkAbort(signal);
  if (!asset || (asset.kind !== 'audio' && asset.kind !== 'video') || typeof asset.path !== 'string') {
    throw mediaError('INVALID_ASSET');
  }
  const start = options?.start ?? 0;
  const duration = options?.duration;
  if (!boundedNumber(start, 0, 24 * 60 * 60) || !finitePositive(duration) || duration > 24 * 60 * 60) {
    throw mediaError('INVALID_RANGE');
  }
  if (typeof options?.outPath !== 'string' || options.outPath.length === 0) throw mediaError('INVALID_INPUT');
  const outPath = safePath(options.outPath);
  const { path: localPath } = await assertLocalRegularFile(asset.path, signal);
  await sniffPlaylist(localPath, signal);
  const command = executable('FFMPEG_PATH', 'ffmpeg');
  const inputArgs = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'file,pipe',
    '-ss', String(start), '-t', String(duration),
    '-i', localPath,
  ];
  let args;
  if (asset.kind === 'audio') {
    args = [
      ...inputArgs,
      '-map', '0:a:0', '-vn', '-sn', '-dn',
      '-ac', '1', '-ar', '24000', '-c:a', 'libmp3lame', '-b:a', '64k',
      '-y', outPath,
    ];
  } else {
    const width = Math.max(64, Math.min(1920, Math.round(Number(options.videoWidth) || 640)));
    const fps = Math.max(0.25, Math.min(8, Number(options.videoFps) || 2));
    args = [
      ...inputArgs,
      '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
      '-vf', `scale=w='trunc(min(${width},iw)/2)*2':h=-2,fps=${fps}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k', '-ac', '1', '-ar', '24000',
      '-movflags', '+faststart', '-y', outPath,
    ];
  }
  await runBounded(command, args, { signal, timeoutMs: MAX_SEGMENT_MS, maxOutputBytes: 128 * 1024 });
  const info = await lstat(outPath).catch(() => null);
  if (!info?.isFile() || info.isSymbolicLink() || info.size <= 0) throw mediaError('SEGMENT_FAILED');
  return {
    path: outPath,
    bytes: info.size,
    mime: asset.kind === 'audio' ? 'audio/mpeg' : 'video/mp4',
  };
}

/** Fulfil one OpenAI Responses API client-side video metadata/read tool call. */
export async function videoReply(call, asset, signal) {
  checkAbort(signal);
  const controller = new AbortController();
  const operationSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    if (!asset || asset.kind !== 'video' || typeof asset.path !== 'string' || asset.path.length === 0) {
      throw mediaError('INVALID_ASSET');
    }
    const measured = await probe(asset.path, operationSignal);
    if (measured.kind !== 'video') throw mediaError('INVALID_ASSET');
    const verifiedAsset = { ...asset, ...measured, path: asset.path, id: asset.id };
    validateCall(call, verifiedAsset);
    if (call.type === 'video_metadata_call') return metadataOutput(call, verifiedAsset);
    const options = videoReadOptions(call, verifiedAsset);
    const tasks = [];
    const frameTask = options.modalities.has('frames')
      ? readFrames(asset.path, options, operationSignal).then((frames) => ({ frames }))
      : Promise.resolve({ frames: [] });
    tasks.push(frameTask);
    const includeAudio = options.modalities.has('audio') && verifiedAsset.hasAudio === true;
    if (includeAudio) tasks.push(readAudio(asset.path, options, operationSignal).then((audio) => ({ audio })));
    let results;
    try {
      results = await Promise.all(tasks);
    } catch (error) {
      controller.abort();
      throw error;
    }
    checkAbort(signal);

    const frames = results.flatMap((result) => result.frames ?? []);
    const audio = results.find((result) => result.audio !== undefined)?.audio;
    if (options.modalities.has('frames') && frames.length === 0) {
      return errorOutputItem(call, 'The requested video segment contains no readable frames.');
    }
    if (options.modalities.has('audio') && !verifiedAsset.hasAudio && frames.length === 0) {
      return errorOutputItem(call, 'The requested video segment has no readable media.');
    }

    const output = {};
    if (frames.length > 0) {
      output.frames = frames.map((jpeg, index) => ({
        timestamp_seconds: Math.min(options.end, options.start + index / options.fps),
        image_url: `data:image/jpeg;base64,${jpeg.toString('base64')}`,
      }));
    }
    if (audio?.length > 44) {
      output.audio = {
        start_seconds: options.start,
        audio_url: `data:audio/wav;base64,${audio.toString('base64')}`,
      };
    }
    if (Buffer.byteLength(JSON.stringify(output), 'utf8') > MAX_TOOL_OUTPUT_BYTES) {
      return errorOutputItem(call, 'The requested video segment exceeds the media response limit.');
    }
    return {
      type: 'video_read_call_output',
      execution: 'client',
      call_id: call.call_id,
      status: 'completed',
      output,
    };
  } catch (error) {
    if (error?.code === 'ABORTED' || signal?.aborted) throw mediaError('ABORTED');
    return errorOutputItem(call ?? {}, 'The requested video segment could not be processed within the configured limits.');
  }
}
