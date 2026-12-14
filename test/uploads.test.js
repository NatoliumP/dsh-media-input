import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createUploader } from '../uploads.js';

const GOOGLE = {
  family: 'google',
  base: 'https://generativelanguage.googleapis.com/v1beta',
  key: 'test-google-key-not-for-logs',
};
const OPENAI = {
  family: 'openai',
  base: 'https://api.openai.com/v1',
  key: 'test-openai-key-not-for-logs',
};

async function makeAsset(contents, { name = 'capture.mp4', mime = 'video/mp4', kind = 'video' } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-media-input-'));
  const path = join(directory, name.replaceAll('/', '_').replaceAll('\\', '_'));
  await writeFile(path, contents);
  const digest = createHash('sha256').update(contents).digest('hex');
  return {
    path,
    cleanup: () => rm(directory, { recursive: true, force: true }),
    asset: {
      path,
      name,
      mime,
      kind,
      bytes: contents.byteLength,
      id: `sha256:${digest}`,
    },
  };
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function googleFile(state) {
  return {
    file: {
      name: 'files/media-123',
      uri: 'https://generativelanguage.googleapis.com/v1beta/files/media-123',
      state,
    },
  };
}

test('Gemini resumable chunks, ACTIVE polling, verified cache hit and remote cleanup', async () => {
  const contents = Buffer.alloc(8 * 1024 * 1024 + 19, 0x61);
  const fixture = await makeAsset(contents, { name: 'private\\folder\\clip.mp4' });
  let uploader;
  const calls = [];
  const progress = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    assert.equal(init.redirect, 'manual');
    const parsed = new URL(url);
    if (init.method === 'POST' && parsed.pathname === '/upload/v1beta/files' && !parsed.searchParams.has('upload_id')) {
      assert.equal(init.headers['x-goog-api-key'], GOOGLE.key);
      assert.equal(init.headers['x-goog-upload-protocol'], 'resumable');
      assert.equal(init.headers['x-goog-upload-header-content-length'], String(contents.length));
      assert.equal(JSON.parse(init.body).file.display_name, 'clip.mp4');
      assert.equal(init.body.includes(fixture.path), false);
      return new Response(null, {
        headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=opaque' },
      });
    }
    if (init.method === 'POST' && parsed.searchParams.has('upload_id')) {
      assert.equal(init.headers['x-goog-api-key'], GOOGLE.key);
      const offset = Number(init.headers['x-goog-upload-offset']);
      const length = init.body.byteLength;
      assert.equal(offset, calls.filter(call => call.url.includes('upload_id')).slice(0, -1).reduce((sum, call) => sum + call.init.body.byteLength, 0));
      if (init.headers['x-goog-upload-command'] === 'upload') {
        return new Response(null, { status: 308 });
      }
      assert.equal(offset + length, contents.length);
      assert.equal(init.headers['x-goog-upload-command'], 'upload, finalize');
      return jsonResponse(googleFile('PROCESSING'));
    }
    if (init.method === 'GET' && parsed.pathname === '/v1beta/files/media-123') {
      return jsonResponse(googleFile('ACTIVE'));
    }
    if (init.method === 'DELETE' && parsed.pathname === '/v1beta/files/media-123') {
      return new Response(null, { status: 204 });
    }
    assert.fail(`Unexpected request ${init.method} ${parsed.pathname}`);
  };

  uploader = createUploader({ fetchImpl: fakeFetch });

  try {
    const first = await uploader.get(GOOGLE, fixture.asset, undefined, text => progress.push(text));
    assert.equal(first, 'https://generativelanguage.googleapis.com/v1beta/files/media-123');
    assert.ok(progress.every(text => /[\u4e00-\u9fff]/u.test(text)));
    assert.equal(calls.filter(call => call.url.includes('upload_id')).length, 2);
    assert.equal(calls.filter(call => call.init.method === 'GET').length, 1);

    const second = await uploader.get(GOOGLE, fixture.asset);
    assert.equal(second, first);
    assert.equal(calls.filter(call => call.url.includes('/upload/v1beta/files')).length, 3);
    assert.equal(calls.filter(call => call.init.method === 'GET').length, 2);
    await uploader.dispose();
    assert.equal(calls.filter(call => call.init.method === 'DELETE').length, 1);
    assert.ok(calls.every(call => !call.url.includes(GOOGLE.key)));
  } finally {
    await uploader.dispose();
    await fixture.cleanup();
  }
});

test('OpenAI multipart upload uses user_data, sanitized filename and account-isolated cache', async () => {
  const contents = Buffer.from('test audio bytes');
  const fixture = await makeAsset(contents, { name: '../private\\meeting.wav', mime: 'audio/wav', kind: 'audio' });
  let uploader;
  const calls = [];
  let uploadCount = 0;
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (init.method === 'POST' && parsed.pathname === '/v1/files') {
      uploadCount += 1;
      assert.equal(init.headers.authorization, `Bearer ${uploadCount === 1 ? OPENAI.key : 'different-account-key'}`);
      assert.equal(init.headers['content-type'], undefined);
      assert.ok(init.body instanceof FormData);
      assert.equal(init.body.get('purpose'), 'user_data');
      const file = init.body.get('file');
      assert.equal(file.name, 'meeting.wav');
      assert.equal(file.type, 'audio/wav');
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), contents);
      assert.equal(file.name.includes(fixture.path), false);
      return jsonResponse({ id: `file-test${uploadCount}`, bytes: contents.length, purpose: 'user_data' });
    }
    if (init.method === 'GET' && parsed.pathname.startsWith('/v1/files/')) {
      const id = parsed.pathname.split('/').at(-1);
      return jsonResponse({ id, purpose: 'user_data' });
    }
    if (init.method === 'DELETE' && parsed.pathname.startsWith('/v1/files/')) {
      return new Response(null, { status: 204 });
    }
    assert.fail(`Unexpected request ${init.method} ${parsed.pathname}`);
  };

  uploader = createUploader({ fetchImpl: fakeFetch });
  try {
    const first = await uploader.get(OPENAI, fixture.asset, undefined, text => assert.match(text, /[\u4e00-\u9fff]/u));
    assert.equal(first, 'file-test1');
    assert.equal(await uploader.get(OPENAI, fixture.asset), first);
    assert.equal(uploadCount, 1);

    const otherAccount = { ...OPENAI, key: 'different-account-key' };
    assert.equal(await uploader.get(otherAccount, fixture.asset), 'file-test2');
    assert.equal(uploadCount, 2);
    assert.ok(calls.every(call => !call.url.includes('test-openai-key')));
    await uploader.dispose();
  } finally {
    await uploader.dispose();
    await fixture.cleanup();
  }
});

test('expired OpenAI file is removed from cache and uploaded again', async () => {
  const contents = Buffer.from('same content across retries');
  const fixture = await makeAsset(contents, { name: 'sound.mp3', mime: 'audio/mpeg', kind: 'audio' });
  const calls = [];
  let uploadCount = 0;
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (init.method === 'POST') {
      uploadCount += 1;
      return jsonResponse({ id: `file-refresh${uploadCount}`, bytes: contents.length });
    }
    if (init.method === 'GET') return new Response('missing', { status: 404 });
    if (init.method === 'DELETE') return new Response(null, { status: 404 });
    assert.fail(`Unexpected request ${init.method} ${parsed.pathname}`);
  };
  const uploader = createUploader({ fetchImpl: fakeFetch });

  try {
    assert.equal(await uploader.get(OPENAI, fixture.asset), 'file-refresh1');
    assert.equal(await uploader.get(OPENAI, fixture.asset), 'file-refresh2');
    assert.equal(uploadCount, 2);
    await uploader.dispose();
  } finally {
    await uploader.dispose();
    await fixture.cleanup();
  }
});

test('caller abort cancels in-flight request and errors omit credentials and local path', async () => {
  const fixture = await makeAsset(Buffer.from('cancel me'));
  const controller = new AbortController();
  let signalAtFetch;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const uploader = createUploader({
    fetchImpl: async (_url, init) => {
      signalAtFetch = init.signal;
      markStarted();
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error(`sensitive ${fixture.path}`)), { once: true });
      });
    },
  });

  try {
    const pending = uploader.get(OPENAI, fixture.asset, controller.signal);
    await started;
    assert.equal(signalAtFetch.aborted, false);
    controller.abort();
    await assert.rejects(pending, error => {
      assert.equal(error.code, 'ABORTED');
      assert.equal(error.message.includes(fixture.path), false);
      assert.equal(error.message.includes(OPENAI.key), false);
      return true;
    });
  } finally {
    await uploader.dispose();
    await fixture.cleanup();
  }
});

test('Gemini processing failure triggers one best-effort remote delete', async () => {
  const fixture = await makeAsset(Buffer.from('video payload'));
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (init.method === 'POST' && parsed.pathname === '/upload/v1beta/files' && !parsed.searchParams.has('upload_id')) {
      return new Response(null, { headers: { 'x-goog-upload-url': 'https://generativelanguage.googleapis.com/upload/v1beta/files?upload_id=fail' } });
    }
    if (init.method === 'POST' && parsed.searchParams.has('upload_id')) return jsonResponse(googleFile('PROCESSING'));
    if (init.method === 'GET') return jsonResponse(googleFile('FAILED'));
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    assert.fail(`Unexpected request ${init.method} ${parsed.pathname}`);
  };
  const instance = createUploader({ fetchImpl: fakeFetch });

  try {
    await assert.rejects(instance.get(GOOGLE, fixture.asset), error => error.code === 'PROCESSING_FAILED');
    assert.equal(calls.filter(call => call.init.method === 'DELETE').length, 1);
  } finally {
    await instance.dispose();
    await fixture.cleanup();
  }
});

test('redirects, provider bodies and local paths never escape through errors', async () => {
  const fixture = await makeAsset(Buffer.from('redirect fixture'));
  let calls = 0;
  const uploader = createUploader({
    fetchImpl: async () => {
      calls += 1;
      return new Response('private response body', {
        status: 302,
        headers: { location: 'https://attacker.example/collect' },
      });
    },
  });
  try {
    await assert.rejects(uploader.get(GOOGLE, fixture.asset), error => {
      assert.equal(error.code, 'REDIRECT_BLOCKED');
      assert.equal(error.message.includes(GOOGLE.key), false);
      assert.equal(error.message.includes(fixture.path), false);
      assert.equal(error.message.includes('attacker.example'), false);
      return true;
    });
    assert.equal(calls, 1);
  } finally {
    await uploader.dispose();
    await fixture.cleanup();
  }
});

test('invalid asset and OpenAI server errors fail without leaking details', async () => {
  const fixture = await makeAsset(Buffer.from('error fixture'), { name: 'voice.wav', mime: 'audio/wav', kind: 'audio' });
  let calls = 0;
  const uploader = createUploader({
    fetchImpl: async (_url, init) => {
      calls += 1;
      assert.equal(init.headers.authorization, `Bearer ${OPENAI.key}`);
      return new Response(`${OPENAI.key} ${fixture.path}`, { status: 500 });
    },
  });
  try {
    await assert.rejects(uploader.get(OPENAI, { ...fixture.asset, kind: 'video' }), error => error.code === 'INVALID_ASSET');
    assert.equal(calls, 0);
    await assert.rejects(uploader.get(OPENAI, fixture.asset), error => {
      assert.equal(error.code, 'PROVIDER_HTTP');
      assert.equal(error.status, 500);
      assert.equal(error.message.includes(OPENAI.key), false);
      assert.equal(error.message.includes(fixture.path), false);
      return true;
    });
  } finally {
    await uploader.dispose();
    await fixture.cleanup();
  }
});
