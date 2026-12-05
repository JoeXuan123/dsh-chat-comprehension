# 第三方项目与署名

`dsh-chat-comprehension` 自己不实现人格、B站 数据与记忆引擎，只把它们收进一个入口。
下面这些上游项目以 **MIT** 许可发布，版权归各自作者：

| 项目 | 用途 | 版权 |
| --- | --- | --- |
| [dsh-agent-md](https://github.com/wwsmiler1-bit/dsh-agent-md) | 局部人格与 QQ 绑定 | Copyright (c) 2026 smile |
| [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) | B站 值班、MCP、日报 | Copyright (c) 2026 c1overzz（内含 bilibili-mcp，Copyright (c) 2026 AGI_Ananas） |
| [dsh-world](https://github.com/chenkezhen480/dsh-world) | 跨会话记忆 | Copyright (c) 2026 ckz |
| [@tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot) | QQ 网关 | Copyright (c) 2026 Tencent Connect |
| [dsh-video-storyboard](https://github.com/SAOS-3624/dsh-video-storyboard) | 看视频的分镜/台词基础算法 | Copyright (c) 2026 SAOS-3624 |
| [workbuddy-video-comprehension](https://github.com/JoeXuan123/workbuddy-video-comprehension) | 看视频的页面嗅探、取源与转写回填（基于本包 vendor 0.5.0 扩展） | Copyright (c) 2026 video-comprehension contributors |
| [silk-wasm](https://www.npmjs.com/package/silk-wasm) | QQ 原生 SILK 语音（可选依赖） | Copyright (c) 见上游 LICENSE |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 宿主运行时 | Copyright (c) 2026 DeepSeek Harness contributors |

本仓库对它们的改动（QQ 专属记忆作用域、关注列表/自定义时间/联网校时、提示词去冲突、统一界面等）
以同样的 MIT 条款提供。完整的 MIT 正文分别见各上游仓库的 `LICENSE`；`dsh-chat-comprehension` 自身见本目录的 `LICENSE`。

**不随 MIT 代码授权的内容**：角色人格/同人图（需自行确认角色与图片授权）、本地 TTS 下载的模型权重、
`ffmpeg` / `yt-dlp` 等外部工具；它们不打包在本仓库/本 npm 包里。


## 内置引擎（0.3.0 起，vendor/）

为减少安装步骤，本包内置了以下引擎的宿主核心（host half）与运行资产；各引擎的客户端/设置页不再随包加载：

- `dsh-agent-md` 0.2.1 — MIT（含上游 0.2.1 安全修复）
- `dsh-bili-scroll` 2.2.2-local.1 — MIT（基于上游 dsh-bili-scroll，署名见其 LICENSE/NOTICE）
- `dsh-world` 0.5.6-local.3 — MIT（基于上游 dsh-world）
- `dsh-meme` 0.1.63 — MIT（基于 selfloom / dsh-meme）
- `dsh-video-storyboard` 0.5.1 — MIT（基于上游 0.5.0 + workbuddy-video-comprehension 的页面嗅探/取源改进）

各引擎的 LICENSE 文件保留在 `vendor/<包名>/LICENSE`。QQ 网关 `@tencent-connect/dsh-qqbot` 仍由用户单独安装，
本包只提供自动补丁，不内置其代码。
