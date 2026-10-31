# dsh-chat-comprehension · 陪伴套件

基于dsh-bili-scroll dsh-agent-md dsh-memory dsh-vidio-story dsh-meme五个插件融合开发的养鱼/聊天/谈恋爱的功能最丰富的插件
给 DeepSeek Harness 一个「一个入口」的陪伴层：**局部人格 + QQ 联动 + 专属记忆 + B站 值班**。
左侧栏只有一个图标「陪伴」；设置弹层里不再出现三个插件各自那一页。

> 当前是 **0.3.2**（待验收）：五个引擎的宿主核心全部内置在本包 `vendor/`；**只装这一个包**就有效果，不会再装/依赖别的引擎插件。B站 venv 会在挂载后自动配置。读图直接用主模型的 `read_image`，不再内置 describe_image。QQ 网关仍单独安装（本包只自动打 companion 补丁）。
> 发布到 npm 后，安装只需要一条：`dsh plugin --profile web add dsh-chat-comprehension`。

## 页面里有什么

左侧栏图标 → 一整页：

| 页签 | 内容 |
| --- | --- |
| 总览 | 四个状态（B站 登录 / QQ 绑定 / 记忆 / 值守）、今天挑到几条、最近日志、报告路径 |
| 人格 | **只做局部人格**：按项目目录编辑、按模板新建、打开原文件；全局人格已删除 |
| 对话与 QQ | 本项目对话列表、新建/打开、把选中的对话接到 QQ、解除绑定、QQ 机器人扫码绑定 |
| 记忆 | 世界引擎状态、参与记忆的对话数、最近轮数、**记忆镜像**（可直接读） |
| B站 | 扫码登录、自动时间（峰谷 + 自定义时间点 + 联网校时）、关注来源与人数、人格/记忆开关、额外要求、每天条数、私信互通/读图、现在跑一轮、日志与报告 |
| 表情包 | dsh-meme 状态、AI 斗图开关、图库管理入口 |
| 语音 | 云端 Qwen-TTS / Sambert、本地 Qwen3-TTS / vLLM / OpenAI 兼容 / GPT-SoVITS / CosyVoice / Fish / 自定义 HTTP、试听、发到 QQ |
| 环境 | 逐项体检（Node/Python/dashscope/uv/venv/ffmpeg/yt-dlp/SILK/QQ 补丁/内置引擎），缺什么、命令是什么都写出来；有「一键修复内置引擎」重新挂载 |
| 关于 | 版本、许可、上游署名、发布命令 |

## 人格与提示词：只留一处会生效

- 人格 **只写局部**（项目目录里那一份）；**全局人格已删除**：没有界面、没有文件，也不再注入。
- 删掉了会跟使用者填写内容打架的提示词：
  - `dsh-world` 的世界人设与「数字生命 / 完整权限」世界提示词（留空）；
  - `dsh-bili-scroll` 章程里「本鱼 / 本鲸 / 主人 / 人家」「俏皮话」「别老板着脸」等风格设定；
  - B站 提示词里「私信不要写某套自称」这类风格指令。
- 保留的是**任务章程**（怎么读字幕、怎么发私信、日报格式、安全边界）——它不决定性格。
- B站 值班轮的人设来源：**「人格」页的性格/语气**（会自动丢掉聊天专用的「（动作）+ 1–3 句」输出格式，避免冲掉日报格式）；
  你在「B站」页填的「额外要求」排在它之后。

## 记忆：只作用在 QQ 那个对话

- 只有 **QQ 当前绑定的那个对话**会注入记忆；历史对话只作为“以前说过的话”被读，不再写入。
- 镜像在 `.dsh/agents/qq-memory.md`，页面「记忆」页签里可以直接看。
- 别的对话既不读也不写这份记忆。

## QQ

- 保留现有的 `@tencent-connect/dsh-qqbot` 网关；不再用 dsh-world 自带的 qq-bridge。
- 页面「对话与 QQ」里有扫码绑定入口（用 QQ 机器人自己的绑定流程）；绑定状态与当前接在哪个对话都能看到。

## 安装（发布后）

```bash
dsh plugin --profile web add dsh-chat-comprehension
```

本包已经内置五个引擎的宿主核心与资产（`dsh-agent-md`、`dsh-bili-scroll`、`dsh-world`、`dsh-meme`、`dsh-video-storyboard`），**不需要另外安装它们**；
插件加载时自动挂载。已经单独安装的引擎会优先用你那份（可选），不会重复挂载。

仍需单独准备的是：

- `@tencent-connect/dsh-qqbot`（QQ 网关；本包只自动打 companion 补丁）；
- 原生工具：ffmpeg / yt-dlp（视频分镜用）、dashscope（Sambert 用）、uv；
- 你自己的 TTS Key（不启用语音就发文字）。

内置引擎的 host 代码在 `vendor/`；各引擎自带的设置页/客户端不再加载，统一由本页面接管。

## 开发（本机）

```bash
# 本机是 link 安装，改完源码刷新页面即可
~/.dsh/plugins/dsh-chat-comprehension/        # 本包
~/.dsh/plugins/dsh-agent-md/         # 局部人格 + QQ 绑定
~/.dsh/plugins/dsh-bili-scroll/      # B站 值班
~/.dsh/plugins/dsh-world/            # 记忆引擎
```

- 宿主半：`lib/index.js`（只读聚合：`/api/companion/state`）。
- 浏览器半：`client.js`（主侧栏图标 + 页面；不依赖构建工具）。
- 三个引擎的设置页已从各自 client 里摘掉；功能都在这里。

## 微信 / QQ 里直接发的表情包为什么看不到

**看不到，这是平台格式限制，不是插件缺工具，也不是主模型不支持图片。**

- 微信、QQ 聊天里的“表情包/贴纸”是各自**专有的表情格式**（不是标准 PNG / JPEG / GIF / WebP 文件）。
  客户端发出去的是一个专有编码 / 资源 ID，服务端不会把原始图片字节交给机器人；
  DSH 的 `read_image` 拿不到可解码的图片，主模型自然也无图可看。
- 没有任何本地/插件方法能从这种专有格式里“还原”出图片字节；也没有办法让模型直接读它。

**能看的**：

- 普通图片、截图、照片（标准 PNG / JPEG / GIF / WebP）→ 直接 `read_image` 让主模型看。
- B站 / QQ 的 **dsh-meme 表情包库**（标准图片格式）→ `send_meme` / 表情包页可以发、可以看。
- 想让主模型“看见”微信/QQ 表情包里的内容 → 只能让发送方改发**标准图片**（截图、另存为 PNG），
  或把表情包先保存成本地标准图片文件再发。

**换句话说**：不是“读图能力”不够，是那张图根本没有以图片的形式到达 DSH。

## 许可

`dsh-chat-comprehension` 以 **MIT** 发布；上游项目的版权与许可见 [NOTICE.md](./NOTICE.md)。

## QQ 网关（可选，需单独安装）

`dsh-chat-comprehension` **不会**把 `@tencent-connect/dsh-qqbot` 一起装进来：它在
`peerDependencies` 里只是可选 peer，`cordis.patch.yml` 也只插入聚合入口这一行。

需要 QQ 的能力时，请单独安装 0.5.3 / 0.5.4 / 0.5.5：

```bash
dsh plugin --profile web add @tencent-connect/dsh-qqbot@0.5.5
```

插件加载时会自动扫描 `~/.dsh/profiles/*/node_modules/@tencent-connect/dsh-qqbot`：

- 发现 **0.5.3 / 0.5.4 / 0.5.5** → 自动打上补丁（0.5.5 的 `lib/gateway/` 和 0.5.3 的 `dist/gateway/` 都支持）（数据在 `lib/qqbot-0.5.3-patches.json`）：
  - v1：`companionQq` 服务、语音回复、关流式；
  - v2：语音按 SILK 发（QQ 原生格式）、QQ 小程序卡片（B站 分享）补上视频链接（在访问控制之后）；
  - 每个文件第一次改动前留 `*.companion-orig` 备份，改完做 `node --check`，不过就整份还原；
- 已经打过的步骤 → 跳过（可以反复跑）；
- 其他版本 → 不硬改，页面「环境」里明确提示只适配 0.5.3 / 0.5.4 / 0.5.5；
- QQ 网关重装/升级覆盖了补丁 → 下次启动自动补回来。

打完补丁需要**重启一次 DSH** 才会加载到打过补丁的 qqbot 模块。页面「环境」里有
「QQ 网关 companion 补丁」状态和「打 QQ 网关补丁」按钮；「对话与 QQ」页也会显示补丁状态。

## QQ 分享的 B站 视频（需要 dsh-video-storyboard）

- 对方在 QQ 里分享 B站 视频时，QQ 交给机器人的是一张小程序卡片，正文里没有链接。网关补丁 v2 会读卡片数据，
  找出 b23.tv 短链 / BV 号（短链只在 B站 自己的域名之间跳转解开），把「视频链接：…」补进这条消息。
- 机器人再用 [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard)（独立插件，MIT）的 `video_storyboard` 去看画面和台词。
  它要 ffmpeg 和 yt-dlp；「环境」页有一键装 yt-dlp。
- 「B站」页的「用 B站 专用号的登录看高清」默认关（匿名最高 480P，分镜够用）。打开时把专用号登录写成一份只给分镜用的
  cookies 文件（权限 600），并在 `~/.dsh/video.json` 里指过去；关掉就删。你自己在 video.json 配过 cookies 的话不会动它。
- 最近收到的一张卡片会留在 `~/.dsh/agents/qq-last-card.json`（不含 QQ 号），方便核对字段。

## 本地语音模型

「语音」页的本地预设（不用 Key）：

| 预设 | 接口 |
|---|---|
| 本地 Qwen3-TTS（自带小服务） | 插件自己装环境（`~/.dsh/tts-qwen3`）、下模型（默认 ModelScope）、起 OpenAI 兼容服务；CUDA / Apple MPS / CPU 自动选 |
| 本地 Qwen3-TTS（vLLM-Omni） | `vllm serve Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice --omni`，Linux + NVIDIA |
| 本地 OpenAI 兼容 | 任何 `POST /v1/audio/speech`（mlx-audio、Kokoro-FastAPI、LocalAI…） |
| GPT-SoVITS | `api_v2.py` 的 `POST /tts` |
| CosyVoice | 自带 FastAPI 的 `/inference_sft`（裸 PCM） |
| Fish-Speech | `POST /v1/tts` |
| 自定义 HTTP | 地址 + JSON 模板（`{{text}}` 等占位），回音频或 JSON 里的 base64 / 地址 |

虚拟机或另一台电脑上的服务：把地址换成那台机器的局域网 IP，用「测试连接」先看通不通。

**角色声音（克隆）**：上传 3–30 秒某个角色的声音（最好带原文），用 Qwen3-TTS Base 模型直接模仿，不用训练；
存在 `~/.dsh/tts-qwen3/voices/`。真正的微调训练要 NVIDIA 显卡和几十分钟录音，暂未放进页面。

发到 QQ 的语音会先用 [silk-wasm](https://github.com/idranme/silk-wasm)（MIT，可选依赖）转成 SILK；转不了照旧发 WAV。
