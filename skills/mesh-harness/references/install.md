# 安装本地 Mesh Harness 客户端与登录指引

> 零第三方 npm 依赖，仅需 **Node.js >= 22.22.0**（内置 `node:sqlite`）。

## 1. 检测与安装
先检查本机 `http://127.0.0.1:4321/health` 是否在线；若未安装，执行：
```bash
git clone https://github.com/PrincessGray/mesh-harness.git
cd mesh-harness
node bin/mesh-harness.mjs install
node bin/mesh-harness.mjs start
```
也可分别运行 `npm run setup` 和 `npm start`。安装器会检测已安装的 Codex、Antigravity 和 DeepSeek Harness，备份并更新各宿主的 MCP、Sidecar 或插件配置。Codex 和 Antigravity 共用 `~/.agents/skills/mesh-harness/` 下的 Skill。默认会重启正在运行的宿主。要预览改动，运行 `node bin/mesh-harness.mjs install --dry-run`；要稍后手动重启，可在安装命令后加 `--no-restart`。

> **三方 CLI 按需安装策略**：安装器不会预装体积较大的豆包 CLI / WorkBuddy CLI；仅在首次需要自动向它们发消息且本地缺失对应 CLI 时，才会返回提示并征得用户同意后再按需安装。

## 2. 本机启动与可选的云端协作
本地 `4321` 启动后（`GET http://127.0.0.1:4321/health` 返回 `"ok": true`）：
1. 若安装时跳过了自动重启（`--no-restart`），请提示用户重开一次 Codex / Antigravity / DeepSeek Harness 使 Mesh Harness 配置生效；
2. 本机会话和群聊无需登录。需要跨设备协作时，在设置中展开「自托管云端协作（可选）」，填写自己的 Hub 地址（例如 `https://your-hub.example.com`）和账号 Token。
