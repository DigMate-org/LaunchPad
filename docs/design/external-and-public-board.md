# 外部执行端凭据代理与公开看板托管

本文说明两个面向外部集成的独立子系统设计：**外部执行端凭据代理与事件分发（`src/external/`）** 以及 **公开看板采集与单端口托管（`src/public-board/`、`public-board/`）**。使用说明见 [外部执行端](../features/external-executors.md) 与 [公开看板](../features/console-and-workspace.md#5-公共-dashboard-与单仓公开看板)。

## 1. 外部执行端凭据代理（`src/external/`）

外部执行端是一个受控 JSON 凭据 Broker + 事件分发器，避免向个人电脑或外部 CI 暴露 GitHub App 私钥或长期 PAT：

- **强认证与防重放（`POST /external/token`）**：
  - **个人电脑（`private_key_jwt`）**：登记 2048–4096 位 RSA SPKI 公钥，验签 RS256 JWT，严格核对 `iss/sub = client_id`、固定 HTTPS `aud`（不信任请求 `Host` 头）、`exp - iat ≤ 120s` 与 `jti = request_id`。
  - **GitHub Actions OIDC**：仅信任 `https://token.actions.githubusercontent.com` JWKS，严格比对登记的 `audience`、`subject`、仓库/组织数字 ID、`workflow_ref`、`ref` 且限定非 PR 事件。
  - **持久化防重放与限流**：签发前在 SQLite 事务内占用 `request_id` 与身份摘要（跨重启防重放），每客户端每小时限 20 次兑换；只签发绑定单仓的 GitHub App 安装令牌，响应 `Cache-Control: no-store`，库内仅存令牌哈希不存明文；支持 `POST /external/revoke` 幂等撤销。
- **按客户端配置的令牌权限（`src/external/permissions.ts`）**：
  - `external_clients.permissions` 保存 `contents`、`issues`、`pull_requests`、`actions`、`checks`、`statuses` 中取 `read`/`write` 的项（`none` 不存）。列默认值即旧的固定权限，升级时存量客户端按此迁移；新建不传权限时也用它。管理 API 的 `POST`/`PATCH .../clients` 接受 `permissions`（整体替换，未列出视为 `none`），写入仍要求 `config.write`。
  - 兑换把 `metadata: read` 加上客户端权限作为 `GitHub.connect` 的必需权限：安装缺少任何一项时在签发前拒绝，Broker 按安装实际权限算出缺口，返回 `409 external_permissions_insufficient`（`detail.missing`）。显式带上 `metadata` 让全部为 `none` 的客户端也不会发出空权限请求（GitHub 会把空对象当作全部权限）。响应的 `permissions` 是 GitHub 签发响应里实际授予的权限。
  - Contents `write` 是唯一受项目能力上限约束的权限：保存时与兑换守卫里都要求能力上限至少为 `develop`，否则 `403 capability_ceiling`；其余写权限（Issues、Pull requests 与新增的 Actions、Checks、Statuses）不依赖能力上限，只由 `config.write` 按客户端显式授予。客户端视图另给出 `installation_missing`（按安装同步最近读到的授权计算，未读到时为 `null`）和 `ceiling_blocked`，供控制台提示。
  - 修改权限与换公钥、启停一样递增 `external_clients.version`，签发前后的守卫按版本拒绝在途兑换并撤销已签发的令牌；早先签发的令牌不受影响，直到撤销或到期。权限修改不取消待发送的转发（转发不使用令牌）。
- **Webhook 签名转发**：
  - Webhook 验签归档与转发任务入队在同一事务完成；后台按「至少一次」语义投递，携带 `X-Bot-Delivery`、`X-Bot-Event` 与原始字节 HMAC-SHA256 `X-Bot-Signature-256`，剥离原 GitHub 认证头。
  - **SSRF 防护**：默认只允许 HTTPS 且每次投递前校验并固定解析 IP（拒绝回环/私网/链路本地且不跟随重定向）；内网接收主机仅允许 `BOT_FORWARD_PRIVATE_HOSTS` 显式精确白名单。
  - **出口脱敏与控制台同一规则**：转发的是已接受投递的原文，与控制台详情、管理回执共用 `src/core/redaction.ts` 的字段名名单——键名恰为 `token`/`secret`/`password`/`authorization`/`cookie`/`private_key`（大小写不敏感、任意层级、含数组元素）的值替换为 `[redacted]`，其余字段原样转发；不按值的形状猜测，存储不变。
- **事件轮询（`GET /external/events`）**：
  - 直接复用已兑换的 GitHub 安装令牌（通过 `external_grants.token_hash` 校验活跃状态与归属），不引入第二套令牌也不扣兑换额度；返回最近 24 小时已验签归档的 `issues` / `pull_request` 事件，并在 HTTP 200 写出完成后推进客户端独立持久化游标。

## 2. 公开看板增量采集与静态托管（`src/public-board/`、`public-board/`）

launchpad 放弃对外部 GitHub Pages 仓库与 `PRIVATE_SOURCE_TOKEN` 的依赖，直接在控制面 `8791` 端口内置托管公开看板（`/dashboard/`、`/boards/`、`/boards/<owner>/<repo>/`）：

- **独立公开看板域名与按 `Host` 隔离（`src/onboarding/public-url.ts`、`src/server.ts`）**：
  - 支持环境变量 `BOT_PUBLIC_BOARD_ORIGIN`（经 `docker/compose.yaml` 透传，启动时强校验格式且主机名不得与 `BOT_PUBLIC_ORIGIN` 相同）与控制台全局设置 `settings['public_board.origin']`（仅超管可经 `POST/DELETE /api/onboarding/board-origin` 探针验真并保存，优先级高于环境变量；与控制台地址双向校验主机名互斥）。
  - 配置独立看板域名后，`src/server.ts` 在所有业务路由与 WebSocket Upgrade 之前按 `Host` 主机名严格分流：到达独立看板域名的请求仅路由 `/dashboard/*`、`/boards/*`、`GET /.well-known/bot-webhook-probe` 与 `GET/HEAD /`（308 跳转 `/dashboard/`），对 `/api/*`、`/auth/*`、`/hooks/*`、`/external/*`、`/sync/*`、`/cluster/*`、控制台静态页与 WebSocket Upgrade 一律拒绝（HTTP 返回 `404 not_found`），永不读取或下发 `bot_session` Cookie，并使用独立看板 CSP（`frame-src 'self'; frame-ancestors 'self'`）；独立域名永不加入控制台写请求的合法 `Origin` 列表。
  - 到达控制台域名的 `GET/HEAD /dashboard/*`、`/boards/*` 在独立看板域名启用时一律返回 `307` 临时重定向至独立看板域名对应路径（避免独立域名变更或清除后被浏览器永久缓存）；未配置独立域名时保持同域兼容托管（`frame-ancestors 'none'`），且明确拒绝 `/boards/<owner>/<repo>/apps/*` 自定义子应用路径（返回 `404`）。`boardStatus` 与 `boardLocation` 生成公开链接时自动优先使用独立看板域名。
- **可见性授权模型与项目级基础配置（`src/public-board/config.ts`、`src/public-board/api.ts`）**：
  - `public_board_settings` 保留 `enabled` 并扩展 `enabled_explicit`（默认 `1`，平滑升级时存量行保持显式开关语义）、`config_json`、`revision`、`updated_at` 与 `updated_by`。仅超级管理员经 `PATCH /api/installations/:id/board` 写入 `enabled` 与 `enabled_explicit=1`；具备项目 `config.write` 的管理员经 `PUT /api/repositories/:id/board`（带乐观锁 `expected_revision`）更新基础配置时不会改动 `enabled` 或 `enabled_explicit`（首次插入时写 `enabled_explicit=0`，公开仓转私有时仍自动停止公开）。
  - 项目级配置涵盖 `title_label`（≤64 字符）、`stale_days`（1–3650，默认 30）、`review_sla_days`（1–365，默认 3）、`pr_idle_days`（1–3650，默认 14）、`branch_lines`（最多 20 条，含可选 `historical_refs`）、`internal_contributors`（最多 500 个 GitHub 登录名）与 `builtin_tabs`（`overview`/`issues`/`prs`/`ci` 顺序与显隐，至少保留 1 个启用）。保存配置时若仓库处于公开态，立即入队全量采集（绕过冷却窗口）。
  - 采集时控制面将归一化后的项目配置写入私密状态目录的 `.board-config.json`（经 `BOT_PUBLIC_BOARD_CONFIG_FILE` 传递给 `public-board/collect.mjs` 与 `public-board/collect.py`）：驱动 `incremental_project.py` 的阈值、`deployment.label` 与 `lines.py` 分支线归类，同步更新社区采集器的 `longOpenIssueDays` 与 `internalContributors`，并输出 `board/data/manifest.json`（`schema: "launchpad.board-manifest/v1"`，含 `title_label`、`revision` 与 `builtin_tabs`，与 `snapshot.json` 一同经 Worker 线程脱敏）。单仓前端 `public-board/single-repo/static/app.js` 并行加载 `snapshot.json` 与可选的 `manifest.json`（404 兼容旧快照自动回退默认 4 页签），按清单动态排序/显隐顶部页签并将隐藏或未知 hash 归一化到首个可见页签；`/boards/` 索引页同步展示 `title_label`。
  - 关闭开关、仓库卸载或删除后公开路由立即拦截并返回 404，项目删除同步清理 `public_board_settings` / `public_board_jobs` 与快照目录，杜绝历史快照泄漏。
- **事件过滤与冷却防抖的异步采集队列**：
  - 已验签 Webhook 在入库事务内先实时同步 `repository.private` 可见性变化（确保私有化立即生效），再按白名单过滤不影响看板数据的噪音事件（忽略 `ping`、`status`、`check_run`、`check_suite`、`workflow_job`、`deployment*`、未完成的 `workflow_run` 等），仅对影响看板数据的事件（含 `label` 标签变更映射到 `issues`/`pulls`）合并脏域（`dirty_scopes`）并递增采集代次。
  - `public_board_jobs` 记录上次成功完成时间（`last_collected_at`）：首次无快照（`active_path IS NULL`）与控制台手动开启立即采集；已有快照时在冷却窗口内（默认 5 分钟，通过 `BOT_PUBLIC_BOARD_COOLDOWN_MS` 配置，整数 `>= 0`，`0` 关闭冷却；启动时强校验并在 `docker/compose.yaml` 透传）将多次投递合并推迟至冷却到期统一重建，且不打断冷却期或失败指数退避。
  - 采集仅使用源仓最小只读安装令牌（`contents`、`issues`、`pull_requests`、`actions`、`checks`、`metadata` read），采集完成即撤销令牌。
- **增量重建、历史分片复用与离主线程脱敏**：
  - 每次采集写入干净的临时 `staging` 目录，不再整目录深度拷贝历史分片；单仓 Python 采集器仅写回变更分片与变化后的 `snapshot.json`（全部原子写替换），多仓社区采集器按 `dirty_scopes` 与 `sort=updated&direction=desc` / `since` 增量拉取并合并变更项（同时保留 24 小时兜底全量对账，通过 `BOT_PUBLIC_BOARD_RECONCILE_MS` 配置，接受 `0` 关闭定时对账或整数 `>= 60000`，启动时强校验并在 `docker/compose.yaml` 透传，防止漂移）。
  - 导出校验、脱敏与历史分片复用全部在 `node:worker_threads` 独立 Worker 线程（`src/public-board/redaction-worker.ts`）内执行，仅通过进程内内存传递已登记凭据集合（绝不落盘或入日志），避免阻塞控制面主事件循环。
  - 控制面为已登记部署凭据集合计算单向 SHA-256 指纹（`redaction_fingerprint`）：当指纹未变时，未变更的历史分片直接硬链接复用（跨设备或超硬链上限自动退回拷贝，保证旧快照 60 秒延迟清理期间的并发读不可变），跳过重复 `JSON.parse` 与正则脱敏；一旦凭据集合变化，自动退回全量重新脱敏并写出新文件，HTTP 读取亦在指纹失配时实时兜底脱敏，安全红线不退化。
- **通用 GitHub 原生指标采集器**：
  - Dashboard React 前端、单仓静态页与纯标准库 Python 增量采集器随镜像一并构建，数据落盘在数据库旁的 `public-boards/` 目录；
  - 仅采集任何仓库通用的 GitHub 原生数据（Issue/PR/贡献者/Release/近 30 天 Actions 运行态势与各 workflow/job 耗时统计），并对定时 workflow 自动解析 Check Run Markdown 表格、JUnit XML 或标准 JSON 指标产物，不依赖仓库私有门禁格式。
- **单仓坏数据隔离**：聚合输出 `/dashboard/data/index.json` 与 `/boards/` 时逐仓容错，单个仓库快照损坏或缺失仅记入 `unavailable`（不暴露内部路径），绝不拖垮整个 Dashboard。
- **版本化扩展采集引擎与项目电脑确定性执行（`src/public-board/extensions.ts`、`extension-runner.ts`、`extension-triggers.ts`、`tab-schema.ts`、`security-scan.ts`）**：
  - **三表存储与生命周期**：控制面新增 `public_board_extensions`（单仓唯一 `slug`，正则 `^[a-z0-9][a-z0-9-]{0,31}$` 且禁止与内置 `overview`/`issues`/`prs`/`ci` 冲突；支持 `declarative` 与 `custom_app` 两种展示模式，其中启用或发布 `custom_app` 强校验已配置独立公开看板域名；维护乐观锁 `revision`、`triggers_json`、`runtime_json`、`next_scheduled_at` 与防重叠合并队列 `pending_trigger_json`/`pending_trigger_at`）、`public_board_extension_versions`（不可变多文件版本库，SHA-256 去重；单文件 ≤ 1 MiB、单版本 ≤ 8 MiB / ≤ 128 文件；禁止路径穿越、符号链接与 `.env`/`*.pem`/`*.key` 等敏感文件名，保存时强制扫描已登记密钥明文/私钥/预签名 URL 并拒绝入库）以及 `public_board_extension_runs`（记录 `publish`/`dry_run` 运行状态、脱敏日志摘录、试跑预览与错误码，单扩展自动保留最近 100 条历史记录）。删除项目（`src/projects/removal.ts`）时等待在途扩展运行收口并级联清理三张表与 `public-boards/<account>/<repo>/` 目录（含 `state/extensions/<slug>/`），存储统计统一计入 `public_boards`。
  - **项目电脑确定性执行与受窄授权**：每次执行通过 `manager`（兼容本机与远端 `node-agent` 计算节点，且同时接受 `ready` 与 `busy` 容器状态）在项目电脑独立任务目录运行零 LLM 的确定性包装脚本（不占 AI 任务并发槽位，单仓扩展并发上限默认为 2、同扩展发布单飞）。工作区按 `BOARD_REPO`、`BOARD_EXT_SLUG`、`BOARD_RUN_MODE`、`BOARD_TRIGGER_JSON`、`BOARD_PREV_DIR`（只读）、`BOARD_STATE_DIR`、`BOARD_OUT_DIR`、`BOARD_REPO_DIR` 注入标准环境（仅 `checkout_default_branch = true` 时在控制面完成可信默认分支检出，无需暴露 GitHub 凭据或提交作者身份）。运行前签发三类短时受窄授权并在 `finally` 立即吊销与清扫工作区：单环境只读 `rsec_...`（`allowedEnvironments: [secret_environment]`、`allowAdd: false`，跨环境返回 `403 secret_environment_forbidden`、写操作返回 `403 secret_write_forbidden`）、仅含显式勾选别名的 `rsg_...` SSH 授权（`allowedAliases`），以及仅面向 GitHub App 仓库（`bot_account` 仓库在配置保存与运行时均按 `board_github_read_requires_github_app` 失败关闭，永不向容器暴露长期 PAT）经保留内部环境 `__board_github` 仅在内存传递（绝不落盘、不入 `manager` 账本且不出现在 `bot-secret list`）的单仓只读 GitHub 安装令牌。
  - **Fail-Closed 安全扫描、文件类型白名单、Schema 校验与原子合并**：回收产物时在控制面再次复核文件数与体积上限（项目管理员上限 20 MiB，超管可调至 100 MiB），并对公开输出施加严格扩展名白名单（`data/ext/<slug>/*` 仅允许 `.json`/`.txt`/`.csv`/`.tsv`/`.md` 与常见静态图片/字体，拦截 `.html`/`.svg`/`.js` 等主动文档及 `.zip`/`.tar`/`.gz` 等压缩归档与未知二进制；`apps/<slug>/*` 同样拒绝压缩归档与未知二进制，且静态托管端按实时启用态与扩展名白名单双重兜底）。对全部扩展产出文件与 `custom_app` 静态资源（含带 NUL 字节的二进制缓冲区）统一执行分块有界百分号解码（`forEachPercentDecodedChunk`）与全量 fail-closed 扫描（检出已登记凭据、PEM 私钥块、云存储预签名 URL 参数或高置信令牌即拒绝本次发布并标记 `rejected`，绝不改动线上 `active_path` 与 `state/extensions/<slug>/`）。`declarative` 模式强制校验 `$BOARD_OUT_DIR/tab.json` 符合 `launchpad.board-tab/v1`（涵盖 `kpi_strip`、`timeseries`、`matrix`、`grouped_table`、`breakdown_tree` 五类组件及外链安全协议白名单）。`dry_run` 支持指定 `version` 或未保存草稿真实试跑并返回脱敏日志与结构预览，绝不触碰线上快照与持久状态；`publish` 仅允许发布已启用的当前 `active_version`（拒绝传 `version` 覆盖），在按仓互斥锁提交前二次核验扩展仍存在、仍启用、版本未变且仓库看板仍公开（否则以 `board_extension_publish_aborted` 中止提交，消除并发删除/禁用/版本切换竞态），随后在 `redaction-worker.ts` 离主线程完成校验、缓存树（`state/published-ext`/`state/published-apps`）fail-closed 预扫与 `active_path` 原子切换；全量重扫（`fullRedaction`）命中单个历史污染扩展时仅隔离丢弃该 slug 及其缓存并更新清单 `published: false`，不拖死整仓内置看板；托管端（`serve()`）在 `redaction_fingerprint` 匹配时对已校验的 `data/ext/*`、`apps/*` 文本资产走免重扫快速路径（与 JSON 一致），指纹失配时立即退回分块脱敏与二进制 fail-closed 拦截。
  - **主动触发（Webhook + Cron）与事件订阅**：`src/app/access.ts` 将 `workflow_run`、`push`、`release` 纳入 `featureNeeds.board.events` / `allEvents`，新 App manifest 默认订阅且安装权限检查自动提示缺口；`src/app/webhook-processor.ts` 在验签事务内同步调用 `boardExtensionWebhook`（分支通配采用线性双指针匹配，杜绝正则回溯）匹配 `workflow_run` / `release` / `push` 规则并按每扩展 `cooldown_ms` 合并防抖；后台定时轮询复用 `src/schedules/time.ts` 解析五段 Cron + IANA 时区，按 `skip` 失火策略推进 `next_scheduled_at` 并在事务内原子认领待跑触发，重启时自动将中断运行收口为 `interrupted_by_restart`。
