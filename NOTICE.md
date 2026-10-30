# 第三方项目与署名

`dsh-chat-comprehension` 自己不实现人格、B站 数据与记忆引擎，只把它们收进一个入口。
下面这些上游项目以 **MIT** 许可发布，版权归各自作者：

| 项目 | 用途 | 版权 |
| --- | --- | --- |
| [dsh-agent-md](https://github.com/wwsmiler1-bit/dsh-agent-md) | 局部人格与 QQ 绑定 | Copyright (c) 2026 smile |
| [dsh-bili-scroll](https://github.com/c1overzz/dsh-bili-scroll) | B站 值班、MCP、日报 | Copyright (c) 2026 c1overzz（内含 bilibili-mcp，Copyright (c) 2026 AGI_Ananas） |
| [dsh-world](https://github.com/chenkezhen480/dsh-world) | 跨会话记忆 | Copyright (c) 2026 ckz |
| [@tencent-connect/dsh-qqbot](https://github.com/tencent-connect/dsh-qqbot) | QQ 网关 | Copyright (c) 2026 Tencent Connect |

本仓库对它们的改动（QQ 专属记忆作用域、关注列表/自定义时间/联网校时、提示词去冲突、统一界面等）
以同样的 MIT 条款提供。完整的 MIT 正文分别见各上游仓库的 `LICENSE`；`dsh-chat-comprehension` 自身见本目录的 `LICENSE`。
