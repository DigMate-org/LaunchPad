# 控制台前端架构与管理 API 总览

本文说明控制台原生前端的壳层/样式/渲染安全架构，以及统一业务端口 `8791` 的管理 API 鉴权与端点总览。用户界面使用指南见 [控制台、项目总览、知识库、发版本与公开看板](../features/console-and-workspace.md)。

## 1. 控制台前端架构（`static/`）

控制台采用 **无打包框架的原生 ESM + CSS** 架构，由 `src/server.ts` 按显式静态文件白名单提供服务（新增前端资源必须同步登记到 `static/index.html` 与 `src/server.ts`）：

- **壳层与响应式路由（`shell.js`、`shell.css`）**：
  - 基于 Hash 路由，状态可刷新、可分享；采用三断点自适应（`≤767px` 四入口底栏 + 单列、`768–1023px` 192px 窄侧栏、`≥1024px` 224px 侧栏 + 右侧固定顶栏）。
  - 范围切换器是唯一项目切换入口。桌面与手机的切换按钮直接接收指针事件，登录后刷新按钮内的项目名称和数量时仍可完成正在进行的点击。切项目、失权或退出登录时同步清除旧项目头部、选中态与内存草稿，并丢弃迟到的异步响应。
- **单源设计令牌与公共组件**：
  - 全部 `--color-*`、`--space-*`、`--radius-*`、`--font-size-*`、`--line-height-*`、`--control-min`、`--shadow-*` 变量**唯一声明在 `static/shell.css` 的 `:root`**（`test/ut/static/console-tokens.test.mjs` 强校验唯一性与 ≥ 4.5:1 对比度）。
  - 公共原语：`consoleState`（统一空/加载/失败态）、`askConfirm`（危险操作二次确认）、统一顶部保存栏（角色/基本设置/模型/机器配置共用）以及唯一错误文案出口 `readErrorText(err)`（屏蔽浏览器原生网络报错差异）。
  - 内置超级管理员专属设计样例页 `#/design` 用于令牌与组件视觉回归验证。
- **严格 CSP 下的安全 Markdown 与 Mermaid 渲染**：
  - 管理助手回复、项目知识 `.md`、提示词阅读视图与角色意见箱正文共用 Marked + DOMPurify 安全渲染路径（仅保留文档标签，移除脚本、内联事件、外链图片与危险协议链接；意见箱 `renderFeedbackMarkdown()` 额外将 `h1`–`h3` 降级为 `h4` 以保持详情页标题层级）。
  - Mermaid 图表采用固定版本 `@mermaid-js/tiny`（`securityLevel: 'strict'`，禁止 `foreignObject` 与 `%%{init}%%` 覆写），渲染出的 SVG 再经 DOMPurify 清洗全部 `<style>`、`href` 与可导航链接，样式全部走 `static/diagrams.css` 令牌，严格遵守控制台无内联样式/脚本的 CSP。

## 2. 管理 API 通用契约（`src/server.ts`、`src/app/`）

- **单一业务端口**：容器端口 `8791` 统一按路径分派管理 API、静态页、OAuth/App 回调、GitHub/飞书 Webhook、外部执行端（`/external/*`）、公开看板（`/dashboard/`、`/boards/`）、静态 `bot-ssh-relay` 二进制下载（`/relay/download/<platform>`、`/relay/checksums.txt`）与探针（`/healthz`、`/readyz`）。
- **认证与防跨站**：
  - 登录/初始化签发 `HttpOnly; SameSite=Strict` 会话 Cookie 并返回 `csrf_token`；所有写接口强制校验 `X-CSRF-Token`、`Content-Type: application/json` 与合法 `Origin`。
  - 所有接口严格拒绝未知字段，失败仅返回稳定错误码不泄漏内部异常；敏感字段在 API 输出层统一按键名闭集递归脱敏。
- **乐观锁与幂等**：配置与资源更新普遍要求 `expected_revision` / `version`（冲突返回 `409`）；管理命令与环境生命周期操作要求 `idempotency_key` / 48 位十六进制 `operation_id`。

## 3. 主要 API 端点分组总览

| 领域 | 核心路径 | 职责与权限边界 |
| --- | --- | --- |
| 健康与初始化 | `GET /healthz`、`GET /readyz`、`GET/POST /api/setup`、`POST/DELETE /api/onboarding/board-origin` | 存活/就绪探针（含孤儿笔记卷阈值）；一次性首位超管初始化；超管经探针校验配置或清除公开看板独立域名（主机名须与控制台地址不同）。 |
| 认证与身份 | `/api/auth/*`、`/auth/github/*`、`/api/identity/*`、`/api/users*`、`/api/project-admin-assignments` | 本地与 GitHub 登录、会话与组织切换、成员委派（`POST/DELETE /api/identity/grants`）与用户管理。 |
| 账号与安装 | `/api/accounts*`、`/api/installations*`、`/api/trusted-organizations*`、`/api/github/rate-limits` | GitHub App/Token 账号登记与权限/限流探测、安装同步/启用/禁用/删除、安装档案与受信任组织（多为超管）。 |
| 项目与策略 | `/api/repositories*`、`.../policy`、`.../rules`、`.../manager`、`.../dispatch*`、`.../roles*`、`.../skills*`、`.../secrets*`、`.../board`、`.../board/collect`、`.../board/extensions*`、`.../members` | 项目策略（能力上限、自动合并、标签、并发）、仓库 Skill 刷新、Manager 提示词与分派事件、RoleDefinitionV2 角色池配置（角色直接绑定 `skill_refs: [{ skill_id, version }]`、内置推荐预设 `skill_presets` 与升级检测 `skill_upgrades`、同名 slug 冲突校验，并保留旧 `skill_bundle_refs` 只读/API 兼容）、项目独立 Skill 版本库 REST API（控制台 `roles?view=library`，旧 `view=skills` 兼容跳转至 `view=library`，写操作要求 `roles.edit`，单请求体 12 MiB）、项目级环境与密钥管理 REST API（`#/projects/:id/secrets`，`/api/repositories/:id/secrets*` 全部读写均要求 `config.write`、乐观锁 `expected_version`、严格字段白名单与 8 MiB 请求体上限，密钥值永不回传浏览器）以及项目级公开看板设置与扩展管理 REST API（`#/projects/:id/board`，`GET/PUT /api/repositories/:id/board` 带 `expected_revision` 乐观锁与 `POST .../board/collect` 手动重采；`/api/repositories/:id/board/extensions[/:slug][/{versions,rollback,runs}]` 管理版本化扩展配置、多文件源码包、历史版本回滚与项目电脑 `dry_run`/`publish` 执行，写操作要求 `config.write`、单请求体上限 12 MiB、运行接口响应超时 960 秒且不触发项目电脑 reconcile；公开开关仍由超管经 `PATCH /api/installations/:id/board` 单独控制）。 |
| 任务与总览 | `/api/tasks*`（含 `/logs`、`/events`、`/runs`、`/source`、`/lineage`、`/live`、`/checks`、`/writes`、`/merge`、`/integrate`、`/subscriptions`、`/coordination`、`/browser-evidence*`）、`/api/board/issues*`、`/api/board/prs*`、`.../role-board` | 通用任务 CRUD、过程追踪与证据展开、历史只读浏览器截图兼容（`/browser-evidence` 与 `/browser-evidence/step-N.png`）、任务依赖与历史协调只读查询（`GET /api/tasks/:id/coordination`；旧 `POST .../coordination/:id/retry` 返回 `410 coordination_retired`）、动态写授权、合并意图、Issue/PR 进展聚合与角色看板；任务列表/详情与角色看板仅按轻量 `json_extract` 透出 `target`（`{ type, number?, ref? }`）而不下发原始 `input`，外链聚合（`attachExternalLinks`）在推送前即识别 `task.request` 的 PR/Issue 目标与 `bot_pr`，并通过 `bot_pull_requests.source_task_id` 反查 bot PR 的根 Issue。（旧 `/api/board/cards*` 等返回 `410 board_retired`。） |
| 环境、算力与远程主机 | `/api/environments*`、`/api/nodes*`、`GET /api/relay-binaries`、`/relay/download/<platform>`、`/relay/checksums.txt`、`/api/repositories/:id/node`、`/api/ssh-targets*`（含 `POST .../key-draft`、`POST .../probe`、`POST .../:id/test`）、`/api/repositories/:id/ssh-targets*`、`/api/repositories/:id/tools*`（含流式 `POST .../tools/upload`、`.../delete-files`、`.../rollback`、`.../clear`）、`/api/assistant-computers*`、`/api/agent-tools*`、`/api/settings` | 项目电脑启停/重置/规格配置/实时监控；分布式 Linux Docker 计算节点与 `SSH 反向中转`（`driver: 'relay'`）节点管理（`#/settings/compute-nodes` 与 `#/settings/ssh-targets` 的「反向中转节点管理」卡片，`GET /api/nodes` 为 `relay` 节点附带关联 `ssh_targets` 列表，`POST /api/nodes` 与 `POST /api/nodes/:id/token` 在签发一次性配对令牌时同步返回 5 平台后台守护 `relay_commands`，预注册公钥无令牌时返回 `relay_commands: null`，`DELETE /api/nodes/:id` 需 `{ confirm: true }` 立即撤销断开中转）与项目节点绑定；公开免登录静态二进制下载（`GET/HEAD /relay/download/<platform>` 严格 5 平台白名单与 `/relay/checksums.txt`）及超管清单查询（`GET /api/relay-binaries`）；全局 SSH 远程主机池（`#/settings/ssh-targets`，`GET /api/ssh-targets` 仅超管可读并附带 `bound_projects`、系统生成 OpenSSH 公钥 `authorized_key` 与中转节点状态）与项目侧绑定/专属主机管理（`#/projects/:id/machine`，仅密钥认证、支持直连/跳板与反向中转 `relay_node`；`POST .../key-draft` 仅超管可用，在控制面内存预生成短时（60 分钟、按操作者与作用域绑定）Ed25519 草稿密钥并仅返回 `draft_key_token` 与公钥，`POST .../probe` 与 `POST` 保存均支持消费/复用 `draft_key_token` 实现「创建表单内配置公钥并一步测试启用」或「先保存待测试」，过期按 `400 ssh_draft_key_expired` 失败关闭，未传 `draft_key_token` 仍自动生成并支持 `regenerate_key: true` 轮换密钥；已保存目标经 `POST .../:id/test` 完成实时认证并对未固化指纹目标签发短时单次 `probe_token` 交由管理员二次确认后固化指纹并设 `verified=1`；项目侧 `GET` 对非超管仅返回别名、验证状态、`has_jump` 与 `has_relay`，不透出真实 IP/端口、中转节点 ID/名称、跳板地址、`authorized_key` 与跨项目 `bound_projects`）；按项目隔离只读工具卷流式发布与回滚（`config.write`）、助手电脑状态与 HOME 清理、Agent CLI 工具卷安装/清理、全局默认设置（工作电脑与助手电脑统一继承 `computer_defaults` 基线资源与外网，助手电脑仅配置专属生命周期与临时卷软限额，含单项目工具卷配额 `project_tools_quota_gb`）。 |
| 模型与统计 | `/api/models*`（含 `/provider`、`/endpoints`、`/upstream`、`/test`、`/projects`）、`/api/costs`、`/api/storage*` | 供应商模型管理、目录与连通性探测、按时区汇总的用量成本统计、存储占用与按天回收。 |
| 知识库与发版本 | `/api/repositories/:id/knowledge-files*`、`.../knowledge-directories`、`.../releases*` | 单源物理知识文件、正文检索与版本历史管理（旧 `/memories*`、`/knowledge*` 返回 `410 project_memory_api_removed`）、手动发版本预检/标签跟踪/草稿发布。 |
| 管理助手与渠道 | `/api/management/*`、`/api/service-roles*`、`/api/channels/*`（含 `/conversations`、`.../chats/:id/timeline`、`.../schedules`、`.../sync`、`.../retention`） | 统一查询/命令/回执（含项目技能库查询 `list_skills`/`get_skill`/`list_skill_versions` 与命令 `skill.save`/`skill.import`/`skill.delete`、项目环境与密钥查询 `list_project_secrets` 与追加命令 `project_secrets.add`、公开看板查询 `get_board_config`/`list_board_extensions`/`get_board_extension`/`list_board_extension_versions`/`list_board_extension_runs` 与命令 `board.settings.update`/`board.extension.save`/`board.extension.run`/`board.extension.rollback`/`board.extension.delete`（均限具备 `config.write` 的个人人类操作者，飞书群聊助手双层拦截，`/api/management/commands` 支持 12 MiB 包体并对 `board.extension.run` 开放 960 秒响应超时），以及 `roles.update` 直接绑定角色 `skill_refs`）、流式持久会话与按回合倒序历史分页（`GET /api/management/conversations/:id/events` 支持 `limit`（默认 15、上限 50）与 `before`/`before_rowid` 向前游标，返回 `has_older`/`oldest_cursor`/`latest_sequence` 并保持既有 `after`/`stream=1` 兼容；控制台首屏仅加载最新页，向上滚动同步渲染并补偿 `scrollTop` 动态前插更早历史）、启动申请审批、全局管理助手配置（`#/settings/management-assistant`，旧 `#/settings/service-roles` 兼容跳转）、飞书连接/双端绑定/群绑定（独立群配置路由 `#/identity/feishu/groups/new`、`<chat-id>`，内联模型、提示词与三维权限；助手固定在 Pi 上运行）；`GET /api/channels/conversations` 支持可选 `connector_id` 过滤（先按会话鉴权再分页），`timeline` 在 `chat` 返回 `connector_id`、`state`、`revision`、`can_sync`、`can_manage_retention`、`can_view_schedules`，统一支撑「飞书会话」页的会话定时任务（`?section=schedules`）、本地消息检索、显式重同步（`POST .../sync`）与超管按会话保留/清理（`GET/PUT/DELETE .../retention`）。 |
| 维护 | `GET /api/maintenance/orphans`、`GET/POST/DELETE /api/maintenance/safe-shutdown` | 仅超级管理员可访问。`orphans` 列出暂不能回收的笔记卷与轨迹目录；`safe-shutdown` 读取、发起（`wait_seconds`，默认 900）或解除安全停机，与部署用的 `node dist/safe-shutdown.js` 是同一个暂停（#1463）。 |
| 角色意见箱 | `GET /api/feedback`、`GET/PATCH/DELETE /api/feedback/:id`、`GET/PUT /api/feedback/settings` | 仅超级管理员可访问（`superAdmin`）；分页筛选列表与待处理计数、校验 SHA-256 解压读取完整意见与服务端环境快照（损坏返回 `409 feedback_payload_corrupt`）、分诊状态/备注更新、索引与 `.json.gz` 文件联删及全局开关/单次上限配置（写操作均记审计日志）；不向任何 Agent/助手暴露读取或管理接口。 |
| 外部执行与 Webhook | `/hooks/github/:account/:endpoint`、`/hooks/feishu/:connector`、`/external/token`、`/external/revoke`、`/external/events`、`/api/repositories/:id/external/*` | 验签入库、非对称 JWT/OIDC 凭据兑换与撤销、事件轮询、外部客户端与转发订阅管理。 |

`GET /api/installations` 在超管可见的安装与注册记录中应用可选参数 `q`，去除关键词首尾空白后，与所有者登录名和仓库全名做不区分大小写的子串匹配，再按 `offset` 和 `limit` 分页。全局项目管理将当前页的已注册项目和待启动仓库一起按 `owner_id` 分组，并在分页地址中保留 `q`。

`GET /api/tasks?trigger=scheduled` 在现有授权范围内，沿 `task_events` 的 `created` 关系匹配 `schedule.due` 事件及其 `source='timer'` 的项目调度实例。查询先按项目索引定位调度事件，再按实例和事件关联查找任务，筛选先于计数和分页，无需回填历史记录。定时筛选关闭时，任务视图通过 `summary=1&scheduled_count=1` 在同一读取快照中获取当前状态分组和搜索条件下的 `scheduled_count`，此计数独立于 `limit` 和 `offset`。开启后，徽标复用筛选后的分组计数。指定 `repository_id` 和 `summary=1` 时，触发或搜索筛选下的 `project_total` 提供任务视图标签使用的项目总数。

## 4. 模型供应商与接口协议（`src/app/models.ts`、`src/models/`）

- **供应商分组**：供应商不是独立的表，而是同一范围（`models.repository_id`，`NULL` 为部署共享）内 `models.provider_name` 相同的模型。地址和密封的 Key 仍存在每个模型行上，由 `PATCH /api/models/:id/provider` 在一个事务里对全部成员统一更新；成员按 `provider_name` 确定，请求必须带上全部成员的 `versions` 防止并发覆盖。名称在同一范围内不区分大小写唯一（`409 provider_name_taken`），地址不参与分组，所以同一地址可以有多个供应商。
- **创建入口**：`POST /api/models/provider` 必填 `name`，可选 `interface_type`；`POST /api/models` 单独建模型时可带 `provider_name`，不带时取地址主机名，重名依次加 `-2`、`-3`；`key_from` 复制来源模型的地址、Key、供应商和协议，不能另给 `api_url`、`api_key`、`provider_name` 或 `interface_type`。
- **接口协议**：存放在 `model_catalog_overrides.interface_type`，作为供应商设置统一写到全部成员，之后加入的模型继承；`null` 表示「自动」。生效协议由 `modelProtocol()`（`src/models/catalog.ts`）按「手动 → URL 后缀 → 目录 → 默认」解析（OpenAI 官方地址上的 codex 模型默认 Responses，来源仍记为默认）；手动协议同时决定自动的 `auth_header`（Anthropic Messages 用 `x-api-key`，其余用 `bearer`），目录给出的头只在协议为自动时使用。`GET /api/models` 返回 `protocol`（生效值、来源和手动设置）和 `protocol.inferred`（「自动」会得到的结果），`endpoints` 按生效协议给出真实请求地址。单个模型的 `PATCH /api/models/:id` 不接受 `api_url` 和 `interface_type`，`POST /api/models` 也不加入已有供应商，所以一个供应商始终只有一个地址和一个协议。名称唯一性在写事务内检查：一个供应商有多行模型，数据库唯一索引无法表达「每个名称一个供应商」。
- **探测与预览**：`GET /api/models/endpoints` 接受 `interface_type`，按所选协议或仅凭 URL 的推断返回请求地址、协议和来源；`upstream`、`test` 探测把表单所选协议当作保存后的设置，按与任务相同的推断规则（含 `auth_header`）发出请求。地址解析统一在 `src/models/endpoints.ts`。
- **迁移**：`providerStorage()` 在启动时增加 `provider_name` 列，并为没有名称的模型命名：同一范围内原按 `chat_url` 分组的模型得到同一个名称（主机名，重名加后缀，按地址排序保证结果确定），分组和协议保持不变；同一地址下手动协议不一致的模型按协议拆成不同供应商，使每个供应商只有一个协议。名称和协议都不是模型契约的一部分，修改它们不增加 `models.version`。
