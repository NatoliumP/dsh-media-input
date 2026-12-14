import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  normalizeConfig, createDiscovery, resolveRoute, modelAllowed, validateBaseURL,
  resolveCredential, resolveRefOrLiteral,
} from '../config.js';
import {
  prepareMediaRequest, directMediaStream, parseOpenAiResponses, parseOpenAiChat, parseGemini,
} from '../provider.js';
import { createUploader } from '../uploads.js';

const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
let directory;
let audioPath;
let videoPath;
let audioRef;
let videoRef;

function run(command, args) {
  return new Promise((resolve, reject) => {
    let stderr = '';
    const child = spawn(command, args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}: ${stderr}`)));
  });
}

before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-media-provider-'));
  audioPath = join(directory, 'voice.wav');
  videoPath = join(directory, 'clip.mp4');
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000', '-t', '0.8', '-c:a', 'pcm_s16le', audioPath,
  ]);
  await run(ffmpeg, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=96x64:rate=4',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=16000',
    '-t', '1.5', '-c:v', 'mpeg4', '-q:v', '8', '-c:a', 'aac', '-shortest', videoPath,
  ]);
  const audioStat = await readFile(audioPath);
  const videoStat = await readFile(videoPath);
  audioRef = {
    attachmentId: 'att-audio-1', name: 'voice.wav', bytes: audioStat.length,
    digest: createHash('sha256').update(audioStat).digest('hex'),
  };
  videoRef = {
    attachmentId: 'att-video-1', name: 'clip.mp4', bytes: videoStat.length,
    digest: createHash('sha256').update(videoStat).digest('hex'),
  };
});

after(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

function sse(events) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const event of events) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function makeContext({ paths = {}, credentials = {}, image } = {}) {
  return {
    get(name) {
      if (name === 'attachments') {
        return {
          fileHostPath(ref) { return paths[ref.attachmentId]; },
          async readImage() { return { ref: image.ref, data: image.data }; },
          async readImageRequest() { return { data: image.data, mediaType: image.ref.mediaType }; },
        };
      }
      if (name === 'fs') return { processPathFromHostPath(path) { return path; } };
      if (name === 'credentials') {
        return { async resolve(ref) { return Object.hasOwn(credentials, ref) ? { value: credentials[ref], source: 'test' } : undefined; } };
      }
      return undefined;
    },
  };
}

function mediaOptions(ref, { provider = 'test', model = 'gpt-test', tool = true, extraMessages = [] } = {}) {
  return {
    provider, model, signal: AbortSignal.timeout(60_000),
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'Answer briefly.' }] },
      { role: 'user', content: [{ type: 'text', text: 'What do you hear or see?' }, { type: 'file', attachment: ref }] },
      ...extraMessages,
    ],
    tools: tool ? [{ name: 'lookup', description: 'Look up a fact.', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false } }] : [],
  };
}

async function collect(iterable) {
  const chunks = [];
  for await (const chunk of iterable) chunks.push(chunk);
  return chunks;
}

function replayFromFinish(chunks) {
  const finish = chunks.find((chunk) => chunk.type === 'finish');
  assert.ok(finish, 'a finish chunk was emitted');
  return finish.replayState;
}

function openAiResponseWriteEvents(text = 'A steady tone.', extraOutput = []) {
  return [
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] } },
    { type: 'response.content_part.added', item_id: 'msg_1', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text.slice(0, 5) },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, content_index: 0, delta: text.slice(5) },
    { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, content_index: 0, text },
    {
      type: 'response.output_item.done', output_index: 0,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
    },
    {
      type: 'response.completed',
      response: {
        id: 'resp_test', status: 'completed',
        output: [
          { id: 'msg_1', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
          ...extraOutput,
        ],
        usage: { input_tokens: 120, output_tokens: 7, input_tokens_details: { cached_tokens: 20 }, output_tokens_details: { reasoning_tokens: 2 } },
      },
    },
  ];
}

describe('configuration and route discovery', () => {
  it('discovers pi-ai routes without reading any credentials and merges explicit overrides', () => {
    const ctx = {
      get(name) {
        if (name !== 'configEditor') return undefined;
        return {
          configuration() {
            return [{
              entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai' } },
              inherited: {},
              override: {
                providers: {
                  proxy: { api: 'openai-responses', baseURL: 'https://proxy.example/v1', apiKeyEnv: 'PROXY_KEY' },
                  local: { api: 'openai-completions', baseURL: 'http://172.25.128.1:3000/v1', apiKeyEnv: 'LOCAL_KEY' },
                  'google-vertex': { baseURL: 'https://{location}-aiplatform.googleapis.com' },
                },
              },
            }];
          },
        };
      },
    };
    const config = normalizeConfig({ discoverRoutes: true, providers: { proxy: { audio: false, videoMode: 'server', upload: 'files' } } });
    const discovery = createDiscovery(ctx, config);
    const proxy = discovery.route('proxy');
    assert.equal(proxy.protocol, 'openai-responses');
    assert.equal(proxy.baseURL, 'https://proxy.example/v1');
    assert.equal(proxy.audio, false);
    assert.equal(proxy.video, true);
    assert.equal(proxy.videoMode, 'server');
    assert.equal(proxy.upload, 'files');
    assert.equal(discovery.route('local').protocol, 'openai-chat');
    const vertex = discovery.route('google-vertex');
    assert.equal(vertex.protocol, 'gemini-vertex');
    assert.equal(vertex.upload, 'inline');
    assert.equal(modelAllowed('gpt-6.3-astra', ['gpt-*']), true);
    assert.equal(modelAllowed('gemini-4', ['gpt-*']), false);
  });

  it('accepts HTTPS and private HTTP endpoints but rejects insecure public URLs', () => {
    assert.equal(validateBaseURL('https://api.openai.com/v1/'), 'https://api.openai.com/v1');
    assert.equal(validateBaseURL('http://172.25.128.1:3000/v1'), 'http://172.25.128.1:3000/v1');
    assert.throws(() => validateBaseURL('http://example.com/v1'), { code: 'MEDIA_ROUTE_INVALID' });
  });

  it('reads Vertex project/location/ADC names from the pi-ai provider record env fallback', async () => {
    const records = new Map([['llm-pi-ai/google-vertex', { kind: 'api-key', env: {
      GOOGLE_APPLICATION_CREDENTIALS: 'C:/keys/sa.json',
      GOOGLE_CLOUD_PROJECT: 'demo-project',
      GOOGLE_CLOUD_LOCATION: 'eu',
    } }]]);
    const ctx = {
      get(name) {
        if (name !== 'credentials') return undefined;
        return {
          async resolve(ref) { return ref === 'GOOGLE_VERTEX_API_KEY' ? { value: 'vertex-key', source: 'refs' } : undefined; },
          async readRecord(key) { return records.get(key); },
        };
      },
    };
    assert.equal(await resolveCredential(ctx, 'GOOGLE_CLOUD_PROJECT', 'google-vertex'), 'demo-project');
    assert.equal(await resolveCredential(ctx, 'GOOGLE_CLOUD_LOCATION', 'google-vertex'), 'eu');
    assert.equal(await resolveCredential(ctx, 'GOOGLE_APPLICATION_CREDENTIALS', 'google-vertex'), 'C:/keys/sa.json');
    assert.equal(await resolveRefOrLiteral(ctx, 'GOOGLE_CLOUD_LOCATION', undefined, 'google-vertex'), 'eu');
    assert.equal(await resolveCredential(ctx, 'GOOGLE_VERTEX_API_KEY', 'google-vertex'), 'vertex-key');
  });
});

describe('OpenAI Responses transport', () => {
  it('uploads WAV audio, sends a native input_audio item, streams text and preserves replay state', async () => {
    const requests = [];
    const uploads = [];
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { TEST_OPENAI_KEY: 'secret-test-key' } });
    const fakeFetch = async (url, init) => {
      const parsed = new URL(url);
      requests.push({ path: parsed.pathname, headers: init.headers, body: init.body });
      if (init.method === 'POST' && parsed.pathname === '/v1/files') {
        uploads.push(init.body);
        assert.equal(init.headers.authorization, 'Bearer secret-test-key');
        const file = init.body.get('file');
        const bytes = Buffer.from(await file.arrayBuffer());
        assert.equal(bytes.length, audioRef.bytes);
        assert.equal(init.body.get('purpose'), 'user_data');
        assert.equal(file.name, 'voice.wav');
        return jsonResponse({ id: `file-${uploads.length}`, bytes: bytes.length });
      }
      if (init.method === 'GET' && parsed.pathname === '/v1/files/file-1') {
        return jsonResponse({ id: 'file-1', purpose: 'user_data' });
      }
      if (init.method === 'POST' && parsed.pathname === '/v1/responses') {
        const body = JSON.parse(init.body);
        const user = body.input.find((item) => item.role === 'user');
        assert.ok(user.content.some((part) => part.type === 'input_audio' && part.file_id === 'file-1'));
        assert.equal(body.instructions, 'Answer briefly.');
        assert.equal(body.tools.some((tool) => tool.name === 'lookup' && tool.type === 'function'), true);
        assert.equal(body.model, 'gpt-test');
        return sse(openAiResponseWriteEvents('It is a 440 Hz tone.'));
      }
      assert.fail(`Unexpected request ${init.method} ${url}`);
    };
    const uploader = createUploader({ fetchImpl: fakeFetch });
    const config = normalizeConfig({ providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'files', videoMode: 'server' } } });
    const options = mediaOptions(audioRef);
    const chunks = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch, uploader }));
    const text = chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join('');
    assert.equal(text, 'It is a 440 Hz tone.');
    assert.equal(chunks.some((c) => c.type === 'block-end' && c.block.type === 'text'), true);
    const usage = chunks.find((c) => c.type === 'usage');
    assert.deepEqual(usage.usage, { inputTokens: 100, outputTokens: 7, totalTokens: 127, cacheReadTokens: 20, reasoningTokens: 2 });
    const finish = replayFromFinish(chunks);
    assert.equal(finish.response.kind, 'media-replay');
    assert.equal(finish.response.items.some((item) => item.type === 'message'), true);
    await uploader.dispose();
  });

  it('streams OpenAI Responses tool calls and replays assistant history with function_call_output', async () => {
    let call = 0;
    const bodies = [];
    const fakeFetch = async (url, init) => {
      const parsed = new URL(url);
      if (init.method === 'POST' && parsed.pathname === '/v1/files') {
        return jsonResponse({ id: 'file-fixed', bytes: audioRef.bytes });
      }
      if (init.method === 'GET') return jsonResponse({ id: 'file-fixed', purpose: 'user_data' });
      if (init.method === 'POST' && parsed.pathname === '/v1/responses') {
        const body = JSON.parse(init.body);
        bodies.push(body);
        call += 1;
        if (call === 1) {
          return sse([
            { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '' } },
            { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '{"q":' },
            { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 0, delta: '"tone"}' },
            { type: 'response.output_item.done', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"tone"}', status: 'completed' } },
            { type: 'response.completed', response: { id: 'resp_tool', status: 'completed', output: [{ id: 'fc_1', type: 'function_call', call_id: 'call_abc', name: 'lookup', arguments: '{"q":"tone"}', status: 'completed' }], usage: { input_tokens: 30, output_tokens: 9 } } },
          ]);
        }
        return sse(openAiResponseWriteEvents('The lookup says 440 Hz.'));
      }
      assert.fail(`Unexpected request ${init.method} ${url}`);
    };
    const uploader = createUploader({ fetchImpl: fakeFetch });
    const config = normalizeConfig({ providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'files' } } });
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { TEST_OPENAI_KEY: 'k' } });
    const options = mediaOptions(audioRef);
    const first = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch, uploader }));
    const toolBlock = first.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block;
    assert.deepEqual(toolBlock, { type: 'tool-call', id: 'call_abc', name: 'lookup', arguments: '{"q":"tone"}' });
    assert.equal(first.some((c) => c.type === 'finish' && c.reason.kind === 'tool-calls'), true);
    const replay = replayFromFinish(first).response;
    const secondOptions = {
      ...options,
      messages: [
        ...options.messages,
        { role: 'assistant', content: [{ type: 'tool-call', id: 'call_abc', name: 'lookup', arguments: '{"q":"tone"}' }], source: { kind: 'model', provider: 'test', model: 'gpt-test', replayState: { response: replay } } },
        { role: 'tool', toolCallId: 'call_abc', content: [{ type: 'text', text: '440 Hz' }], source: { kind: 'tool', callId: 'call_abc' } },
      ],
    };
    const second = await collect(directMediaStream(secondOptions, ctx, config, { fetch: fakeFetch, uploader }));
    const secondBody = bodies[1];
    assert.ok(secondBody.input.some((item) => item.type === 'function_call' && item.call_id === 'call_abc' && item.name === 'lookup'));
    assert.ok(secondBody.input.some((item) => item.type === 'function_call_output' && item.call_id === 'call_abc' && item.output === '440 Hz'));
    assert.equal(second.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'The lookup says 440 Hz.');
    await uploader.dispose();
  });

  it('runs the client video_read loop, feeds frames/audio back, and emits only the final answer', async () => {
    let call = 0;
    const bodies = [];
    const fakeFetch = async (initBody) => {
      call += 1;
      bodies.push(JSON.parse(initBody));
      if (call === 1) {
        const videoItem = {
          id: 'vrc_1', type: 'video_read_call', call_id: 'call_video', execution: 'client',
          status: 'in_progress', video_id: videoRef.attachmentId, start_seconds: 0, end_seconds: 1.5,
          modalities: ['frames', 'audio'], frames: { fps: 1, size: { width: 320, height: 180 } },
        };
        return sse([
          { type: 'response.output_item.added', output_index: 1, item: videoItem },
          { type: 'response.output_item.done', output_index: 1, item: { ...videoItem, status: 'completed' } },
          { type: 'response.completed', response: { id: 'resp_v1', status: 'completed', output: [videoItem], usage: { input_tokens: 50, output_tokens: 10 } } },
        ]);
      }
      const videoOutput = bodies[1].input.find((item) => item.type === 'video_read_call_output');
      assert.ok(videoOutput, 'second request carries the video reader output');
      assert.equal(videoOutput.execution, 'client');
      assert.equal(videoOutput.output.frames.length >= 1, true);
      assert.equal(videoOutput.output.frames[0].image_url.startsWith('data:image/jpeg;base64,'), true);
      assert.equal(videoOutput.output.audio.audio_url.startsWith('data:audio/wav;base64,'), true);
      return sse(openAiResponseWriteEvents('The clip shows a test pattern with a tone.'));
    };
    const fetchImpl = async (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname === '/v1/responses') return fakeFetch(init.body);
      assert.fail(`Unexpected ${url}`);
    };
    const config = normalizeConfig({ providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline', videoMode: 'client' } } });
    const ctx = makeContext({ paths: { [videoRef.attachmentId]: videoPath }, credentials: { TEST_OPENAI_KEY: 'k' } });
    const options = mediaOptions(videoRef);
    const chunks = await collect(directMediaStream(options, ctx, config, { fetch: fetchImpl }));
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].store, false);
    assert.deepEqual(bodies[0].include, ['reasoning.encrypted_content']);
    const reference = bodies[0].input.find((item) => item.role === 'user').content.find((part) => part.type === 'input_video_reference');
    assert.deepEqual(reference, { type: 'input_video_reference', execution: 'client', video_id: videoRef.attachmentId });
    assert.ok(bodies[0].tools.some((tool) => tool.type === 'video_read' && tool.execution === 'client'));
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'The clip shows a test pattern with a tone.');
    assert.equal(chunks.some((c) => c.type === 'finish' && c.reason.kind === 'stop'), true);
  });
});

describe('Gemini and OpenAI-compatible transports', () => {
  it('sends Gemini inline audio, parses signatures/tool calls, and builds functionResponse history', async () => {
    const bodies = [];
    let call = 0;
    const fakeFetch = async (url, init) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, '/v1beta/models/gemini-test:streamGenerateContent');
      assert.equal(parsed.searchParams.get('alt'), 'sse');
      assert.equal(parsed.searchParams.has('key'), false, 'API key stays in a header');
      assert.equal(init.headers['x-goog-api-key'], 'gemini-secret');
      const body = JSON.parse(init.body);
      bodies.push(body);
      call += 1;
      if (call === 1) {
        return sse([
          { candidates: [{ content: { role: 'model', parts: [{ text: 'I will check.', thoughtSignature: 'sig-text' }] } }] },
          { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'tone' } }, thoughtSignature: 'sig-call' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 50, cachedContentTokenCount: 10, candidatesTokenCount: 6, thoughtsTokenCount: 3, totalTokenCount: 59 } },
        ]);
      }
      return sse([
        { candidates: [{ content: { role: 'model', parts: [{ text: 'It is 440 Hz.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 70, candidatesTokenCount: 5, totalTokenCount: 75 } },
      ]);
    };
    const config = normalizeConfig({ providers: { test: { protocol: 'gemini', apiKeyEnv: 'GEMINI_TEST_KEY', baseURL: 'https://generativelanguage.googleapis.com/v1beta', upload: 'inline' } } });
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { GEMINI_TEST_KEY: 'gemini-secret' } });
    const options = mediaOptions(audioRef, { model: 'gemini-test' });
    const first = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch }));
    const user = bodies[0].contents.find((content) => content.role === 'user');
    const audioPart = user.parts.find((part) => part.inline_data);
    assert.equal(audioPart.inline_data.mime_type, 'audio/wav');
    assert.equal(Buffer.from(audioPart.inline_data.data, 'base64').length, audioRef.bytes);
    assert.equal(bodies[0].systemInstruction.parts[0].text, 'Answer briefly.');
    const declaration = bodies[0].tools[0].functionDeclarations.find((tool) => tool.name === 'lookup');
    assert.equal('additionalProperties' in declaration.parameters, false);
    assert.ok(Array.isArray(declaration.parameters.required));
    const toolBlock = first.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block;
    assert.equal(toolBlock.name, 'lookup');
    assert.deepEqual(JSON.parse(toolBlock.arguments), { q: 'tone' });
    assert.equal(first.some((c) => c.type === 'finish' && c.reason.kind === 'tool-calls'), true);
    const usage = first.find((c) => c.type === 'usage').usage;
    assert.deepEqual(usage, { inputTokens: 40, outputTokens: 6, totalTokens: 59, cacheReadTokens: 10, reasoningTokens: 3 });
    const replay = replayFromFinish(first).response;
    assert.ok(replay.parts.some((part) => part.thoughtSignature === 'sig-call' && part.functionCall?.name === 'lookup'));

    const secondOptions = {
      ...options,
      messages: [
        ...options.messages,
        { role: 'assistant', content: [{ type: 'text', text: 'I will check.' }, { type: 'tool-call', id: toolBlock.id, name: 'lookup', arguments: '{"q":"tone"}' }], source: { kind: 'model', provider: 'test', model: 'gemini-test', replayState: { response: replay } } },
        { role: 'tool', toolCallId: toolBlock.id, content: [{ type: 'text', text: '440 Hz' }], source: { kind: 'tool', callId: toolBlock.id } },
      ],
    };
    const second = await collect(directMediaStream(secondOptions, ctx, config, { fetch: fakeFetch }));
    const modelTurn = bodies[1].contents.find((content) => content.role === 'model');
    assert.ok(modelTurn.parts.some((part) => part.functionCall?.name === 'lookup'));
    assert.ok(modelTurn.parts.some((part) => part.thoughtSignature === 'sig-call'));
    const responseTurn = bodies[1].contents.find((content) => content.parts?.some((part) => part.functionResponse));
    const fnResponse = responseTurn.parts.find((part) => part.functionResponse).functionResponse;
    assert.equal(fnResponse.name, 'lookup');
    assert.equal(fnResponse.response.result, '440 Hz');
    assert.equal(second.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'It is 440 Hz.');
  });

  it('uses the EU multi-region Vertex endpoint and inline audio with an API key', async () => {
    let request;
    const fakeFetch = async (url, init) => {
      request = { url: new URL(url), init, body: JSON.parse(init.body) };
      return sse([
        { candidates: [{ content: { role: 'model', parts: [{ text: 'A tone.' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2, totalTokenCount: 22 } },
      ]);
    };
    const config = normalizeConfig({
      discoverRoutes: false,
      providers: {
        'google-vertex': {
          protocol: 'gemini-vertex', apiKeyEnv: 'GOOGLE_VERTEX_API_KEY',
          baseURL: 'https://{location}-aiplatform.googleapis.com', upload: 'inline',
          project: 'demo-project', location: 'eu', serviceAccountRef: 'GOOGLE_APPLICATION_CREDENTIALS',
        },
      },
    });
    const ctx = makeContext({
      paths: { [audioRef.attachmentId]: audioPath },
      credentials: { GOOGLE_VERTEX_API_KEY: 'vertex-api-key' },
    });
    const options = mediaOptions(audioRef, { provider: 'google-vertex', model: 'gemini-test' });
    const chunks = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch }));
    assert.equal(request.url.origin, 'https://aiplatform.eu.rep.googleapis.com');
    assert.equal(request.url.pathname, '/v1/projects/demo-project/locations/eu/publishers/google/models/gemini-test:streamGenerateContent');
    assert.equal(request.init.headers['x-goog-api-key'], 'vertex-api-key');
    const user = request.body.contents.find((content) => content.role === 'user');
    assert.equal(user.parts.find((part) => part.inline_data).inline_data.mime_type, 'audio/wav');
    assert.equal(chunks.filter((chunk) => chunk.type === 'text-delta').map((chunk) => chunk.text).join(''), 'A tone.');
  });

  it('sends OpenAI-compatible Chat Completions audio and replays tool extras/reasoning', async () => {
    const bodies = [];
    let call = 0;
    const fakeFetch = async (url, init) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, '/v1/chat/completions');
      const body = JSON.parse(init.body);
      bodies.push(body);
      call += 1;
      if (call === 1) {
        return sse([
          { choices: [{ delta: { reasoning_content: 'thinking' } }] },
          { choices: [{ delta: { content: 'Checking. ' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":' }, extra_content: { google: { thought_signature: 'sig-chat' } } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"tone"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 80, completion_tokens: 12, total_tokens: 92, prompt_tokens_details: { cached_tokens: 20 } } },
        ]);
      }
      return sse([
        { choices: [{ delta: { content: 'It is 440 Hz.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 90, completion_tokens: 5, total_tokens: 95 } },
      ]);
    };
    const config = normalizeConfig({ providers: { test: { protocol: 'openai-chat', apiKeyEnv: 'OPENAI_TEST_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline' } } });
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { OPENAI_TEST_KEY: 'chat-secret' } });
    const options = mediaOptions(audioRef);
    const first = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch }));
    const user = bodies[0].messages.find((message) => message.role === 'user');
    assert.equal(Array.isArray(user.content), true);
    const audioPart = user.content.find((part) => part.type === 'input_audio');
    assert.equal(audioPart.input_audio.format, 'wav');
    assert.equal(audioPart.input_audio.data.length > 100, true);
    const toolBlock = first.find((c) => c.type === 'block-end' && c.block.type === 'tool-call').block;
    assert.equal(toolBlock.name, 'lookup');
    assert.equal(toolBlock.arguments, '{"q":"tone"}');
    assert.equal(first.some((c) => c.type === 'finish' && c.reason.kind === 'tool-calls'), true);
    const replay = replayFromFinish(first).response;
    assert.deepEqual(replay.toolExtras, { call_1: { google: { thought_signature: 'sig-chat' } } });
    assert.equal(replay.reasoning, 'thinking');
    const secondOptions = {
      ...options,
      messages: [
        ...options.messages,
        { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }, { type: 'tool-call', id: 'call_1', name: 'lookup', arguments: '{"q":"tone"}' }], source: { kind: 'model', provider: 'test', model: 'gpt-test', replayState: { response: replay } } },
        { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '440 Hz' }], source: { kind: 'tool', callId: 'call_1' } },
      ],
    };
    const second = await collect(directMediaStream(secondOptions, ctx, config, { fetch: fakeFetch }));
    const assistant = bodies[1].messages.find((message) => message.role === 'assistant');
    assert.equal(assistant.reasoning_content, 'thinking');
    assert.deepEqual(assistant.tool_calls[0].extra_content, { google: { thought_signature: 'sig-chat' } });
    const toolMessage = bodies[1].messages.find((message) => message.role === 'tool');
    assert.equal(toolMessage.tool_call_id, 'call_1');
    assert.equal(toolMessage.content, '440 Hz');
    assert.equal(second.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'It is 440 Hz.');
  });
});

describe('long media segmentation', () => {
  it('splits long audio into timed segment analyses, caches notes, and synthesizes with tools', async () => {
    const requests = [];
    let segmentCalls = 0;
    let finalCalls = 0;
    const fakeFetch = async (url, init) => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, '/v1/responses');
      const body = JSON.parse(init.body);
      requests.push(body);
      if (typeof body.instructions === 'string' && body.instructions.includes('分段观察员')) {
        segmentCalls += 1;
        assert.equal(body.tools, undefined);
        const user = body.input.find((item) => item.role === 'user');
        assert.ok(user.content.some((part) => part.type === 'input_audio' && part.audio_url?.startsWith('data:audio/mpeg;base64,')));
        return sse(openAiResponseWriteEvents(`segment-note-${segmentCalls}`));
      }
      finalCalls += 1;
      assert.ok(body.tools.some((tool) => tool.name === 'lookup'));
      return sse(openAiResponseWriteEvents('final synthesized answer'));
    };
    const config = normalizeConfig({
      providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline', videoMode: 'frames' } },
      segmentSeconds: 0.3, segmentOverlapSeconds: 0.05, segmentConcurrency: 1,
      segmentTimeoutMs: 30_000, segmentMaxTokens: 512, segmentRetries: 0,
      segmentMaxSegments: 20, segmentVideoWidth: 64, segmentVideoFps: 2,
    });
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { TEST_OPENAI_KEY: 'k' } });
    const options = mediaOptions(audioRef);
    const cache = { assets: new Map(), hash: new Map(), segmentAnalyses: new Map() };

    const first = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch, cache }));
    assert.equal(segmentCalls, 3);
    assert.equal(finalCalls, 1);
    assert.equal(first.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'final synthesized answer');
    const finalBody = requests.at(-1);
    const finalUserText = finalBody.input
      .filter((item) => item.role === 'user')
      .flatMap((item) => item.content)
      .filter((part) => part.type === 'input_text')
      .map((part) => part.text)
      .join('\n');
    assert.match(finalUserText, /长媒体分段分析/);
    assert.match(finalUserText, /segment-note-1/);
    assert.match(finalUserText, /segment-note-2/);
    assert.match(finalUserText, /segment-note-3/);
    assert.deepEqual(first.find((chunk) => chunk.type === 'usage').usage, {
      inputTokens: 400, outputTokens: 28, totalTokens: 508, cacheReadTokens: 80, reasoningTokens: 8,
    });

    const second = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch, cache }));
    assert.equal(segmentCalls, 3, 'cached segment notes avoid repeat model calls');
    assert.equal(finalCalls, 2);
    assert.equal(second.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'final synthesized answer');
    assert.deepEqual(second.find((chunk) => chunk.type === 'usage').usage, {
      inputTokens: 100, outputTokens: 7, totalTokens: 127, cacheReadTokens: 20, reasoningTokens: 2,
    });
  });

  it('retries one failed segment and still sends the synthesized final request', async () => {
    let segmentAttempts = 0;
    let finalCalls = 0;
    const fakeFetch = async (url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(new URL(url).pathname, '/v1/responses');
      if (typeof body.instructions === 'string' && body.instructions.includes('分段观察员')) {
        segmentAttempts += 1;
        if (segmentAttempts === 1) throw new TypeError('temporary network failure');
        return sse(openAiResponseWriteEvents(`note-after-retry-${segmentAttempts}`));
      }
      finalCalls += 1;
      return sse(openAiResponseWriteEvents('final after retry'));
    };
    const config = normalizeConfig({
      providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline', videoMode: 'frames' } },
      segmentSeconds: 0.4, segmentOverlapSeconds: 0.05, segmentConcurrency: 1,
      segmentTimeoutMs: 30_000, segmentMaxTokens: 512, segmentRetries: 1, segmentMaxSegments: 20,
    });
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { TEST_OPENAI_KEY: 'k' } });
    const chunks = await collect(directMediaStream(mediaOptions(audioRef), ctx, config, { fetch: fakeFetch }));
    assert.equal(segmentAttempts, 3);
    assert.equal(finalCalls, 1);
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'final after retry');
  });

  it('segments video natively for Gemini and includes segment notes in the final synthesis', async () => {
    let segmentCalls = 0;
    let finalCalls = 0;
    const fakeFetch = async (url, init) => {
      const parsed = new URL(url);
      assert.match(parsed.pathname, /:streamGenerateContent$/);
      const body = JSON.parse(init.body);
      if (body.systemInstruction?.parts?.[0]?.text?.includes('分段观察员')) {
        segmentCalls += 1;
        const mediaPart = body.contents[0].parts.find((part) => part.inline_data);
        assert.equal(mediaPart.inline_data.mime_type, 'video/mp4');
        return sse([{ candidates: [{ content: { role: 'model', parts: [{ text: `video-note-${segmentCalls}` }] }, finishReason: 'STOP' }] }]);
      }
      finalCalls += 1;
      assert.match(JSON.stringify(body.contents), /video-note-1/);
      return sse([{ candidates: [{ content: { role: 'model', parts: [{ text: 'final video answer' }] }, finishReason: 'STOP' }] }]);
    };
    const config = normalizeConfig({
      providers: { test: { protocol: 'gemini', apiKeyEnv: 'GEMINI_TEST_KEY', baseURL: 'https://generativelanguage.googleapis.com/v1beta', upload: 'inline' } },
      segmentSeconds: 0.6, segmentOverlapSeconds: 0.1, segmentConcurrency: 1,
      segmentTimeoutMs: 30_000, segmentMaxTokens: 512, segmentRetries: 0, segmentMaxSegments: 20,
      segmentVideoWidth: 64, segmentVideoFps: 2,
    });
    const ctx = makeContext({ paths: { [videoRef.attachmentId]: videoPath }, credentials: { GEMINI_TEST_KEY: 'gemini-secret' } });
    const chunks = await collect(directMediaStream(mediaOptions(videoRef, { model: 'gemini-test' }), ctx, config, { fetch: fakeFetch }));
    assert.ok(segmentCalls >= 2);
    assert.equal(finalCalls, 1);
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'final video answer');
  });

  it('caps frame-fallback video segments at the video read limit so the tail is not skipped', async () => {
    const longDir = await mkdtemp(join(tmpdir(), 'dsh-media-long-video-'));
    const longVideo = join(longDir, 'long.mp4');
    try {
      await run(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
        '-f', 'lavfi', '-i', 'testsrc2=size=64x48:rate=2',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000',
        '-t', '65', '-c:v', 'mpeg4', '-q:v', '10', '-c:a', 'aac', '-shortest', longVideo,
      ]);
      const longRef = {
        attachmentId: 'att-long-video', name: 'long.mp4', bytes: (await readFile(longVideo)).length,
      };
      let segmentCalls = 0;
      let finalCalls = 0;
      const fakeFetch = async (url, init) => {
        assert.equal(new URL(url).pathname, '/v1/chat/completions');
        const body = JSON.parse(init.body);
        const isSegment = body.messages?.[0]?.role === 'system' && body.messages[0].content.includes('分段观察员');
        if (isSegment) {
          segmentCalls += 1;
          const user = body.messages.find((message) => message.role === 'user');
          const parts = Array.isArray(user.content) ? user.content : [];
          assert.ok(parts.some((part) => part.type === 'image_url'), 'segment keeps visual frames');
          assert.ok(parts.some((part) => part.type === 'input_audio'), 'segment keeps the audio track');
          return sse([{ choices: [{ delta: { content: `long-video-note-${segmentCalls}` }, finish_reason: 'stop' }] }]);
        }
        finalCalls += 1;
        assert.match(JSON.stringify(body.messages), /long-video-note-1/);
        assert.match(JSON.stringify(body.messages), /long-video-note-2/);
        return sse([{ choices: [{ delta: { content: 'long final answer' }, finish_reason: 'stop' }] }]);
      };
      const config = normalizeConfig({
        providers: { test: { protocol: 'openai-chat', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline' } },
        segmentSeconds: 120, segmentOverlapSeconds: 0.5, maxFallbackVideoSeconds: 60, maxFallbackFrames: 24,
        segmentConcurrency: 1, segmentTimeoutMs: 60_000, segmentMaxTokens: 256, segmentRetries: 0, segmentMaxSegments: 20,
        segmentVideoWidth: 64, segmentVideoFps: 2,
      });
      const ctx = makeContext({
        paths: { [longRef.attachmentId]: longVideo },
        credentials: { TEST_OPENAI_KEY: 'k' },
      });
      const options = mediaOptions(longRef);
      options.signal = AbortSignal.timeout(120_000);
      const chunks = await collect(directMediaStream(options, ctx, config, { fetch: fakeFetch }));
      assert.equal(segmentCalls, 2);
      assert.equal(finalCalls, 1);
      assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), 'long final answer');
    } finally {
      await rm(longDir, { recursive: true, force: true });
    }
  });

  it('rejects a media file that exceeds the segment count limit', async () => {
    const config = normalizeConfig({
      providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_OPENAI_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline' } },
      segmentSeconds: 0.2, segmentMaxSegments: 1,
    });
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath }, credentials: { TEST_OPENAI_KEY: 'k' } });
    await assert.rejects(collect(directMediaStream(mediaOptions(audioRef), ctx, config, {
      fetch: async () => { throw new Error('network should not be reached'); },
    })), { code: 'MEDIA_SEGMENT_LIMIT' });
  });
});

describe('safety limits and media routing', () => {
  it('rejects unsupported routes, disabled media kinds, oversized files, and oversized durations', async () => {
    const ctx = makeContext({ paths: { [audioRef.attachmentId]: audioPath } });
    const config = normalizeConfig({ maxAudioSeconds: 0.1, providers: { off: { protocol: 'openai-responses', apiKeyEnv: 'TEST_KEY', baseURL: 'https://api.openai.com/v1', audio: false, video: true, upload: 'inline' } } });
    await assert.rejects(prepareMediaRequest(mediaOptions(audioRef), ctx, config), { code: 'MEDIA_ROUTE_UNSUPPORTED' });
    const limited = normalizeConfig({ maxAudioSeconds: 0.1, providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline' } } });
    await assert.rejects(prepareMediaRequest(mediaOptions(audioRef), ctx, limited), { code: 'MEDIA_DURATION_LIMIT' });
    const disabled = normalizeConfig({ maxAudioSeconds: 100, providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_KEY', baseURL: 'https://api.openai.com/v1', audio: false, video: true, upload: 'inline' } } });
    await assert.rejects(prepareMediaRequest(mediaOptions(audioRef), ctx, disabled), { code: 'MEDIA_MODEL_UNSUPPORTED' });
    const tiny = normalizeConfig({ maxFileBytes: 10, providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline' } } });
    await assert.rejects(prepareMediaRequest(mediaOptions(audioRef), ctx, tiny), { code: 'MEDIA_TOO_LARGE' });
  });

  it('ignores auxiliary requests and non-media files', async () => {
    const ctx = makeContext({ paths: { 'att-pdf-1': audioPath } });
    const config = normalizeConfig({ providers: { test: { protocol: 'openai-responses', apiKeyEnv: 'TEST_KEY', baseURL: 'https://api.openai.com/v1', upload: 'inline' } } });
    const pdfRef = { attachmentId: 'att-pdf-1', name: 'notes.pdf', bytes: 100 };
    const options = mediaOptions(pdfRef);
    assert.equal(await prepareMediaRequest(options, ctx, config), null);
    assert.equal(await prepareMediaRequest({ ...options, purpose: 'session-title' }, ctx, config), null);
  });

  it('parses a Responses request without output_text.done using output_item.done text', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { id: 'm', type: 'message', content: [{ type: 'output_text', text: 'fallback text' }] } })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [{ id: 'm', type: 'message', content: [{ type: 'output_text', text: 'fallback text' }] }], usage: { input_tokens: 1, output_tokens: 2 } } })}\n\n`));
        controller.close();
      },
    });
    const state = { signal: AbortSignal.timeout(10000) };
    const sink = {};
    const chunks = await collect(parseOpenAiResponses(new Response(body), state, sink, state.signal));
    assert.equal(chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''), '');
    assert.equal(chunks.find((c) => c.type === 'block-end').block.text, 'fallback text');
    assert.equal(sink.hasBlocks, true);
  });
});
