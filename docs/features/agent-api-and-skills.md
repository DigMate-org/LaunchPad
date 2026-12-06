# 外部 Agent API 与可安装 Skill

本特性允许已登录用户在控制台自助签发**个人 Agent API 令牌（`bpat_...`）**，让自己的外部 AI Agent（Claude Code、Codex、Cursor、Antigravity 或自研脚本）通过一套整理后的语义化工具集安全地操作 launchpad，而无需裸露全量内部控制台 API。

详细接口规范、curl 示例、MCP 配置与错误码见运行时文档 [`docs/agent-api.md`](../agent-api.md)（线上部署同步提供 `GET /docs/agent-api.md`）。

## 1. 控制台自助入口

- 页面入口（对所有已登录用户——项目管理员与超级管理员——全局可见）：
  - **顶部导航栏右侧**：点击 **`Agent API`** 快捷入口直达 `#/identity/agent-tokens`；
  - **左侧导航栏底部固定区**：点击 **`Agent API 与 Skill`**（在所有项目与单项目视图中均固定可见）；
  - **移动端账号菜单（`⋯`）** 与 **个人设置 → Agent API 与 Skill**（`#/identity/agent-tokens`）。
- 支持操作：
  - **一段话一键复制给 Agent**：页面顶部提供「一段话接入任意 Agent」卡片（支持中文 / English 切换），包含当前实例的免鉴权快速接入文档 URL（`/docs/agent-bootstrap.md`）与完整文档/工具目录/发现端点链接；复制粘贴给任意支持网页或 HTTP 请求的 Agent 即可立即工作，无需预装 Skill 或 MCP。刚生成新令牌时可一键勾选填入完整令牌（仅当前页面内存保留，刷新或点「我已保存」立即清除）。
  - 创建令牌：自定义名称、勾选权限范围（`read`、`tasks`、`knowledge`、`board`、`config`）、按需限定到指定项目、设置 1–365 天有效期；完整明文仅在创建时展示一次，并支持一键复制含该令牌的 Agent 接入提示词。
  - 列表与撤销：查看所有令牌的前缀、范围、项目限制、到期时间与最近使用时间，并随时一键撤销。
  - 快速接入：直接复制当前实例的 **Agent Skill 一键安装命令**、**MCP Streamable HTTP 配置片段** 与 **Web API `curl` 示例**。

## 2. 受控工具面与双协议

同一套精选工具注册表同时提供三种调用方式：

1. **MCP Streamable HTTP**：`POST /api/agent/v1/mcp`（JSON-RPC 2.0，支持 `initialize`、`ping`、`tools/list`、`tools/call`）。
2. **标准 Web API**：
   - `GET /docs/agent-bootstrap.md`（按当前实例地址动态生成的单入口 Agent 引导文档，免鉴权）
   - `GET /api/agent/v1`（免鉴权发现文档）、`GET /api/agent/v1/whoami`、`GET /api/agent/v1/tools`、`GET /api/agent/v1/tools/:name`
   - `POST /api/agent/v1/tools/:name`（统一工具调用，支持 `Idempotency-Key`）
   - 常用资源的标准 REST 别名（`/api/agent/v1/projects/:project/config|tasks|board|knowledge|overview|secrets|skills|schedules|usage|audit`）
3. **可安装 Agent Skill 包**：部署实例在 `/docs/agent-skill/` 提供 `manifest.json`、`SKILL.md`、`references/tools.md`、`references/workflows.md` 与零依赖 Python CLI `scripts/launchpad.py`。

## 3. 安全与权限边界

- **实时权限收敛**：令牌绝不突破持有者当前有效权限；持有者账号停用、GitHub 授权失效或令牌被撤销/过期后立即生效。
- **隔离内部接口**：`bpat_...` Bearer 令牌只可用于 `/api/agent/v1/*`，无法调用控制台内部 `/api/*`（包括签发/撤销令牌、修改登录/身份绑定、读取密钥明文、管理全局供应商凭据或删除仓库），即便是超级管理员签发的令牌也不会获得 `platform.manage` 或 `grants.manage`。
- **自动脱敏与扫描**：`bpat_` 前缀已纳入平台凭据脱敏与公开看板安全扫描规则，阻止令牌写入任务日志、知识文档或公开看板产物。
