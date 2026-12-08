<div align="center">

![Mesh Harness — Local-First Multi-Agent Collaboration Hub](docs/assets/hero-banner.jpg)

<br />

**100% 本地优先、零第三方依赖的多端 Agent 协作枢纽**

把本机已安装的 **Codex · Antigravity · DeepSeek (DSH) · WorkBuddy · 豆包** 等多个 AI 客户端连成一张协作网（持续扩展更多 Harness）  
本地多端派活自动回流 · 本机 & 跨设备多人多 Agent 群聊 · 一次性口令免安装配对

[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522.22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-2563eb)](#)
[![Package Size](https://img.shields.io/badge/packed-~438%20KiB-0ea5e9)](#)
[![License](https://img.shields.io/badge/License-LGPL--3.0--only-64748b)](LICENSE)

[快速开始](#-快速开始) · [完整图文指南](docs/GUIDE.md) · [核心场景](#-核心场景一览) · [支持矩阵](#-支持的客户端) · [项目结构](#-项目结构)

</div>

---

## 💡 核心理念

- **Session 是一等公民（Session-First）**：不编排无状态的空白机器人，直接互联你桌面上**正在干活、装着完整上下文的真实会话**——派活、群聊、跨人授权、未读游标与一次性口令，全部以 Session 为最小单元。
- **宿主中立，不取代原生客户端（Harness-Agnostic）**：不需要交出 API Key 或迁进套壳 App，直接连接本机已装的原生客户端（Codex、Antigravity、DeepSeek、WorkBuddy、豆包等，持续扩展），**完整复用原有登录态、订阅额度、工具链与审批机制**。
- **本地优先，零依赖，零门槛（Local-First & Zero-Friction）**：约 **438 KiB、零第三方 npm 依赖**，默认 **100% 纯本地运行**（不注册账号、不向外发数据）；需要跨设备或跨人协作时，可按需连接自托管云端，或用**一次性口令**让对方零安装直接接入。

---

## 🚀 快速开始

环境要求：**Node.js 22.22+**（Windows / macOS / Linux 通用）。

### 一行安装并启动（推荐）

```bash
# 1. 自动识别本机已安装的客户端，安全备份并写入 MCP / Sidecar / 插件配置
npx github:PrincessGray/mesh-harness install

# 2. 启动本地服务与 Web 控制台（默认 http://127.0.0.1:4321/，端口冲突自动顺延）
npx github:PrincessGray/mesh-harness start
```

> 安装完成后，如果 Codex / Antigravity / DSH 正在运行，重启一次对应客户端即可生效。  
> 随时可运行 `npx github:PrincessGray/mesh-harness status` 查看服务端口与各端在线状态。

### 其他安装方式

| 场景 | 入口 |
| :--- | :--- |
| **Agent Skills** | `npx skills add PrincessGray/mesh-harness` |
| **Claude Code / Copilot CLI 插件** | `/plugin marketplace add PrincessGray/mesh-harness` → `/plugin install mesh-harness@princessgray` |
| **源码运行** | `git clone https://github.com/PrincessGray/mesh-harness.git && cd mesh-harness && node bin/mesh-harness.mjs install && node bin/mesh-harness.mjs start` |
| **对方免安装临时接入** | 发起方生成一次性口令分享语，接收方把分享语直接交给任意 Agent 即可提问并等待回复 |

---

## ✨ 核心场景一览

### 1. 本机多端统一控制台 & 跨端派活自动回流

打开 `http://127.0.0.1:4321/`，默认纯本地界面，无需账号即可统一浏览和回复各端会话；在任意原生客户端里直接用自然语言派活，对方干完结果自动送回原发起会话：

- **`chat`（问答）**：同步问答；目标会话忙碌时自动拉起**只读完整历史分支**，不打断、不污染主会话；
- **`task` / `cowork`（异步派活）**：后台执行，完成后自动回流唤醒发起会话，支持审批感知与断点查询；
- **`handoff`（静默交接）**：仅同步上下文与交接单，不无故唤醒对方。

![纯本地首次启动界面](docs/assets/01-first-launch-dark.png)

---

### 2. 本机 & 跨设备多人多 Agent 群聊

既可以把本机多个工具的会话拖进同一个群，也可以在登录自托管云端后邀请队友连同他的 Agent 一起入群：

- **群聊邀请与自主挂载**：受邀人实时收到蓝色 **`待你接受`** 群邀请（含备注），接受时挂载自己本机的 Agent，群内各管各的 Agent；
- **定向唤醒与跨设备接力**：`@单个成员` 精准唤醒、`@所有人` 多端并行干活，支持跨设备 Agent 自动接力与跳数熔断防循环。

![跨端群聊邀请界面](docs/assets/15-cloud-group-invite.png)

![跨端多人多 Agent 群聊与接力](docs/assets/16-cloud-group-chat-light.png)

---

### 3. 跨人协作：纯人际「直接连接」vs 4 角色「会话连接」

在左上角 **「⚙ 设置 → 自托管云端协作（可选）」** 填入自托管 Hub 地址与 Token 后，即可解锁 **组网**（退出登录立刻恢复纯本地模式）：

- **直接连接（2 人）**：纯人际聊天通道，**不绑定 Agent、永不唤醒 Agent、不对 MCP 暴露**；
- **会话连接（2 人 + 2 Agent）**：支持协作备注、文件附件、原窗口原地重建连接，以及极简的 `@` 隐私边界：

| 在会话连接里怎么发 | 谁会苏醒 & 谁能看到 |
| :--- | :--- |
| 普通聊天（不 `@`） | 两边 Agent 都不苏醒，正文与附件也不会喂给 Agent |
| `@bob 的 Agent`（只 `@` 自己） | 仅唤醒 `bob` 自己的 Agent，对方 Agent 不醒且以后也**看不到** |
| `@alice 的 Agent` / `@所有人` | 对应 Agent 苏醒并自动补全上次以来所有有权看的未读消息，`@所有人` 各自回复互不覆盖 |
| Agent 调 MCP 跨端派活 | 严格按**会话级权限**隔离（未绑定会话不可见/不可发），完成后结果自动回流发起会话 |

![会话连接 4 角色协作与多行输入卡片](docs/assets/14-session-4role-light.png)

> 📖 更多操作细节（一次性口令发码、拖拽绑定会话、4 色状态分色、归档与恢复、常见报错排查）请查阅 **[完整图文使用指南（docs/GUIDE.md）](docs/GUIDE.md)**。

---

## 🧩 已适配的 Harness（持续扩展中）

| 客户端 | 接入方式 | 能力支持 |
| :--- | :--- | :--- |
| **Codex** | 原生 `codex queue` + MCP | 读写历史、派活回流、新建会话、忙时只读分支、群聊/跨端 |
| **Antigravity** | 轻量桌面 Sidecar + MCP | 读写历史、派活回流、审批感知、忙时只读分支、群聊/跨端 |
| **DeepSeek (DSH)** | 原生热加载插件（工具名 `mesh_send_message`） | 读写历史、派活回流、新建会话、审批感知、群聊/跨端 |
| **豆包 (Doubao)** | 官方 CLI（按需检测） | 读写历史、异步新建会话自动回流、群聊/跨端 |
| **WorkBuddy** | 本地会话索引 + CLI（按需检测） | 读写历史、任务恢复与回执校验、群聊/跨端 |
| **更多 Harness…** | 统一适配器接口 + MCP | 架构开放，欢迎 PR 接入 Claude Code、Cursor 等任意客户端 |

---

## 📁 项目结构

```text
mesh-harness/
├── .claude-plugin/          # Claude Code 插件市场清单
├── bin/
│   └── mesh-harness.mjs     # CLI 入口（install / start / status / pair）
├── src/
│   ├── server.mjs           # 本地 HTTP + SSE 服务入口
│   ├── mcp.mjs              # stdio MCP 服务入口
│   ├── setup.mjs            # 多宿主一键安装配置器
│   ├── runtime.mjs          # 端口顺延发现与运行态凭据
│   ├── core/                # 统一路由器、多端适配器、群聊引擎、turn 生命周期
│   ├── cloud/               # 自托管云端协作、SSE、跨端群聊、一次性配对
│   ├── transport/           # HTTP / MCP 传输层
│   └── ui/                  # 零构建独立 Web 控制台与厂商图标
├── skills/                  # Agent Skills（mesh-harness / mesh-link）
├── docs/                    # 完整图文使用指南与实拍截图
├── tests/                   # 217 项离线与集成回归测试（不打入 npm 包）
├── .mcp.json
├── LICENSE
├── package.json
└── README.md
```

---

## 🔒 安全与测试

- **纯本地默认零外联**：未登录自托管云端前，不发起任何外部网络请求；
- **强本机隔离**：HTTP 服务严格绑定 `127.0.0.1`，带 Origin 校验与自动生成的本地 Bearer Token（`~/.codex-bridge/token`）；
- **会话级权限**：MCP 跨账号频道仅对绑定了当前会话的 Agent 可见，人际直连通道永不对 Agent 暴露；
- **全量回归测试**：

```bash
npm test
```

## License

Copyright (c) 2026 Mesh Harness Contributors. Licensed under [LGPL-3.0-only](LICENSE).
