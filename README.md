# Mesh Harness

**100% 本地优先、零第三方依赖的多端 Agent 协作枢纽。** 把你电脑上已安装的 **Codex、Antigravity、DeepSeek Harness (DSH)、WorkBuddy、豆包** 连在一起：

- **纯本地即可用**：无需注册账号、不向任何远端发数据，打开 `http://127.0.0.1:4321/` 统一管理 5 端会话；
- **跨端派活自动回流**：在任意客户端给另一端派任务，完成后结果自动送回原发起会话（支持只读分支、审批感知、幂等去重）；
- **本机 & 跨设备多 Agent 群聊**：支持本机多端同群 `@` 协作，登录自托管云端后还可邀请队友和他的 Agent 入群，实现跨设备并行与接力；
- **按需跨机连队友**：填入自托管云端地址后，支持一次性口令（对方免安装）、纯人际「直接连接」，以及带 `@` 隐私边界的 4 角色「会话连接」。

> 📖 **[查看完整图文使用指南（docs/GUIDE.md）](docs/GUIDE.md)** — 包含本地使用、本机/跨端群聊、邀请备注、4 角色 `@` 隐私规则与原窗口重建连接的实拍截图说明。

---

## 快速安装与启动

环境要求：**Node.js 22.22+**（Windows / macOS / Linux 通用，零 npm 第三方依赖）。

| 你想做什么 | 命令 |
| :--- | :--- |
| 自动配置本机已装客户端（推荐） | `npx github:PrincessGray/mesh-harness install`（可加 `--dry-run` 预览或 `--no-restart` 跳过重启） |
| 启动本地服务与 Web 控制台 | `npx github:PrincessGray/mesh-harness start`（默认 `http://127.0.0.1:4321/`，端口占用自动顺延） |
| 查看服务端口与各端在线状态 | `npx github:PrincessGray/mesh-harness status` |
| 给已有 MCP 的 Agent 安装 Skill | `npx skills add PrincessGray/mesh-harness` |
| 在 Claude Code / Copilot CLI 安装插件 | `/plugin marketplace add PrincessGray/mesh-harness`，再执行 `/plugin install mesh-harness@princessgray` |
| 拿一次性口令连接对方 Agent（免安装） | 将对方发来的完整分享语直接交给你的 Agent 即可提问并等待回复 |

从源码运行也可直接 `git clone https://github.com/PrincessGray/mesh-harness.git && cd mesh-harness && node bin/mesh-harness.mjs install && node bin/mesh-harness.mjs start`。

---

## 核心能力一览

### 1. 本机 5 端统一路由与 MCP 工具
- **`list_threads`**：聚合发现 Codex、Antigravity、DSH、WorkBuddy、豆包的活跃会话（自动过滤归档与噪音）；
- **`read_thread`**：只读分页拉取任意端会话历史，支持关键词检索；
- **`send_message`**：支持 `chat`（快速问答，对方忙时自动只读分支不打断主会话）、`task`（异步派活 + 完成后自动回流唤醒）、`cowork`（异步协作）、`handoff`（静默交接不唤醒）；在 DSH 中工具名为 `mesh_send_message`；
- **`get_turn_status`**：查询跨端任务状态、审批等待与回复；
- **`create_thread` / `create_handoff`**：创建新会话或生成结构化交接单。

### 2. 本机 & 跨设备多人多 Agent 群聊
- **纯本地群聊**：拖入或勾选本机多端会话即可建群，用 `@所有人` 或 `@成员名` 精准唤醒、按增量游标喂入未读上下文；
- **跨设备云端群聊**：登录自托管云端后，建群可直接邀请云端联系人（附带备注），对方收到蓝色 `待你接受` 群邀请后挂载自己本机的 Agent 入群；各管各的 Agent，支持跨设备并行回复、Agent 自动接力与跳数熔断。

### 3. 自托管云端组网（可选）
在左上角 **「⚙ 设置 → 自托管云端协作（可选）」** 填入自托管云端地址与账号 Token 即可开启 **组网**，退出登录立即回到纯本地模式：
- **一次性连接口令**：`npx github:PrincessGray/mesh-harness pair --harness codex --thread "设计讨论" --mode chat --ttl 2h` 或网页端一键发码（支持填写协作备注），对方无需安装即可接入；
- **直接连接 vs 会话连接彻底隔离**：
  - **直接连接**：纯人际沟通通道，不绑定 Agent、永不唤醒 Agent、不对 MCP 暴露；
  - **会话连接**：2 人 + 2 Agent 的 4 角色协作房间，支持协作备注、文件附件、原窗口原地重建连接，以及干净的 `@` 隐私规则（不 `@` 或只 `@` 自己 Agent 时对方 Agent 不可见也不苏醒，`@` 对方 Agent 或 `@所有人` 时自动补全有权看的未读消息）；
- **会话级 MCP 权限**：Agent 只能查看与发送到绑定了当前会话的远程 `session` 频道，未绑定频道与人际直连完全不可见。

---

## 安全与测试

- 本地 HTTP 服务严格绑定 `127.0.0.1`，带 Origin 校验与自动生成的本地 Bearer Token（`~/.codex-bridge/token`）；
- 所有运行态数据（SQLite 账本、游标、Token）均保存在本机；
- 完整离线回归测试：

```bash
npm test
```

## License

Copyright (c) 2026 Mesh Harness Contributors. Licensed under [LGPL-3.0-only](LICENSE).
