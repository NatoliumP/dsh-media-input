# dsh-media-input

DeepSeek Harness 的独立音视频输入插件。它让聊天中的音频、视频附件直接进入 OpenAI GPT、Gemini 或兼容的多模态模型，而不只是把附件变成文件名提示。

## 能力

- 在 DSH 原生 composer 里增加「音视频」选择按钮，支持一次选择多个音频或视频文件。
- 输入框下方显示媒体预览卡片，支持音频播放、视频预览、移除附件。
- 复用 DSH 现有附件存储、`FileBlock` 消息块、队列、steer、会话恢复和 fork；会话日志只保存附件引用，不保存 base64 或本机路径。
- 请求前用 `ffprobe` 校验容器、轨道、时长和音视频类型，拒绝播放列表和伪造媒体；可通过配置限制单文件大小、音频/视频时长。
- 直接传输：
  - **OpenAI Responses**：音频使用 Files 上传后的 `input_audio`（或内联 `audio_url`）；视频支持 `video_read` 的 `server` 模式、`client` 模式（插件内置读取帧/音频并回传的循环），以及 `frames` 兼容回退。
  - **OpenAI 兼容 Chat Completions**：音频使用 `input_audio`；视频使用抽帧图像和音轨的兼容回退。
  - **Gemini generateContent**：音频/视频直接作为 `file_data`（Files 上传）或 `inline_data` 发送。
  - **Google Vertex**：通过内联 `inline_data` 发送音频/视频，支持 Express API Key 或服务账号 JSON/JWT。
- 保留工具调用、工具结果、模型 reasoning/tool 签名回放；带媒体历史的后续对话可继续使用图片、文件和工具。
- 对模型能力、路由和媒体类型做显式检查，错误以标准 `finish` 块回传。

## 依赖

- DSH 0.2.2-rc.1 系列（宿主 API：`llm`、`attachments`、`fs`，可选 `configEditor`、`credentials`）。
- Node.js 22+。
- `ffmpeg` 和 `ffprobe` 在 PATH 中；也可以通过 `FFMPEG_PATH`、`FFPROBE_PATH` 指定绝对路径。插件不捆绑二进制。
- 不依赖额外的 npm 包，不修改 DSH 核心包。

## 使用

1. 在 DSH 中选择一个已配置的多模态模型路由，例如官方 `openai`、`gemini`、`google-vertex`，或当前 profile 里已有的 `renai`、`rijnko2`、`rinapi` 等。
2. 点击输入栏的「音视频」按钮（或直接把音视频文件拖入输入框）。
3. 在下方预览栏确认文件；可播放、移除，再输入问题并发送。
4. 插件在请求到达适配器前检查消息里的 `FileBlock`：发现音视频附件后调用对应协议的多模态接口，其他请求原样交给后续适配器。

## 路由配置

默认配置包含官方 `openai`、`gemini`、`google`、`google-vertex` 路由。`discoverRoutes: true` 时，插件会读取当前 profile 的 `dsh-llm-pi-ai` 配置中的 provider 名称、协议和 baseURL，自动匹配已有路由；不会读取或输出密钥值，密钥只通过 `apiKeyEnv` 引用。

每个路由可设置：

```yaml
providers:
  openai:
    family: openai            # openai | google
    protocol: openai-responses # openai-responses | openai-chat | gemini | gemini-vertex
    apiKeyEnv: OPENAI_API_KEY # 凭证引用名，不写实际密钥
    baseURL: https://api.openai.com/v1
    audio: true
    video: true
    audioModels: []            # 空数组表示该路由所有模型；支持前缀匹配，如 gpt-*
    videoModels: []
    videoMode: server          # server | client | frames；仅 OpenAI Responses 视频
    upload: files              # files | inline
    maxInlineBytes: 18874368   # 单次请求内联媒体总上限
  gemini:
    family: google
    protocol: gemini
    apiKeyEnv: GEMINI_API_KEY
    baseURL: https://generativelanguage.googleapis.com/v1beta
    upload: files
  'google-vertex':
    protocol: gemini-vertex
    apiKeyEnv: GOOGLE_VERTEX_API_KEY
    projectRef: GOOGLE_CLOUD_PROJECT
    locationRef: GOOGLE_CLOUD_LOCATION
    upload: inline
```

通用配置：

- `enabled`：总开关。
- `discoverRoutes`：是否从 `dsh-llm-pi-ai` 自动发现路由，默认 `true`。
- `maxFileBytes`：单媒体文件字节上限，默认 100 MiB。
- `maxAudioSeconds` / `maxVideoSeconds`：媒体时长上限，默认 1200 秒。
- `maxInlineBytes`：内联媒体/base64 总量上限，默认 18 MiB。
- `requestTimeoutMs`：单次模型请求超时，默认 10 分钟。
- `maxFallbackVideoSeconds`：兼容回退抽帧最长秒数，默认 60。
- `maxFallbackFrames`：兼容回退最多帧数，默认 24。

兼容性说明：

- 官方 OpenAI Responses 默认 `upload: files`、`videoMode: server`。
- 非官方代理的 `openai-responses` 路由默认 `upload: inline`、`videoMode: frames`，因为不同代理对 Files、`input_audio` 和 `video_read` 的支持差异较大；验证代理支持后，可显式改为 `files` 和 `server` 或 `client`。
- OpenAI 兼容 Chat Completions 路由（如 `rinapi`、`ggchan`）默认使用音频内联和视频抽帧/音轨回退；抽帧回退只处理前 `maxFallbackVideoSeconds` 秒。
- `google-vertex` 路由使用内联媒体，受 `maxInlineBytes` 限制；服务账号凭证可以来自 `GOOGLE_VERTEX_API_KEY` 或 `GOOGLE_APPLICATION_CREDENTIALS`（JSON 内容或文件路径）。项目、区域与 ADC 路径也会从当前 `llm-pi-ai/google-vertex` 凭证记录中读取；`us`/`eu` 多区域位置自动使用 `aiplatform.us.rep.googleapis.com` / `aiplatform.eu.rep.googleapis.com`，`global` 使用 `aiplatform.googleapis.com`。

修改 profile 配置请用 DSH 的配置编辑/插件管理入口；本插件不会自行改写用户的 `cordis.patch.yml`。

## 限制与注意

- 插件在 `llm/stream` waterfall 中接管带媒体附件的请求，因此不会走该路由原有适配器的 `llm-pi-ai/request-headers` 等钩子；`dsh-vertex-pool` 之类的账号轮换、PayGo 头不会作用于这些媒体请求。可以使用插件自己的 `apiKeyEnv`、`baseURL`、Vertex 服务账号或 API Key 配置。
- 会话日志只持久化 DSH 附件引用和模型回放元数据（`replayState`）。局部的 OpenAI/Gemini 服务端文件 ID 不写日志；插件进程内按内容摘要与端点/账号隔离缓存远端文件，重启后重新上传，TTL 或插件卸载时尽力清理远端缓存文件。
- 带有 `purpose` 的辅助请求（会话标题、压缩摘要、自动审查等）不拦截，继续走 DSH 正常适配器路径；这些调用通常只看到媒体的文件句柄文本。
- 只有用户消息中的音频/视频附件会作为原生媒体发送；工具结果里出现的音频/视频仍以文件句柄文本提供给模型，可在沙箱内用文件工具进一步处理。
- 包含媒体历史的会话会把这些媒体的原生内容随上下文继续发送；后续切到未启用该媒体类型的文本模型时，该会话的请求会返回 `MEDIA_MODEL_UNSUPPORTED`，请切回多模态路由或新开会话。
- 媒体请求的输出会作为模型回复写回会话；插件不会持久化本机媒体路径。
- 每个工作区/进程需要可用的 `ffmpeg`/`ffprobe`。

## 安装与回退

使用 DSH 的 `plugin_manager` 安装本目录（绝对路径）：

```json
{ "action": "install_bundle", "target": "E:\\gemistar\\dsh-media-input" }
```

安装或升级后如宿主未自动重载，重启 DSH 客户端/进程并刷新 Web 页面。验证方式：

- `plugin_manager` 中应出现 `@local/dsh-media-input` 插件行及 `dsh-media-input` 配置。
- 在聊天消息中检查列表：打开输入栏的「音视频」按钮，选择音频或视频后应出现带播放控件的预览。
- 发送后若当前路由未配置凭证，会看到「未找到媒体凭证 ...」错误而不是把媒体当作普通文件静默处理。

回退：

- 在插件管理中禁用或卸载 `@local/dsh-media-input`；插件通过 `install_bundle` 安装，profile 的 `package.json`、`cordis.patch.yml` 及依赖变更由插件管理器维护并可通过其回退。
- 仅禁用功能而不卸载：关闭插件配置里的 `enabled`，或禁用插件行。
- 卸载后 DSH 核心包和已有会话日志不会被改写；重新启用即可再次接管媒体请求。

## 测试

在插件目录内使用 Node 22 自带测试运行器：

```powershell
node --test .\test\media.test.js .\test\uploads.test.js .\test\provider.test.js .\test\index.test.js
```

测试使用临时生成的真实 WAV/MP4 样本和 mock 网络请求，覆盖媒体探测/限制、OpenAI Files 上传与缓存、OpenAI Responses 音频/工具/回放、客户端视频读取循环、Gemini 内联与函数调用签名回放、Chat Completions 音频/工具、错误隔离和主机 waterfall 注册。测试不会访问真实模型 API。
