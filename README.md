# Antigravity Usage Monitor Plugin

一个面向 **Google Antigravity 2.0 桌面端** 的原生 MCP App 侧边栏与全局用量监控插件。

## 功能特性

- **双入口响应式界面**：同时注册到右侧辅助侧边栏（`aux_pane`）与左侧全局导航栏（`global`），自动适配 Antigravity 浅色/深色主题与任意窗口宽度。
- **官方 5h 配额监控（可选）**：自动接入开源工具 [`antigravity-usage`](https://github.com/skainguyen1412/antigravity-usage)，按共享配额池合并展示 **Gemini Models** 与 **Claude & GPT Models** 的剩余百分比环形图及重置倒计时。
- **本机精确 Token 统计（零外部依赖）**：增量扫描 `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`，精确统计：
  - 滚动 5 小时消耗 & 今日累计消耗（支持自定义预警阈值，绿/黄/红自动变色）
  - 缓存命中率（`cache_read_tokens`）
  - 最近活跃对话的实时上下文窗口占用
  - 近 7 天每日消耗柱状趋势图与模型分布明细
- **静默自动刷新**：默认每 3 分钟自动静默刷新并更新界面（可在设置中切换 30 秒 / 1 分钟 / 3 分钟 / 5 分钟），并保留手动刷新按钮。

## 环境要求

- Node.js >= 20
- Google Antigravity 2.0 桌面端
- （可选）全局安装 `antigravity-usage` 用于显示官方 5h 配额：
  ```bash
  npm install -g antigravity-usage
  antigravity-usage login
  ```

## 安装与部署

```bash
git clone https://github.com/zhang37966/antigravity-usage-monitor.git
cd antigravity-usage-monitor
npm install
npm test
npm run deploy
```

`npm run deploy` 会自动把编译后的最小化成品（`plugin.json`、`mcp_config.json`、`assets/logo.svg`、`dist/server.mjs`、`dist/app.html`）部署到：

- Windows: `%USERPROFILE%\.gemini\config\plugins\usage-monitor\`
- macOS / Linux: `~/.gemini/config/plugins/usage-monitor/`

Antigravity 2.0 会自动发现该插件，无需额外配置。

## 隐私与安全说明

- 所有本机日志统计均在本地进程内完成，不会将对话内容或 Token 数据上传至任何第三方服务器。
- 插件设置保存在 Antigravity 分配的 `${PLUGIN_DATA}/settings.json` 目录中，不包含任何账号密码或 OAuth 凭据。
