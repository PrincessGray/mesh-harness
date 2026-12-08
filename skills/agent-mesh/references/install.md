# 安装本地 Mesh Harness 客户端与登录指引

> 零第三方 npm 依赖，仅需 **Node.js >= 22.22.0**（内置 `node:sqlite`）。

## 1. 检测与安装
先检查本机 `http://127.0.0.1:4321/health` 是否在线；若未安装，执行：
```bash
git clone https://github.com/PrincessGray/mesh-harness.git
cd agent-mesh
npm run setup
npm start
```
`npm run setup` 会自动检测本机已安装的宿主（Codex / Antigravity / DeepSeek Harness），备份原配置后幂等写入 MCP / Sidecar / 插件与对应 Skill，并**自动重启已运行的对应客户端**使新配置立即生效（加 `node src/setup.mjs --dry-run` 可先预览；加 `--no-restart` 可跳过自动重启）。

> **三方 CLI 按需安装策略**：安装器不会预装体积较大的豆包 CLI / WorkBuddy CLI；仅在首次需要自动向它们发消息且本地缺失对应 CLI 时，才会返回提示并征得用户同意后再按需安装。

## 2. 本机启动与可选的云端协作
本地 `4321` 启动后（`GET http://127.0.0.1:4321/health` 返回 `"ok": true`）：
1. 若安装时跳过了自动重启（`--no-restart`），请提示用户重开一次 Codex / Antigravity / DeepSeek Harness 使 `agent-mesh` 配置生效；
2. 本机会话和群聊无需登录。需要跨设备协作时，在设置中展开「自托管云端协作（可选）」，填写自己的 Hub 地址（例如 `https://your-hub.example.com`）和账号 Token。
