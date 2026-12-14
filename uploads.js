import { createHash } from 'node:crypto';
import { constants, openAsBlob } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const GOOGLE_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENAI_BASE = 'https://api.openai.com/v1';
const CHUNK_BYTES = 8 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
const UPLOAD_TIMEOUT_MS = 30 * 60_000;
const GOOGLE_PROCESSING_TIMEOUT_MS = 10 * 60_000;
const GOOGLE_POLL_MS = 1_000;
const CLEANUP_TIMEOUT_MS = 15_000;
const GOOGLE_CACHE_TTL_MS = 47 * 60 * 60_000;
const OPENAI_CACHE_TTL_MS = 23 * 60 * 60_000;
const MAX_GOOGLE_BYTES = 20 * 1024 ** 3;
const MAX_OPENAI_BYTES = 512 * 1024 ** 2;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const SHA256_ID = /^sha256:([a-f\d]{64})$/i;
const FILE_ID = /^file-[A-Za-z0-9_-]+$/;
const GOOGLE_FILE_NAME = /^files\/[A-Za-z0-9_-]+$/;
const MIME_TYPE = /^[a-z\d][a-z\d!#$&^_.+-]*\/[a-z\d][a-z\d!#$&^_.+-]*$/i;

const ERROR_MESSAGES = Object.freeze({
  INVALID_ROUTE: '上传路由配置无效。',
  INVALID_ASSET: '媒体文件描述无效。',
  ASSET_READ_FAILED: '读取媒体文件失败。',
  ASSET_CHANGED: '媒体文件内容已变化或校验失败。',
  ABORTED: '媒体上传已取消。',
  TIMEOUT: '媒体上传超时。',
  NETWORK: '连接媒体文件服务失败。',
  REDIRECT_BLOCKED: '媒体文件服务返回了不允许的重定向。',
  PROVIDER_HTTP: '媒体文件服务请求失败。',
  PROVIDER_RESPONSE: '媒体文件服务返回了无效响应。',
  PROCESSING_FAILED: '媒体文件处理失败。',
  DISPOSED: '上传器已关闭。',
});

class UploadError extends Error {
  constructor(code, status) {
    super(ERROR_MESSAGES[code] ?? '媒体上传失败。');
    this.name = 'MediaUploadError';
    this.code = code;
    if (Number.isInteger(status)) this.status = status;
  }
}

function fail(code, status) {
  throw new UploadError(code, status);
}

function report(progress, text) {
  if (typeof progress !== 'function') return;
  try {
    progress(text);
  } catch {
    // UI progress is observational; it must not change upload outcome.
  }
}

function checkAborted(context) {
  if (context.callerSignal?.aborted || context.controller.signal.aborted) fail('ABORTED');
  if (context.deadlineSignal.aborted) fail('TIMEOUT');
}

function makeContext(controller, callerSignal) {
  const deadlineSignal = AbortSignal.timeout(UPLOAD_TIMEOUT_MS);
  const signals = [controller.signal, deadlineSignal];
  if (callerSignal) signals.push(callerSignal);
  return {
    controller,
    callerSignal,
    deadlineSignal,
    signal: AbortSignal.any(signals),
  };
}

function requestContextSignal(context) {
  const requestDeadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return {
    signal: AbortSignal.any([context.signal, requestDeadline]),
    requestDeadline,
  };
}

function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  return /^172\.(1[6-9]|2\d|3[01])\./.test(host);
}

function ensureSameOrigin(url, expectedOrigin) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    fail('PROVIDER_RESPONSE');
  }
  const secure = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isPrivateHost(parsed.hostname));
  if (
    !secure ||
    parsed.origin !== expectedOrigin ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hash !== ''
  ) {
    fail('REDIRECT_BLOCKED');
  }
  return parsed;
}

async function fetchChecked(fetchImpl, url, init, context, expectedOrigin, { resumable308 = false } = {}) {
  checkAborted(context);
  const parsed = ensureSameOrigin(url, expectedOrigin);
  const { signal, requestDeadline } = requestContextSignal(context);
  let response;
  try {
    response = await fetchImpl(parsed.href, {
      ...init,
      redirect: 'manual',
      signal,
    });
  } catch {
    checkAborted(context);
    if (requestDeadline.aborted) fail('TIMEOUT');
    fail('NETWORK');
  }
  checkAborted(context);

  if (response?.redirected === true) fail('REDIRECT_BLOCKED');
  if (typeof response?.url === 'string' && response.url !== '') {
    ensureSameOrigin(response.url, expectedOrigin);
  }
  if (response === null || typeof response !== 'object' || !Number.isInteger(response.status)) {
    fail('PROVIDER_RESPONSE');
  }
  if (response.status >= 300 && response.status < 400) {
    if (resumable308 && response.status === 308 && !response.headers?.get?.('location')) return response;
    fail('REDIRECT_BLOCKED', response.status);
  }
  return response;
}

async function readJson(response) {
  let text;
  try {
    text = await response.text();
  } catch {
    fail('PROVIDER_RESPONSE');
  }
  if (text.length > MAX_RESPONSE_BYTES) fail('PROVIDER_RESPONSE');
  try {
    return JSON.parse(text);
  } catch {
    fail('PROVIDER_RESPONSE');
  }
}

function requireOk(response) {
  if (!response.ok) fail('PROVIDER_HTTP', response.status);
}

function routeInfo(route) {
  if (route === null || typeof route !== 'object') fail('INVALID_ROUTE');
  if (route.family !== 'google' && route.family !== 'openai') fail('INVALID_ROUTE');
  if (
    typeof route.base !== 'string' ||
    typeof route.key !== 'string' ||
    route.key.length === 0 ||
    route.key.length > 8192 ||
    route.key.trim() !== route.key ||
    /[\r\n\0]/.test(route.key)
  ) {
    fail('INVALID_ROUTE');
  }
  let parsed;
  try {
    parsed = new URL(route.base);
  } catch {
    fail('INVALID_ROUTE');
  }
  const secure = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isPrivateHost(parsed.hostname));
  if (!secure || parsed.username || parsed.password || parsed.hash || parsed.search) fail('INVALID_ROUTE');
  const basePath = parsed.pathname.replace(/\/+$/, '');
  return {
    family: route.family,
    base: `${parsed.origin}${basePath}`,
    origin: parsed.origin,
    basePath,
    key: route.key,
    headers: route.family === 'google'
      ? { 'x-goog-api-key': route.key }
      : { authorization: `Bearer ${route.key}` },
  };
}

function assetInfo(asset, family) {
  if (asset === null || typeof asset !== 'object') fail('INVALID_ASSET');
  const digestMatch = typeof asset.id === 'string' ? SHA256_ID.exec(asset.id) : null;
  const maxBytes = family === 'google' ? MAX_GOOGLE_BYTES : MAX_OPENAI_BYTES;
  if (
    typeof asset.path !== 'string' ||
    asset.path.length === 0 ||
    asset.path.includes('\0') ||
    !isAbsolute(asset.path) ||
    typeof asset.name !== 'string' ||
    typeof asset.mime !== 'string' ||
    !MIME_TYPE.test(asset.mime) ||
    (asset.kind !== 'audio' && asset.kind !== 'video') ||
    !asset.mime.toLowerCase().startsWith(`${asset.kind}/`) ||
    !Number.isSafeInteger(asset.bytes) ||
    asset.bytes <= 0 ||
    asset.bytes > maxBytes ||
    digestMatch === null
  ) {
    fail('INVALID_ASSET');
  }
  const leafName = asset.name.normalize('NFC').replaceAll('\\', '/').split('/').at(-1)
    .replace(/[\u0000-\u001f\u007f]/g, '_').trim().slice(0, 255);
  if (leafName === '' || leafName === '.' || leafName === '..') fail('INVALID_ASSET');
  return {
    path: asset.path,
    name: leafName,
    mime: asset.mime.toLowerCase(),
    kind: asset.kind,
    bytes: asset.bytes,
    digest: digestMatch[1].toLowerCase(),
  };
}

async function openLocalFile(asset) {
  let before;
  let handle;
  try {
    before = await lstat(asset.path);
    if (!before.isFile() || before.isSymbolicLink()) fail('INVALID_ASSET');
    handle = await open(asset.path, constants.O_RDONLY);
    const after = await handle.stat();
    if (!after.isFile() || after.size !== asset.bytes) fail('ASSET_CHANGED');
    if (before.dev !== after.dev || before.ino !== after.ino) fail('ASSET_CHANGED');
    return handle;
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    if (error instanceof UploadError) throw error;
    fail('ASSET_READ_FAILED');
  }
}

async function readExact(handle, buffer, position, context) {
  let filled = 0;
  while (filled < buffer.length) {
    checkAborted(context);
    let result;
    try {
      result = await handle.read(buffer, filled, buffer.length - filled, position + filled);
    } catch {
      fail('ASSET_READ_FAILED');
    }
    if (result.bytesRead === 0) fail('ASSET_CHANGED');
    filled += result.bytesRead;
  }
}

async function hashLocalFile(asset, context) {
  const handle = await openLocalFile(asset);
  try {
    const hash = createHash('sha256');
    let position = 0;
    while (position < asset.bytes) {
      checkAborted(context);
      const size = Math.min(CHUNK_BYTES, asset.bytes - position);
      const chunk = Buffer.allocUnsafe(size);
      await readExact(handle, chunk, position, context);
      hash.update(chunk);
      position += size;
    }
    checkAborted(context);
    if (hash.digest('hex') !== asset.digest) fail('ASSET_CHANGED');
  } finally {
    await handle.close().catch(() => {});
  }
}

function cacheKey(route, asset) {
  const accountHash = createHash('sha256').update(route.key).digest('hex');
  return createHash('sha256').update(JSON.stringify([
    route.family,
    route.base,
    accountHash,
    asset.id,
    asset.kind,
    asset.mime,
    asset.bytes,
  ])).digest('hex');
}

function googleUploadUrl(route) {
  const version = /\/v1beta$/.test(route.basePath) ? '/v1beta' : /\/v1$/.test(route.basePath) ? '/v1' : '/v1beta';
  return `${route.origin}/upload${version}/files`;
}

function googleFileUrl(route, name) {
  if (!GOOGLE_FILE_NAME.test(name)) fail('PROVIDER_RESPONSE');
  return `${route.base}/${name}`;
}

function googleUri(route, file) {
  if (typeof file.uri !== 'string') fail('PROVIDER_RESPONSE');
  const parsed = ensureSameOrigin(file.uri, route.origin);
  const name = file.name;
  if (!GOOGLE_FILE_NAME.test(name) || parsed.pathname !== `${route.basePath}/${name}`) fail('PROVIDER_RESPONSE');
  return file.uri;
}

function googleFileValue(payload) {
  const file = payload && typeof payload === 'object' && payload.file && typeof payload.file === 'object'
    ? payload.file
    : payload;
  if (!file || typeof file !== 'object' || !GOOGLE_FILE_NAME.test(file.name ?? '')) fail('PROVIDER_RESPONSE');
  return file;
}

async function deleteRemote(fetchImpl, route, remote) {
  const ctx = { controller: new AbortController(), callerSignal: null, deadlineSignal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) };
  ctx.signal = AbortSignal.any([ctx.controller.signal, ctx.deadlineSignal]);
  let url;
  let headers;
  if (remote.family === 'google') {
    url = googleFileUrl(route, remote.name);
    headers = { ...route.headers };
  } else {
    if (!FILE_ID.test(remote.id)) return;
    url = `${route.base}/files/${encodeURIComponent(remote.id)}`;
    headers = { ...route.headers };
  }
  try {
    const response = await fetchChecked(fetchImpl, url, { method: 'DELETE', headers }, ctx, route.origin);
    if (!response.ok && response.status !== 404 && response.status !== 410) return;
  } catch {
    // Cleanup is best-effort; never surface credentials, paths, or provider bodies.
  }
}

async function cancelGoogleUpload(fetchImpl, route, uploadUrl) {
  const ctx = { controller: new AbortController(), callerSignal: null, deadlineSignal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) };
  ctx.signal = AbortSignal.any([ctx.controller.signal, ctx.deadlineSignal]);
  try {
    await fetchChecked(fetchImpl, uploadUrl, {
      method: 'POST',
      headers: {
        ...route.headers,
        'x-goog-upload-command': 'cancel',
      },
    }, ctx, route.origin);
  } catch {
    // Cancellation is best-effort and never exposes the upload URL.
  }
}

async function sleep(ms, context) {
  checkAborted(context);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      context.signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', onAbort);
      try {
        checkAborted(context);
        reject(new UploadError('ABORTED'));
      } catch (error) {
        reject(error);
      }
    };
    context.signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function pollGoogle(fetchImpl, route, name, context, progress) {
  const deadline = Date.now() + GOOGLE_PROCESSING_TIMEOUT_MS;
  while (true) {
    checkAborted(context);
    const response = await fetchChecked(fetchImpl, googleFileUrl(route, name), {
      method: 'GET',
      headers: { ...route.headers, accept: 'application/json' },
      cache: 'no-store',
    }, context, route.origin);
    if (response.status === 404 || response.status === 410) return { state: 'EXPIRED' };
    requireOk(response);
    const file = googleFileValue(await readJson(response));
    const state = typeof file.state === 'string' ? file.state.toUpperCase() : '';
    if (state === 'ACTIVE') return file;
    if (state === 'FAILED' || state === 'ERROR' || state === 'EXPIRED') return { ...file, state };
    if (state !== 'PROCESSING' && state !== '') fail('PROVIDER_RESPONSE');
    if (Date.now() >= deadline) fail('TIMEOUT');
    report(progress, 'Gemini 正在处理媒体…');
    await sleep(GOOGLE_POLL_MS, context);
  }
}

async function uploadGoogle(fetchImpl, route, asset, context, progress) {
  let remote;
  let resumableUrl;
  try {
    report(progress, '正在连接 Gemini 文件接口…');
    const startResponse = await fetchChecked(fetchImpl, googleUploadUrl(route), {
      method: 'POST',
      headers: {
        ...route.headers,
        'content-type': 'application/json',
        'x-goog-upload-protocol': 'resumable',
        'x-goog-upload-command': 'start',
        'x-goog-upload-header-content-length': String(asset.bytes),
        'x-goog-upload-header-content-type': asset.mime,
      },
      body: JSON.stringify({ file: { display_name: asset.name } }),
    }, context, route.origin);
    requireOk(startResponse);
    resumableUrl = startResponse.headers?.get?.('x-goog-upload-url');
    if (typeof resumableUrl !== 'string' || resumableUrl === '') fail('PROVIDER_RESPONSE');
    ensureSameOrigin(resumableUrl, route.origin);

    const handle = await openLocalFile(asset);
    let finalFile;
    const hash = createHash('sha256');
    try {
      let offset = 0;
      while (offset < asset.bytes) {
        checkAborted(context);
        const size = Math.min(CHUNK_BYTES, asset.bytes - offset);
        const chunk = Buffer.allocUnsafe(size);
        await readExact(handle, chunk, offset, context);
        hash.update(chunk);
        const isFinal = offset + size === asset.bytes;
        const chunkResponse = await fetchChecked(fetchImpl, resumableUrl, {
          method: 'POST',
          headers: {
            ...route.headers,
            'content-type': asset.mime,
            'x-goog-upload-offset': String(offset),
            'x-goog-upload-command': isFinal ? 'upload, finalize' : 'upload',
          },
          body: chunk,
        }, context, route.origin, { resumable308: !isFinal });
        if (isFinal) {
          requireOk(chunkResponse);
          finalFile = googleFileValue(await readJson(chunkResponse));
          remote = { family: 'google', name: finalFile.name };
        } else if (!chunkResponse.ok && chunkResponse.status !== 308) {
          fail('PROVIDER_HTTP', chunkResponse.status);
        }
        offset += size;
        report(progress, `正在上传媒体（${Math.min(99, Math.floor(offset * 100 / asset.bytes))}%）…`);
      }
    } finally {
      await handle.close().catch(() => {});
    }
    if (hash.digest('hex') !== asset.digest) fail('ASSET_CHANGED');
    if (!finalFile || !remote) fail('PROVIDER_RESPONSE');

    if (typeof finalFile.state === 'string' && finalFile.state.toUpperCase() === 'ACTIVE') {
      return { value: googleUri(route, finalFile), remote };
    }
    report(progress, 'Gemini 正在处理媒体…');
    const activeFile = await pollGoogle(fetchImpl, route, finalFile.name, context, progress);
    if (activeFile.state !== 'ACTIVE') fail('PROCESSING_FAILED');
    return { value: googleUri(route, activeFile), remote };
  } catch (error) {
    if (remote) await deleteRemote(fetchImpl, route, remote);
    else if (resumableUrl) await cancelGoogleUpload(fetchImpl, route, resumableUrl);
    throw error;
  }
}

async function uploadOpenAI(fetchImpl, route, asset, context, progress) {
  let remote;
  try {
    report(progress, '正在上传媒体到 OpenAI…');
    let blob;
    try {
      blob = await openAsBlob(asset.path, { type: asset.mime });
    } catch {
      fail('ASSET_READ_FAILED');
    }
    if (blob.size !== asset.bytes || blob.type.toLowerCase() !== asset.mime) fail('ASSET_CHANGED');
    const form = new FormData();
    form.append('file', blob, asset.name);
    form.append('purpose', 'user_data');
    const response = await fetchChecked(fetchImpl, `${route.base}/files`, {
      method: 'POST',
      headers: { ...route.headers },
      body: form,
    }, context, route.origin);
    requireOk(response);
    const uploaded = await readJson(response);
    if (!uploaded || typeof uploaded !== 'object' || !FILE_ID.test(uploaded.id ?? '')) fail('PROVIDER_RESPONSE');
    remote = { family: 'openai', id: uploaded.id };
    if (Number.isInteger(uploaded.bytes) && uploaded.bytes !== asset.bytes) fail('ASSET_CHANGED');
    await hashLocalFile(asset, context);
    return { value: uploaded.id, remote };
  } catch (error) {
    if (remote) await deleteRemote(fetchImpl, route, remote);
    throw error;
  }
}

async function validateCached(fetchImpl, route, entry, context, progress) {
  if (route.family === 'google') {
    let response;
    try {
      response = await fetchChecked(fetchImpl, googleFileUrl(route, entry.remote.name), {
        method: 'GET',
        headers: { ...route.headers, accept: 'application/json' },
        cache: 'no-store',
      }, context, route.origin);
    } catch (error) {
      throw error;
    }
    if (response.status === 404 || response.status === 410) return false;
    requireOk(response);
    const file = googleFileValue(await readJson(response));
    const state = typeof file.state === 'string' ? file.state.toUpperCase() : '';
    if (state === 'ACTIVE') {
      entry.value = googleUri(route, file);
      return true;
    }
    if (state === 'FAILED' || state === 'ERROR' || state === 'EXPIRED') return false;
    if (state !== 'PROCESSING' && state !== '') fail('PROVIDER_RESPONSE');
    report(progress, 'Gemini 正在确认已上传媒体…');
    const activeFile = await pollGoogle(fetchImpl, route, entry.remote.name, context, progress);
    if (activeFile.state !== 'ACTIVE') return false;
    entry.value = googleUri(route, activeFile);
    return true;
  }

  const response = await fetchChecked(fetchImpl, `${route.base}/files/${encodeURIComponent(entry.remote.id)}`, {
    method: 'GET',
    headers: { ...route.headers, accept: 'application/json' },
    cache: 'no-store',
  }, context, route.origin);
  if (response.status === 404 || response.status === 410) return false;
  requireOk(response);
  const file = await readJson(response);
  if (!file || typeof file !== 'object' || file.id !== entry.remote.id || file.deleted === true || file.status === 'deleted') return false;
  return true;
}

function createUploader({ fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  if (typeof fetchImpl !== 'function' || typeof now !== 'function') throw new TypeError('fetchImpl and now must be functions');
  const cache = new Map();
  const remoteEntries = new Set();
  const controllers = new Set();
  const operations = new Set();
  let disposed = false;
  let disposePromise;

  function clearEntry(entry, shouldDelete = true) {
    if (entry.timer) clearTimeout(entry.timer);
    if (cache.get(entry.key) === entry) cache.delete(entry.key);
    remoteEntries.delete(entry);
    if (shouldDelete) return deleteRemote(fetchImpl, entry.route, entry.remote);
    return Promise.resolve();
  }

  function remember(key, route, uploaded) {
    const entry = {
      key,
      route,
      value: uploaded.value,
      remote: uploaded.remote,
      expiresAt: now() + (route.family === 'google' ? GOOGLE_CACHE_TTL_MS : OPENAI_CACHE_TTL_MS),
      timer: null,
    };
    const previous = cache.get(key);
    if (previous) {
      if (previous.timer) clearTimeout(previous.timer);
      remoteEntries.delete(previous);
    }
    cache.set(key, entry);
    remoteEntries.add(entry);
    const ttl = Math.max(1, entry.expiresAt - now());
    entry.timer = setTimeout(() => {
      void clearEntry(entry);
    }, ttl);
    entry.timer.unref?.();
    return entry;
  }

  async function getImpl(routeInput, assetInput, context, progress) {
    checkAborted(context);
    if (disposed) fail('DISPOSED');
    const route = routeInfo(routeInput);
    const asset = assetInfo(assetInput, route.family);
    const key = cacheKey(route, { ...asset, id: assetInput.id });
    report(progress, '正在校验媒体文件…');
    await hashLocalFile(asset, context);

    const cached = cache.get(key);
    if (cached) {
      if (cached.expiresAt <= now()) {
        await clearEntry(cached);
      } else if (await validateCached(fetchImpl, route, cached, context, progress)) {
        checkAborted(context);
        if (disposed) fail('DISPOSED');
        return cached.value;
      } else {
        await clearEntry(cached);
      }
    }
    checkAborted(context);
    if (disposed) fail('DISPOSED');

    const uploaded = route.family === 'google'
      ? await uploadGoogle(fetchImpl, route, asset, context, progress)
      : await uploadOpenAI(fetchImpl, route, asset, context, progress);
    checkAborted(context);
    if (disposed) {
      await deleteRemote(fetchImpl, route, uploaded.remote);
      fail('DISPOSED');
    }

    // Simultaneous identical calls can finish together. Keep one live object and
    // immediately reclaim the redundant remote copy.
    const winner = cache.get(key);
    if (winner && winner.expiresAt > now()) {
      await deleteRemote(fetchImpl, route, uploaded.remote);
      return winner.value;
    }
    if (winner) await clearEntry(winner);
    const entry = remember(key, route, uploaded);
    report(progress, '媒体上传完成。');
    return entry.value;
  }

  function get(route, asset, signal, progress) {
    if (disposed) return Promise.reject(new UploadError('DISPOSED'));
    const controller = new AbortController();
    controllers.add(controller);
    const context = makeContext(controller, signal);
    let operation;
    operation = getImpl(route, asset, context, progress).finally(() => {
      controllers.delete(controller);
      operations.delete(operation);
    });
    operations.add(operation);
    return operation;
  }

  function dispose() {
    if (disposePromise) return disposePromise;
    disposed = true;
    for (const controller of controllers) controller.abort();
    for (const entry of remoteEntries) if (entry.timer) clearTimeout(entry.timer);
    disposePromise = (async () => {
      await Promise.allSettled([...operations]);
      const entries = [...remoteEntries];
      cache.clear();
      remoteEntries.clear();
      await Promise.allSettled(entries.map(entry => deleteRemote(fetchImpl, entry.route, entry.remote)));
    })();
    return disposePromise;
  }

  return { get, dispose };
}

export { createUploader };
