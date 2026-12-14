/** Host half: keeps durable Session history untouched and routes requests with
 * audio/video FileBlocks through the multimodal media transport. */
import { createUploader } from './uploads.js';
import { normalizeConfig, createDiscovery } from './config.js';
import { prepareMediaRequest, directMediaStream, MediaError } from './provider.js';

export const inject = ['llm', 'attachments'];

function failureChunk(error, signal) {
  const aborted = Boolean(signal?.aborted) || error?.code === 'ABORTED' || error?.name === 'AbortError';
  const code = aborted ? 'ABORTED' : String(error?.code || 'MEDIA_REQUEST_FAILED');
  let message;
  if (error instanceof MediaError && typeof error.message === 'string' && error.message.length > 0) {
    message = error.message;
  } else if (aborted) {
    message = '媒体请求已取消。';
  } else {
    switch (code) {
      case 'MISSING_CREDENTIAL': message = '未配置媒体模型凭证。'; break;
      case 'INVALID_CREDENTIAL': message = '媒体模型凭证格式无效。'; break;
      case 'AUTH': message = '媒体模型凭证未通过认证。'; break;
      case 'RATE_LIMIT': message = '媒体模型请求触发限流。'; break;
      case 'MEDIA_TIMEOUT': message = '媒体模型响应超时。'; break;
      case 'MEDIA_NETWORK_ERROR': message = '连接媒体模型服务失败。'; break;
      case 'MEDIA_TOO_LARGE': message = '媒体附件超过大小限制。'; break;
      case 'MEDIA_DURATION_LIMIT': message = '媒体附件超过时长限制。'; break;
      case 'MEDIA_INVALID': message = '媒体附件解析失败。'; break;
      case 'MEDIA_READ_FAILED': message = '读取媒体附件失败。'; break;
      case 'MEDIA_MODEL_UNSUPPORTED': message = '当前模型路由未启用该媒体类型。'; break;
      case 'MEDIA_ROUTE_UNSUPPORTED': message = '当前模型路由未配置音视频直传。'; break;
      case 'MEDIA_ROUTE_INVALID': message = '媒体模型路由配置无效。'; break;
      case 'MEDIA_VIDEO_LOOP_LIMIT': message = '视频读取步骤超过上限。'; break;
      case 'MEDIA_SEGMENT_LIMIT': message = '媒体需要的分段数量超过上限。'; break;
      case 'MEDIA_SEGMENT_FAILED': message = '媒体分段处理失败。'; break;
      case 'EMPTY_RESPONSE': message = '媒体模型返回了空响应。'; break;
      default: message = '媒体模型请求失败。';
    }
  }
  return {
    type: 'finish',
    reason: {
      kind: aborted ? 'aborted' : 'error',
      failure: { code, message },
    },
  };
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig);
  const discovery = createDiscovery(ctx, config);
  const uploader = createUploader();
  const cache = { assets: new Map(), hash: new Map(), segmentAnalyses: new Map() };
  ctx.effect(() => () => {
    uploader.dispose().catch(() => {});
    cache.assets.clear();
    cache.hash.clear();
    cache.segmentAnalyses.clear();
  });
  ctx.on('llm/adapters-updated', () => discovery.invalidate());
  ctx.on('llm/models-updated', () => discovery.invalidate());
  ctx.on('app-boot/config-reload', () => discovery.invalidate());

  ctx.on('llm/stream', (options, next) => {
    if (!config.enabled) return next();
    return (async function* mediaStream() {
      let plan;
      try {
        plan = await prepareMediaRequest(options, ctx, config, { discovery, cache, uploader });
      } catch (error) {
        ctx.logger?.warn?.(`dsh-media-input: media preparation failed: ${String(error?.code || 'unknown')}`);
        yield failureChunk(error, options.signal);
        return;
      }
      if (!plan) {
        yield* next();
        return;
      }
      try {
        yield* directMediaStream(options, ctx, config, { plan, discovery, cache, uploader });
      } catch (error) {
        ctx.logger?.warn?.(`dsh-media-input: media request failed: ${String(error?.code || 'unknown')}`);
        yield failureChunk(error, options.signal);
      }
    })();
  });
}
