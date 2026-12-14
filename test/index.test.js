import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, it } from 'node:test';
import { apply } from '../index.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
let directory;
let audioPath;
let audioRef;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-media-index-'));
  audioPath = join(directory, 'voice.wav');
  await new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, [
      '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '0.5', '-c:a', 'pcm_s16le', audioPath,
    ], { shell: false, windowsHide: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
  });
  const data = await readFile(audioPath);
  audioRef = { attachmentId: 'att-index-1', name: 'voice.wav', bytes: data.length };
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

function makeHostContext() {
  const listeners = new Map();
  const disposers = [];
  const services = new Map();
  services.set('attachments', {
    fileHostPath(ref) { return ref.attachmentId === audioRef.attachmentId ? audioPath : undefined; },
  });
  services.set('fs', { processPathFromHostPath(path) { return path; } });
  services.set('credentials', { async resolve() { return undefined; } });
  const ctx = {
    get(name) { return services.get(name); },
    on(name, listener, options) { listeners.set(name, { listener, options }); return () => listeners.delete(name); },
    effect(callback) { const dispose = callback(); if (typeof dispose === 'function') disposers.push(dispose); return dispose; },
    logger: { warn() {} },
  };
  apply(ctx, {
    providers: {
      test: {
        protocol: 'openai-responses', apiKeyEnv: 'MISSING_MEDIA_KEY', baseURL: 'https://api.openai.com/v1',
        upload: 'inline', audio: true, video: true,
      },
    },
  });
  return { ctx, listeners, disposers };
}

function optionsWithFile(ref) {
  return {
    provider: 'test', model: 'gpt-test', signal: AbortSignal.timeout(10000),
    messages: [{ role: 'user', content: [{ type: 'text', text: 'listen' }, { type: 'file', attachment: ref }] }],
  };
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

it('registers a synchronous waterfall listener and passes plain requests to the next adapter', async () => {
  const { ctx, listeners, disposers } = makeHostContext();
  const stream = listeners.get('llm/stream');
  assert.equal(typeof stream.listener, 'function');
  let nextCalled = false;
  const result = stream.listener({ provider: 'test', model: 'gpt-test', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }, () => {
    nextCalled = true;
    return (async function* () { yield { type: 'finish', reason: { kind: 'stop' } }; })();
  });
  assert.equal(typeof result?.then, 'undefined', 'listener returns an AsyncIterable synchronously');
  const chunks = await collect(result);
  assert.equal(nextCalled, true);
  assert.equal(chunks[0].type, 'finish');
  assert.equal(ctx.get('llm'), undefined);
  for (const dispose of disposers) dispose();
});

it('returns a friendly terminal failure when the media credential is absent', async () => {
  const { listeners, disposers } = makeHostContext();
  const stream = listeners.get('llm/stream');
  const result = stream.listener(optionsWithFile(audioRef), () => (async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } };
  })());
  assert.equal(typeof result?.then, 'undefined');
  const chunks = await collect(result);
  const finish = chunks.find((chunk) => chunk.type === 'finish');
  assert.equal(finish.reason.kind, 'error');
  assert.equal(finish.reason.failure.code, 'MISSING_CREDENTIAL');
  assert.match(finish.reason.failure.message, /未找到媒体凭证/);
  for (const dispose of disposers) dispose();
});
