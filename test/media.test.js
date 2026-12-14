import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { cutSegment, probe, videoReply } from '../media.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
let directory;
let audioWebm;
let audioWav;
let audioMp3;
let videoMp4;
let videoAsset;

function run(command, args) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg fixture generation failed (${code}): ${stderr}`));
    });
  });
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-media-test-'));
  audioWebm = join(directory, 'voice.webm');
  audioWav = join(directory, 'voice.wav');
  audioMp3 = join(directory, 'voice.mp3');
  videoMp4 = join(directory, 'clip.mp4');
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
    '-t', '1.5', '-c:a', 'libopus', audioWebm,
  ]);
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
    '-t', '1.5', '-c:a', 'pcm_s16le', audioWav,
  ]);
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
    '-t', '1.5', '-c:a', 'libmp3lame', audioMp3,
  ]);
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=4',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=16000',
    '-t', '2', '-c:v', 'mpeg4', '-q:v', '8', '-c:a', 'aac', '-shortest',
    videoMp4,
  ]);
  const metadata = await probe(videoMp4);
  videoAsset = { path: videoMp4, kind: 'video', id: 'fixture-video-1', ...metadata };
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

describe('probe()', () => {
  it('detects audio-only WebM recorder output from its streams', async () => {
    const metadata = await probe(audioWebm);
    assert.deepEqual(metadata.kind, 'audio');
    assert.equal(metadata.mime, 'audio/webm');
    assert.equal(metadata.hasAudio, true);
    assert.ok(metadata.duration > 1.4 && metadata.duration < 1.7);
    assert.equal('width' in metadata, false);
  });

  it('detects common WAV and MP3 audio containers', async () => {
    const wav = await probe(audioWav);
    const mp3 = await probe(audioMp3);
    assert.deepEqual([wav.kind, wav.mime, wav.hasAudio], ['audio', 'audio/wav', true]);
    assert.deepEqual([mp3.kind, mp3.mime, mp3.hasAudio], ['audio', 'audio/mpeg', true]);
  });

  it('retains video kind and audio-track information for MP4 with sound', async () => {
    const metadata = await probe(videoMp4);
    assert.equal(metadata.kind, 'video');
    assert.equal(metadata.mime, 'video/mp4');
    assert.equal(metadata.hasAudio, true);
    assert.equal(metadata.width, 96);
    assert.equal(metadata.height, 64);
    assert.equal(metadata.fps, 4);
  });

  it('rejects playlist extensions before invoking a decoder', async () => {
    const playlist = join(directory, 'playlist.m3u8');
    await writeFile(playlist, '#EXTM3U\n#EXTINF:2,segment\nsegment.ts\n');
    await assert.rejects(probe(playlist), (error) => {
      assert.equal(error.name, 'MediaInputError');
      assert.equal(error.message.includes(playlist), false);
      return true;
    });
  });

  it('cancels promptly without surfacing a path', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(probe(videoMp4, controller.signal), (error) => {
      assert.equal(error.name, 'AbortError');
      assert.equal(error.message.includes(videoMp4), false);
      return true;
    });
  });
});

describe('videoReply()', () => {
  it('returns OpenAI client metadata output with only public media facts', async () => {
    const result = await videoReply({
      type: 'video_metadata_call', call_id: 'meta_1', execution: 'client', video_id: videoAsset.id,
    }, videoAsset);
    assert.deepEqual(result, {
      type: 'video_metadata_call_output', execution: 'client', call_id: 'meta_1', status: 'completed',
      output: {
        duration_seconds: videoAsset.duration,
        width: 96,
        height: 64,
        has_audio: true,
        source_fps: 4,
      },
    });
    assert.equal(JSON.stringify(result).includes(videoMp4), false);
  });

  it('returns bounded JPEG frames in strictly increasing requested timestamps', async () => {
    const result = await videoReply({
      type: 'video_read_call', call_id: 'read_frames', execution: 'client', video_id: videoAsset.id,
      start_seconds: 0, end_seconds: 1, modalities: ['frames'],
      frames: { fps: 2, size: { width: 96, height: 64 } },
    }, videoAsset);
    assert.equal(result.type, 'video_read_call_output');
    assert.equal(result.status, 'completed');
    assert.equal(result.call_id, 'read_frames');
    assert.equal(typeof result.output, 'object');
    assert.ok(result.output.frames.length >= 1 && result.output.frames.length <= 2);
    for (const frame of result.output.frames) {
      assert.match(frame.image_url, /^data:image\/jpeg;base64,/);
      const bytes = Buffer.from(frame.image_url.slice(frame.image_url.indexOf(',') + 1), 'base64');
      assert.equal(bytes[0], 0xff);
      assert.equal(bytes[1], 0xd8);
      assert.equal(bytes.at(-2), 0xff);
      assert.equal(bytes.at(-1), 0xd9);
    }
    assert.deepEqual(result.output.frames.map((frame) => frame.timestamp_seconds), [0, 0.5].slice(0, result.output.frames.length));
    assert.equal(JSON.stringify(result).includes(videoMp4), false);
  });

  it('returns normalized WAV for the requested audio portion of a video', async () => {
    const result = await videoReply({
      type: 'video_read_call', call_id: 'read_audio', execution: 'client', video_id: videoAsset.id,
      start_seconds: 0.25, end_seconds: 0.75, modalities: ['audio'],
    }, videoAsset);
    assert.equal(result.status, 'completed');
    assert.match(result.output.audio.audio_url, /^data:audio\/wav;base64,/);
    const data = Buffer.from(result.output.audio.audio_url.slice(result.output.audio.audio_url.indexOf(',') + 1), 'base64');
    assert.equal(data.toString('ascii', 0, 4), 'RIFF');
    assert.equal(data.toString('ascii', 8, 12), 'WAVE');
    assert.ok(data.length >= 12_000 && data.length <= 20_000, `unexpected WAV length: ${data.length}`);
    assert.equal(result.output.audio.start_seconds, 0.25);
    assert.equal(JSON.stringify(result).includes(videoMp4), false);
  });

  it('returns frames and audio together when both modalities are requested', async () => {
    const result = await videoReply({
      type: 'video_read_call', call_id: 'read_av', execution: 'client', video_id: videoAsset.id,
      start_seconds: 0.25, end_seconds: 0.75, modalities: ['frames', 'audio'],
      frames: { fps: 2, size: { width: 96, height: 64 } },
    }, videoAsset);
    assert.equal(result.status, 'completed');
    assert.ok(result.output.frames.length > 0);
    assert.match(result.output.audio.audio_url, /^data:audio\/wav;base64,/);
  });

  it('returns a generic tool result for out-of-range or mismatched calls', async () => {
    const range = await videoReply({
      type: 'video_read_call', call_id: 'bad_range', video_id: videoAsset.id,
      start_seconds: 1, end_seconds: videoAsset.duration + 5, modalities: ['frames'],
    }, videoAsset);
    assert.equal(range.status, 'completed');
    assert.equal(typeof range.output, 'string');
    assert.equal(range.output.includes(videoMp4), false);

    const mismatch = await videoReply({
      type: 'video_read_call', call_id: 'bad_id', video_id: 'other-video',
      start_seconds: 0, end_seconds: 1, modalities: ['frames'],
    }, videoAsset);
    assert.equal(mismatch.status, 'completed');
    assert.equal(typeof mismatch.output, 'string');
    assert.equal(mismatch.output.includes(videoMp4), false);
  });

  it('propagates cancellation without disclosing the local path', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(videoReply({
      type: 'video_read_call', call_id: 'cancelled', video_id: videoAsset.id,
      start_seconds: 0, end_seconds: 1, modalities: ['frames'],
    }, videoAsset, controller.signal), (error) => {
      assert.equal(error.name, 'AbortError');
      assert.equal(error.message.includes(videoMp4), false);
      return true;
    });
  });
});

describe('cutSegment()', () => {
  it('cuts a bounded audio range into mono MP3', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-media-cut-'));
    try {
      const out = join(dir, 'part.mp3');
      const result = await cutSegment({
        path: audioWav, kind: 'audio', duration: 1.5, hasAudio: true,
      }, { start: 0.2, duration: 0.6, outPath: out }, AbortSignal.timeout(60_000));
      assert.equal(result.mime, 'audio/mpeg');
      const info = await probe(out);
      assert.equal(info.kind, 'audio');
      assert.equal(info.mime, 'audio/mpeg');
      assert.ok(info.duration > 0.4 && info.duration < 0.9, `unexpected audio segment duration: ${info.duration}`);
      assert.equal(result.bytes > 100, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('cuts a bounded video range into small H.264/AAC MP4', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-media-cut-'));
    try {
      const out = join(dir, 'part.mp4');
      const result = await cutSegment({
        path: videoMp4, kind: 'video', duration: 2, width: 96, height: 64, hasAudio: true,
      }, { start: 0.2, duration: 0.9, outPath: out, videoWidth: 64, videoFps: 2 }, AbortSignal.timeout(60_000));
      assert.equal(result.mime, 'video/mp4');
      const info = await probe(out);
      assert.equal(info.kind, 'video');
      assert.equal(info.mime, 'video/mp4');
      assert.equal(info.hasAudio, true);
      assert.ok(info.width <= 64, `unexpected width: ${info.width}`);
      assert.ok(info.duration > 0.5 && info.duration < 1.3, `unexpected video segment duration: ${info.duration}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid segment output path', async () => {
    await assert.rejects(cutSegment({
      path: audioWav, kind: 'audio', duration: 1.5,
    }, { start: 0, duration: 0.5 }, AbortSignal.timeout(10_000)), { code: 'INVALID_INPUT' });
  });
});
