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
- 长音频/长视频自动分段：每个片段短于 `segmentSeconds`，单独设超时、并发分析和失败重试，避免把整条媒体塞进一次容易超时的模型请求；最后把分段笔记合成为一次带工具的最终回答。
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
- `maxFileBytes`：单媒体文件字节上限，默认 1 GiB。
- `maxAudioSeconds` / `maxVideoSeconds`：单条媒体总时长上限，默认 7200 秒（2 小时）。
- `maxInlineBytes`：单次请求内联媒体/base64 总量上限，默认 18 MiB。
- `requestTimeoutMs`：最终合成请求等普通模型请求的超时，默认 10 分钟。
- `maxFallbackVideoSeconds`：兼容回退抽帧最长秒数，默认 60。
- `maxFallbackFrames`：兼容回退最多帧数，默认 24。
- `segmentSeconds`：单段最大秒数，默认 240；超过该时长的媒体自动分段。设为 0 可关闭自动分段。
- `segmentOverlapSeconds`：相邻分段的媒体重叠秒数，默认 2，减少语音/画面在边界处被切断。
- `segmentConcurrency`：分段分析并发数，默认 2（范围 1–4）。
- `segmentTimeoutMs`：每个分段模型请求的超时，默认 3 分钟。
- `segmentMaxTokens`：每个分段观察笔记的输出 token 上限，默认 3072。
- `segmentRetries`：分段请求失败后的重试次数，默认 1。
- `segmentMaxSegments`：单条媒体允许的最大分段数，默认 200。
- `segmentVideoFps` / `segmentVideoWidth`：分段视频重新编码的目标帧率与最大宽度，默认 2 FPS、640 像素；降低它们可进一步压缩长视频请求。

兼容性说明：

- 官方 OpenAI Responses 默认 `upload: files`、`videoMode: server`。
- 非官方代理的 `openai-responses` 路由默认 `upload: inline`、`videoMode: frames`，因为不同代理对 Files、`input_audio` 和 `video_read` 的支持差异较大；验证代理支持后，可显式改为 `files` 和 `server` 或 `client`。
- OpenAI 兼容 Chat Completions 路由（如 `rinapi`、`ggchan`）默认使用音频内联和视频抽帧/音轨回退；抽帧回退只处理前 `maxFallbackVideoSeconds` 秒。
- `google-vertex` 路由使用内联媒体，受 `maxInlineBytes` 限制；服务账号凭证可以来自 `GOOGLE_VERTEX_API_KEY` 或 `GOOGLE_APPLICATION_CREDENTIALS`（JSON 内容或文件路径）。项目、区域与 ADC 路径也会从当前 `llm-pi-ai/google-vertex` 凭证记录中读取；`us`/`eu` 多区域位置自动使用 `aiplatform.us.rep.googleapis.com` / `aiplatform.eu.rep.googleapis.com`，`global` 使用 `aiplatform.googleapis.com`。

修改 profile 配置请用 DSH 的配置编辑/插件管理入口；本插件不会自行改写用户的 `cordis.patch.yml`。

## 长媒体分段

当用户消息里存在时长超过 `segmentSeconds` 的音视频时，插件不会把整条媒体发给模型：

1. 用本地 ffmpeg 把媒体切成带 overlap 的小段：音频转为 24 kHz 单声道 MP3，视频转为限宽、低帧率的 H.264/AAC MP4；临时文件在请求结束后清理。
2. 对每一段分别发起一次模型请求（默认 2 路并发、每段独立超时、失败按 `segmentRetries` 重试），要求模型输出该段的语音转写与画面时间线笔记。这个阶段不带 DSH 工具，也不直接回答用户。
3. 把各段笔记按时间范围整理成素材，替换原用户消息里的媒体附件，再发起最后一次带工具、带原始对话上下文的请求，由模型合成回答。最终请求只包含文本笔记、原始问题、历史和图片，不再包含长媒体的原始字节。
4. 分段笔记按（provider、model、协议、baseURL、媒体摘要、名称、时间范围、编码参数）缓存在插件进程内；同一会话的工具循环和后续追问可直接复用缓存，不重复分析同一批分段。卸载插件或重启进程会清空缓存。

对于使用抽帧回退（`videoMode: frames`、OpenAI Chat Completions）或客户端视频读取（`videoMode: client`）的路由，每个视频分段还会限制在 `maxFallbackVideoSeconds` 以内（默认 60 秒），保证每段画面和音轨都能被完整读取；原生 Gemini/Vertex 和 OpenAI `videoMode: server` 不受这个 60 秒限制。抽帧回退的长视频因此会产生更多分段，必要时可调大 `segmentMaxSegments`。

这意味着首字延迟是“分段分析时间 + 最终合成时间”，并会产生多次模型调用；如果网关超时阈值较低，可以优先调小 `segmentSeconds` 和 `segmentTimeoutMs`。如果某段处理失败，错误会携带段号并按原错误类别回传；已成功段落的笔记保留在缓存中。各模型路由的最终合成请求仍使用原有工具调用、回放和媒体能力配置。

## 限制与注意

- 插件在 `llm/stream` waterfall 中接管带媒体附件的请求，因此不会走该路由原有适配器的 `llm-pi-ai/request-headers` 等钩子；`dsh-vertex-pool` 之类的账号轮换、PayGo 头不会作用于这些媒体请求。可以使用插件自己的 `apiKeyEnv`、`baseURL`、Vertex 服务账号或 API Key 配置。
- 会话日志只持久化 DSH 附件引用和模型回放元数据（`replayState`）。局部的 OpenAI/Gemini 服务端文件 ID 不写日志；插件进程内按内容摘要与端点/账号隔离缓存远端文件，重启后重新上传，TTL 或插件卸载时尽力清理远端缓存文件。
- 带有 `purpose` 的辅助请求（会话标题、压缩摘要、自动审查等）不拦截，继续走 DSH 正常适配器路径；这些调用通常只看到媒体的文件句柄文本。
- 只有用户消息中的音频/视频附件会作为原生媒体发送；工具结果里出现的音频/视频仍以文件句柄文本提供给模型，可在沙箱内用文件工具进一步处理。
- 包含媒体历史的会话会把这些媒体的原生内容随上下文继续发送；后续切到未启用该媒体类型的文本模型时，该会话的请求会返回 `MEDIA_MODEL_UNSUPPORTED`，请切回多模态路由或新开会话。
- 分段笔记是模型生成的摘要，可能遗失非常细的原始细节；对精度要求高的长媒体，可减小 `segmentSeconds`、提高 `segmentMaxTokens`，并针对具体时间点继续追问。分段分析的输出 token 和中间请求也会计入本次请求的总用量。
- 长媒体分段会先把整条源文件用 ffprobe 与 ffmpeg 读取一遍；对于需要大量分段的文件，建议网络允许时使用本地文件并预留足够的磁盘和等待时间。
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

测试使用临时生成的真实 WAV/MP4 样本和 mock 网络请求，覆盖媒体探测/限制、音视频切片、长媒体分段分析与缓存、失败重试、最终合成、OpenAI Files 上传与缓存、OpenAI Responses 音频/工具/回放、客户端视频读取循环、Gemini 内联与函数调用签名回放、Chat Completions 音频/工具、错误隔离和主机 waterfall 注册。测试不会访问真实模型 API。
