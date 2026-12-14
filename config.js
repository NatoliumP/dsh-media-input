/** Configuration, route discovery, and credential helpers for the media transport. */

const DEFAULT_OPENAI_BASE = 'https://api.openai.com/v1';
const DEFAULT_GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';

function isPrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\./.test(host)) return true;
  if (/^10\./.test(host)) return true;
  if (/^192\.168\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

export function hostOf(value) {
  if (typeof value !== 'string' || value.length === 0) return '';
  try {
    return new URL(value.replace('{location}', 'us-central1')).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function validateBaseURL(value, fallback = '') {
  const raw = typeof value === 'string' && value.length > 0 ? value : fallback;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Object.assign(new Error('媒体模型路由的 baseURL 格式无效。'), { code: 'MEDIA_ROUTE_INVALID' });
  }
  if (url.username || url.password || url.hash) {
    throw Object.assign(new Error('媒体模型路由的 baseURL 含有不接受的字段。'), { code: 'MEDIA_ROUTE_INVALID' });
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isPrivateHost(url.hostname))) {
    throw Object.assign(new Error('媒体模型路由的 baseURL 需要使用 HTTPS。'), { code: 'MEDIA_ROUTE_INVALID' });
  }
  return url.href.replace(/\/+$/, '');
}

export const DEFAULT_PROVIDERS = Object.freeze({
  openai: {
    family: 'openai', protocol: 'openai-responses', apiKeyEnv: 'OPENAI_API_KEY',
    baseURL: DEFAULT_OPENAI_BASE, audio: true, video: true, audioModels: [], videoModels: [],
    videoMode: 'server', upload: 'files',
  },
  gemini: {
    family: 'google', protocol: 'gemini', apiKeyEnv: 'GEMINI_API_KEY',
    baseURL: DEFAULT_GEMINI_BASE, audio: true, video: true, audioModels: [], videoModels: [],
    upload: 'files',
  },
  google: {
    family: 'google', protocol: 'gemini', apiKeyEnv: 'GEMINI_API_KEY',
    baseURL: DEFAULT_GEMINI_BASE, audio: true, video: true, audioModels: [], videoModels: [],
    upload: 'files',
  },
  'google-vertex': {
    family: 'google', protocol: 'gemini-vertex', apiKeyEnv: 'GOOGLE_VERTEX_API_KEY',
    baseURL: 'https://{location}-aiplatform.googleapis.com', audio: true, video: true,
    audioModels: [], videoModels: [], upload: 'inline', projectRef: 'GOOGLE_CLOUD_PROJECT',
    locationRef: 'GOOGLE_CLOUD_LOCATION',
  },
});

export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  discoverRoutes: true,
  maxFileBytes: 1024 * 1024 * 1024,
  maxAudioSeconds: 2 * 60 * 60,
  maxVideoSeconds: 2 * 60 * 60,
  maxInlineBytes: 18 * 1024 * 1024,
  requestTimeoutMs: 10 * 60 * 1000,
  maxFallbackVideoSeconds: 60,
  maxFallbackFrames: 24,
  // Long single media is split into bounded, separately-timed model calls.
  segmentSeconds: 240,
  segmentOverlapSeconds: 2,
  segmentConcurrency: 2,
  segmentTimeoutMs: 3 * 60 * 1000,
  segmentMaxTokens: 3072,
  segmentRetries: 1,
  segmentMaxSegments: 200,
  segmentVideoFps: 2,
  segmentVideoWidth: 640,
  providers: Object.freeze({}),
});

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nonNegativeNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeConfig(raw) {
  const input = plainObject(raw) ? raw : {};
  const segmentSeconds = nonNegativeNumber(input.segmentSeconds, DEFAULT_CONFIG.segmentSeconds);
  const overlap = nonNegativeNumber(input.segmentOverlapSeconds, DEFAULT_CONFIG.segmentOverlapSeconds);
  const segmentOverlapSeconds = segmentSeconds > 0 ? Math.min(overlap, segmentSeconds * 0.5) : 0;
  const requestTimeoutMs = positiveNumber(input.requestTimeoutMs, DEFAULT_CONFIG.requestTimeoutMs);
  const config = {
    ...DEFAULT_CONFIG,
    ...input,
    enabled: input.enabled !== false,
    discoverRoutes: input.discoverRoutes !== false,
    maxFileBytes: positiveNumber(input.maxFileBytes, DEFAULT_CONFIG.maxFileBytes),
    maxAudioSeconds: positiveNumber(input.maxAudioSeconds, DEFAULT_CONFIG.maxAudioSeconds),
    maxVideoSeconds: positiveNumber(input.maxVideoSeconds, DEFAULT_CONFIG.maxVideoSeconds),
    maxInlineBytes: positiveNumber(input.maxInlineBytes, DEFAULT_CONFIG.maxInlineBytes),
    requestTimeoutMs,
    maxFallbackVideoSeconds: Math.min(60, positiveNumber(input.maxFallbackVideoSeconds, DEFAULT_CONFIG.maxFallbackVideoSeconds)),
    maxFallbackFrames: Math.min(240, Math.floor(positiveNumber(input.maxFallbackFrames, DEFAULT_CONFIG.maxFallbackFrames))),
    segmentSeconds,
    segmentOverlapSeconds,
    segmentConcurrency: Math.max(1, Math.min(4, Math.floor(positiveNumber(input.segmentConcurrency, DEFAULT_CONFIG.segmentConcurrency)))),
    segmentTimeoutMs: Math.min(requestTimeoutMs, positiveNumber(input.segmentTimeoutMs, DEFAULT_CONFIG.segmentTimeoutMs)),
    segmentMaxTokens: Math.max(256, Math.min(16384, Math.floor(positiveNumber(input.segmentMaxTokens, DEFAULT_CONFIG.segmentMaxTokens)))),
    segmentRetries: Math.max(0, Math.min(3, Math.floor(nonNegativeNumber(input.segmentRetries, DEFAULT_CONFIG.segmentRetries)))),
    segmentMaxSegments: Math.max(1, Math.min(500, Math.floor(positiveNumber(input.segmentMaxSegments, DEFAULT_CONFIG.segmentMaxSegments)))),
    segmentVideoFps: Math.max(0.25, Math.min(8, positiveNumber(input.segmentVideoFps, DEFAULT_CONFIG.segmentVideoFps))),
    segmentVideoWidth: Math.max(64, Math.min(1920, Math.floor(positiveNumber(input.segmentVideoWidth, DEFAULT_CONFIG.segmentVideoWidth)))),
    providers: plainObject(input.providers) ? { ...input.providers } : {},
  };
  return config;
}

function normalizeRoute(name, raw, config) {
  const route = plainObject(raw) ? raw : {};
  const fallback = DEFAULT_PROVIDERS[name];
  const baseURL = typeof route.baseURL === 'string' && route.baseURL.length > 0 ? route.baseURL : fallback?.baseURL;
  let protocol = typeof route.protocol === 'string' ? route.protocol : fallback?.protocol;
  if (!protocol) {
    protocol = route.family === 'google' ? 'gemini' : 'openai-responses';
  }
  if (!['openai-responses', 'openai-chat', 'gemini', 'gemini-vertex'].includes(protocol)) {
    return null;
  }
  const family = route.family === 'google' || protocol.startsWith('gemini') ? 'google' : 'openai';
  if (!baseURL) return null;
  const host = hostOf(baseURL);
  const officialOpenAI = host === 'api.openai.com';
  const officialGemini = host === 'generativelanguage.googleapis.com';
  const videoMode = ['server', 'client', 'frames'].includes(route.videoMode)
    ? route.videoMode
    : (protocol === 'openai-responses' ? (officialOpenAI ? 'server' : 'frames') : 'frames');
  const upload = ['files', 'inline'].includes(route.upload)
    ? route.upload
    : (protocol === 'gemini-vertex' ? 'inline' : (officialOpenAI || officialGemini ? 'files' : 'inline'));
  return {
    name,
    family,
    protocol,
    apiKeyEnv: typeof route.apiKeyEnv === 'string' && route.apiKeyEnv ? route.apiKeyEnv : fallback?.apiKeyEnv,
    baseURL,
    audio: route.audio !== false,
    video: route.video !== false,
    audioModels: Array.isArray(route.audioModels) ? route.audioModels.filter((v) => typeof v === 'string') : [],
    videoModels: Array.isArray(route.videoModels) ? route.videoModels.filter((v) => typeof v === 'string') : [],
    videoMode,
    upload,
    maxInlineBytes: positiveNumber(route.maxInlineBytes, config.maxInlineBytes),
    maxResponseBytes: positiveNumber(route.maxResponseBytes, 64 * 1024 * 1024),
    project: typeof route.project === 'string' ? route.project : undefined,
    location: typeof route.location === 'string' ? route.location : undefined,
    projectRef: typeof route.projectRef === 'string' ? route.projectRef : fallback?.projectRef ?? 'GOOGLE_CLOUD_PROJECT',
    locationRef: typeof route.locationRef === 'string' ? route.locationRef : fallback?.locationRef ?? 'GOOGLE_CLOUD_LOCATION',
    maxTokensParam: route.maxTokensParam === 'max_completion_tokens' ? 'max_completion_tokens' : 'max_tokens',
    serviceAccountRef: typeof route.serviceAccountRef === 'string' ? route.serviceAccountRef : 'GOOGLE_APPLICATION_CREDENTIALS',
  };
}

export function modelAllowed(model, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return true;
  return patterns.some((pattern) => {
    if (typeof pattern !== 'string') return false;
    if (pattern.endsWith('*')) return model.startsWith(pattern.slice(0, -1));
    return model === pattern;
  });
}

/** Discover model routes configured for DSH's pi-ai adapter without reading credentials. */
export function createDiscovery(ctx, config) {
  let cachedAt = 0;
  let cached = {};
  const ttl = 5000;
  function refresh() {
    if (!config.discoverRoutes) return {};
    const editor = ctx.get?.('configEditor');
    if (!editor || typeof editor.configuration !== 'function') return {};
    const routes = {};
    let items;
    try {
      items = editor.configuration();
    } catch {
      return cached;
    }
    for (const item of Array.isArray(items) ? items : []) {
      const name = item?.entry?.options?.name ?? item?.entry?.name;
      if (name !== '@deepseek-ai/dsh-llm-pi-ai') continue;
      const candidates = [
        item?.entry?.options?.config,
        item?.override,
        item?.inherited,
      ].filter(plainObject);
      const current = candidates.find((value) => plainObject(value.providers));
      if (!current) continue;
      for (const [provider, p] of Object.entries(current.providers)) {
        if (!plainObject(p)) continue;
        const baseURL = typeof p.baseURL === 'string' ? p.baseURL : '';
        let protocol;
        if (p.api === 'openai-responses') protocol = 'openai-responses';
        else if (p.api === 'openai-completions') protocol = 'openai-chat';
        else if (provider === 'google-vertex' || /vertex/i.test(String(p.api ?? ''))) protocol = 'gemini-vertex';
        else if (/gemini|google/i.test(provider) || /google|gemini/i.test(String(p.api ?? ''))) protocol = 'gemini';
        else continue;
        const host = hostOf(baseURL);
        const officialOpenAI = host === 'api.openai.com';
        const officialGemini = host === 'generativelanguage.googleapis.com';
        const route = {
          family: protocol.startsWith('gemini') ? 'google' : 'openai',
          protocol,
          baseURL: baseURL || (protocol === 'gemini' ? DEFAULT_GEMINI_BASE : undefined),
          apiKeyEnv: typeof p.apiKeyEnv === 'string' && p.apiKeyEnv
            ? p.apiKeyEnv
            : protocol === 'gemini-vertex' ? 'GOOGLE_VERTEX_API_KEY' : undefined,
          audio: true,
          video: true,
          videoMode: protocol === 'openai-responses' ? (officialOpenAI ? 'server' : 'frames') : 'frames',
          upload: protocol === 'gemini-vertex' ? 'inline' : (officialOpenAI || officialGemini ? 'files' : 'inline'),
          discovered: true,
        };
        if (protocol === 'gemini-vertex') {
          route.projectRef = 'GOOGLE_CLOUD_PROJECT';
          route.locationRef = 'GOOGLE_CLOUD_LOCATION';
        }
        routes[provider] = route;
      }
    }
    cached = routes;
    cachedAt = Date.now();
    return routes;
  }
  function all() {
    if (Date.now() - cachedAt > ttl) refresh();
    return cached;
  }
  return {
    all,
    refresh,
    invalidate() { cachedAt = 0; },
    route(provider) {
      const discovered = all()[provider];
      const explicit = config.providers[provider];
      const fallback = DEFAULT_PROVIDERS[provider];
      if (!discovered && !explicit && !fallback) return null;
      return normalizeRoute(provider, { ...(discovered ?? {}), ...(explicit ?? {}) }, config);
    },
  };
}

export function resolveRoute(config, provider, discovery) {
  const discovered = discovery?.all?.()[provider];
  const explicit = config.providers[provider];
  const fallback = DEFAULT_PROVIDERS[provider];
  if (!discovered && !explicit && !fallback) return null;
  return normalizeRoute(provider, { ...(discovered ?? {}), ...(explicit ?? {}) }, config);
}

export async function resolveCredential(ctx, refName, provider) {
  if (typeof refName !== 'string' || refName.length === 0) return undefined;
  const credentials = ctx.get?.('credentials') ?? ctx.credentials;
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(refName);
      if (hit && typeof hit.value === 'string' && hit.value.length > 0) return hit.value;
    } catch {
      // Fall through to the record env and process environment layers.
    }
  }
  // pi-ai stores Google Vertex's ADC path, project, and location in a
  // per-provider record env map, which resolve(ref) intentionally does not
  // search. Read only the named ref from that record.
  if (provider && credentials && typeof credentials.readRecord === 'function') {
    try {
      const record = await credentials.readRecord(`llm-pi-ai/${provider}`);
      const value = record?.env?.[refName];
      if (typeof value === 'string' && value.length > 0) return value;
    } catch {
      // Use the process environment as a standalone fallback.
    }
  }
  const env = process.env[refName];
  return typeof env === 'string' && env.length > 0 ? env : undefined;
}

export async function resolveRefOrLiteral(ctx, refName, literal, provider) {
  if (typeof literal === 'string' && literal.length > 0) return literal;
  return resolveCredential(ctx, refName, provider);
}

export { DEFAULT_OPENAI_BASE, DEFAULT_GEMINI_BASE };
