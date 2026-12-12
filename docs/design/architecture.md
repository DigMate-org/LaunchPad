# 系统总体架构与安全边界

本文从系统视角说明 launchpad 的整体服务拓扑、模块职责、隔离边界与凭据安全模型。面向用户的部署与运维操作见 [部署、升级与运维](../features/deployment-and-operations.md)。

## 1. 服务拓扑

系统以 Docker Compose 编排静态核心服务，并由 `manager` 按需动态管理项目电脑与助手电脑容器：

```mermaid
flowchart LR
  User["Browser / GitHub / Feishu / External Client"] --> Edge["HTTPS Reverse Proxy or Cloudflare Tunnel (edge net)"]
  Edge --> Webhook["webhook gateway (edge + control net)"]
  Webhook --> Bot["bot control-plane :8791 (ClusterManager + ClusterHub)"]
  Bot --> SQLite["bot-data: SQLite + trajectories + blobs + git-cache"]
  Bot --> Manager["local manager (local node, control net + Docker socket)"]
  Bot --> Searx["searxng (search net, outbound to search engines)"]
  Bot --> Crawl["crawl4ai (webread net, outbound to public pages)"]
  NodeAgent["remote node-agent (Linux Docker hosts, outbound WS / <=25s HTTPS long-poll)"] --> Bot
  Relay["bot-ssh-relay (single Go binary, outbound WS /cluster/nodes/ws)"] --> Webhook
  Manager --> ProjComp["Local Project / Assistant Computers (UID 10001)"]
  NodeAgent --> RemoteComp["Remote Project / Assistant Computers (local Docker + SyncClient + UDS model proxy)"]
```

| 服务 | 源码目录 | 核心职责 |
| --- | --- | --- |
| `bot`（控制面） | `src/`、`static/`、`public-board/`、`relay/` | 单一业务端口 `8791` 统一承接管理 API、控制台静态页、OAuth/App 回调、GitHub/飞书 Webhook、外部执行端、公开看板、文件同步网关（`/sync/*`）、静态 `bot-ssh-relay` 二进制下载（`/relay/download/*`、`/relay/checksums.txt`）与节点接入总线（`/cluster/nodes/*`）；承担全部认证授权、事件分派、任务调度、集群路由与助手租约、模型网关、GitHub 发布与存储持久化。 |
| `manager` / `node-agent` | `manager/` | **唯一挂载本地 Docker socket 的计算面服务**（永不暴露 Docker TCP）。单机部署运行 `manager/main.mjs` 作为内置 `local` 节点；分布式扩展节点复用同一镜像运行 `manager/node-agent.mjs`（`ComputeDriver` Linux Docker 实现，预留 `host` 返回 501），通过主动反向 WS / 长轮询接入控制面，保留本机 `manager.sqlite`、容器与预编译镜像缓存。 |
| `runner` | `runner/` | 预装在项目/助手电脑镜像内的常驻守护进程（`runner/daemon.mjs`），经每容器隔离挂载的 UDS（`/run/bot-runner/runner.sock`，带一次性 Bearer 令牌鉴权，容器间及非 `manager` 服务均不可见）提供统一 HTTP/1.1 + WebSocket 线协议，进程内直接执行命令（异步流式 + 心跳 + HTTP 长轮询降级）、文件/二进制流、Git、Harness 与 inotify 邮箱唤醒，并维护本地 journal；`runner/runner.mjs --stdin` 保留供本地开发与 `docker exec` 大载荷兼容回退使用。 |
| `webhook`、`tunnel` | `webhook/`、`tunnel/` | 边界转发网关与可选 Cloudflare Tunnel；`tunnel` 仅位于 `edge` 网络，只能经 `webhook` 到达 `bot:8791`，无法触及 `manager`。`webhook` 除转发普通 HTTP 请求外，还按严格路径白名单转发 `Upgrade` 连接（`/cluster/nodes/ws` 对应 `Upgrade: websocket`、`/cluster/nodes/ssh-tunnel` 对应 `Upgrade: bot-ssh-tunnel`）到固定上游 `bot:8791`，拒绝任意其他升级路径。 |
| `searxng` | 第三方镜像 `ghcr.io/searxng/searxng`（固定版本） | 助手 `web_search` 工具背后的元搜索服务（#1533）：只在 `search` 网络上，这个网络里只有 `bot`；不发布端口，也到不了 `manager`、`webhook`、`tunnel`。它自己出网请求各搜索引擎，以非 root 用户、只读根文件系统运行并有资源上限。`bot` 不依赖它启动，它不可用时工具只返回错误。 |
| `crawl4ai` | 第三方镜像 `unclecode/crawl4ai`（固定版本） | `web_read` 工具背后的网页读取服务：用无头 Chromium 打开公开网页并转成 Markdown。只在 `webread` 网络上，这个网络里只有 `bot`；不发布端口，也到不了 `manager`、`webhook`、`tunnel`。以非 root 用户、只读根文件系统运行并有资源上限，凭 `key-init` 生成的 API 令牌接受请求。`bot` 不依赖它启动，它不可用时工具只返回错误。 |

> 四个核心常驻服务（`bot`、`manager`、`webhook`、`tunnel`）在 `docker/compose.yaml` 中统一启用 `init: true`，且各进程在收到 `SIGTERM`/`SIGINT` 后立即关闭空闲 HTTP keep-alive 连接、经有限排空后主动收口并在 `stop_grace_period` 之前自主退出，避免升级重建时因连接滞留触发 Docker `SIGKILL`。`bot` 在关闭前先做最多 40 秒的安全停机（运行停在模型请求之前并保存，见 [部署与运维](../features/deployment-and-operations.md#安全停机更新前暂停在途工作)）；版本更新则在重建之前显式执行安全停机，因为重建会先停 `manager` 及其项目电脑。

## 2. 核心设计原则

1. **控制面是唯一权威与凭据边界**：
   - GitHub App 私钥、机器人 Token、模型长期 API Key、OAuth Secret、飞书凭据与项目环境密钥（`project_secret_variables`，绑定 `project-secret:<var_id>` AAD）全部使用 **AES-256-GCM（`SecretBox`）绑定记录 AAD** 密封在控制面，绝不进入项目电脑、助手电脑、浏览器响应或日志。
   - 项目容器与助手容器内仅能通过短期受限机制访问外部能力：所有平台模型调用、受控 SSH、项目环境密钥与容器只读 GitHub 代理请求统一经控制面只读挂载的 Unix Domain Socket 透传网关（`/run/model-gateway/gateway.sock`）分别持短期运行令牌（`rrt_…`、`rsg_…`、`rsec_…`、`rgh_…`）访问，容器内仅运行内存态回环转发桥与进程校验代理，长期模型 API Key、项目密钥明文与看板构建所用的真实 GitHub 安装令牌永不落盘进容器，在 `egress=false` / `NetworkMode: none` 下同样可用；GitHub 写入经控制面 `github_write` 执行，AI 任务与助手提示词统一引导在满足需求时优先使用平台统一 GitHub 工具（`github_read`/`github_search`/`read_job_log`/`download_artifact`/`fetch_github_media`/`github_write`）以纳入整体配额池。
2. **授权收敛与失败关闭**：
   - 任何外部输入（Issue/PR 文本、仓库文件、`.agents/skills/`、模型输出、飞书卡片参数）均视为不可信数据，不能扩大工具集、权限或改变平台规则。
   - 权限计算在控制面每次落库或外部写入前按实时授权、项目能力上限（`capability_ceiling`）、任务写授权（`task_write_grants`）与 GitHub App 安装范围取交集。
3. **短事务入站解耦与幂等外发**：
   - **GitHub Webhook（`src/app/webhook.ts`、`src/app/webhook-processor.ts`）**：HTTP 入站路径（`acceptWebhook`）严守「零外网调用、单次短事务确认」——验签、大小与结构校验通过后，大正文先异步写盘，随后在单次 `BEGIN IMMEDIATE` 短事务内原子完成去重（`processed_deliveries`）、归档（`deliveries`）、即时失败关闭安全吊销（OAuth 吊销、成员移除、安装停用/删仓、仓库转私有）与持久化收件入队（`webhook_inbox`，按单调自增 `seq` 与 `queue_key` 建序）并立即返回 HTTP 200；耗时的 GitHub API 预检（如 PR 当前 head 拉取与 bot PR 唤醒预检）与下游状态扇出（看板、Actions、订阅匹配、任务/分派入队、外部转发与合入分支清理）由同进程异步消费者 `WebhookProcessor` 在请求路径之外按 `queue_key` 严格 FIFO 队头顺序消费、跨仓库有界并发：同仓更早投递处于重试退避时后续投递严格队头等待不超车、其他仓库零阻塞；瞬时错误（GitHub 5xx/429/408/流控、网络超时、句柄/内存不足、`SQLITE_BUSY`）永不转为终态 `failed`，始终保持 `pending` 持续退避重试并完整遵循 GitHub `Retry-After`（默认上限 24 小时，无 `Retry-After` 时指数退避封顶 15 分钟），仅永久不可恢复错误（无效 JSON、缺失/损坏正文、非瞬时 4xx）或意外非瞬时故障达上限后收敛为终态 `failed`；崩溃重启自动将遗留 `processing` 行复位 `pending` 续跑，并接入 `SafeShutdown` 暂停/恢复与项目删除等待链路。
   - **飞书入站（`src/channels/service.ts`、`src/channels/storage.ts`）**：HTTP 与长连接接收同样坚持零外网调用短事务写入 `channel_inbox` 后立即确认，按 `(connector_id, event_id)` 与 `(connector_id, dedup_key)` 双唯一索引点查去重，并通过局部索引 `channel_inbox_active(created_at) WHERE state IN ('queued','submitted')` 消除后台轮询对历史收件表的全表扫描。
   - 对 GitHub 与飞书的外部副作用均采用持久 Outbox + 稳定幂等键 + 未知结果对账（`unknown` 不盲目重发）。
   - **统一 GitHub 交互网关与整体配额池（`src/github/gateway.ts`、`src/github/pacer.ts`、`src/github/rate-limits.ts`）**：控制面全部 GitHub 出站交互——涵盖 `GitHub`（任务、检视、开发、`github_read`/`github_search`/`github_write`、受控 `git push`）、`InstallationSync`、`GitHubPermissions`、`Onboarding`、`org-github-apps`、`IntegrationChecker`、`GitHubIdentity`、令牌吊销，以及经统一代理转发的内置公开看板采集器（`openGithubApiProxy`）与项目电脑自定义看板构建（`ModelGatewayHub` `/v1/github/*` `GithubProxyAccess`）——统一收口至按 `Store` 维度共享的 `GithubGateway` 与整体配额池：除按凭据桶（`installation:<id>` / `user:<id>` / `app:<id>` / `oauth:<id>` / `anonymous:global`）执行写请求严格串行（间隔 ≥ 1.5s）、每分钟/每小时写入与积分软上限及有界读并发（默认 4）外，叠加**平台全局并发读上限（默认 12）与全局每分钟积分上限（默认 1200）**，并对后台批量流量（`priority='background'`，如公开看板采集）实施主配额低水位保留（剩余 ≤ 5% 且封顶 200 次时自动让渡给交互式任务与检视）。入队前与发送前双重核验 `blockedUntil`（区分 `core` / `graphql` / `search` 窗口），统一解析响应头与二次流控（含 GraphQL 200 二次流控与 `Retry-After` 秒数/HTTP 日期、1m → 2m → 4m → 8m → 15m 指数退避），超短窗等待立即释放槽位并向控制台 `/api/github/rate-limits` 提供实时汇总与 60 分钟时序视图。
   - **GraphQL 只读边界**：请求分类扫描整个文档的顶层定义，忽略注释与字符串内容；含 mutation 的文档（包括由 `operationName` 选择的后置操作）统一按写请求处理，只读代理在外发前拒绝。不完整或无法识别的文档也保守归为写请求，不依赖上游凭据恰好只有读权限。
4. **主线程单写者与只读 SQLite Worker 卸载及可观测性**：
   - 控制面遵循 SQLite 单写者模型：所有写事务继续留在主线程 `BEGIN IMMEDIATE` 短事务中执行（保留 `afterCommit`、`DiskGuard` 与审计不变量）；对文件型 WAL 数据库，控制面维护惰性启动的只读 `node:worker_threads` 工作池（`src/storage/read-pool.ts`、`src/storage/read-worker.ts`，底层以 `{ readOnly: true }` + `PRAGMA query_only=ON` 打开连接，`:memory:` 内存库自动回退主线程），将重型只读聚合与快照读取（成本统计 `/api/costs`、Issue/PR 进展看板 `/api/board/*`、任务聚合/审计列表 `/api/tasks` & `/api/audit`、存储快照刷新 `StorageReport.refresh()` 及工作区清理规划 `WorkspaceCleanup`）卸载至工作线程的 `BEGIN DEFERRED` 只读快照，避免长只读查询阻塞主线程 HTTP、健康探针、飞书长连接与模型流转发。
   - 内置事件循环阻塞检测（`[stall]`）、慢请求（`[slow]`）、主线程与只读 Worker 双通道慢 SQL（`[slow-sql]` ≥ 100ms）与慢迁移日志（`[slow-migration]` ≥ 200ms），并按整点滚动维护近 24 小时阻塞次数/累计时长/最大与 P95 阻塞以及主线程/Worker 慢 SQL Top 10 指纹，通过 `/api/storage` 向超级管理员开放诊断视图。

## 3. 容器与网络隔离模型

- **项目电脑（每仓库一台长期容器）**：
  - 非特权用户 UID `10001`、只读根文件系统、`cap_drop: [ALL]`、`no-new-privileges`、`init` 回收僵尸进程、禁宿主 swap。
  - 每个仓库独立 bridge 网络，项目间互不可达，与控制面 `control` 网络隔离；默认开启外网（可按部署或项目关闭）。
  - 通过共享工作卷（`/workspace`）、独立持久笔记卷（`/workspace/project-notes`）、每容器私有 Runner 套接字子路径（`/run/bot-runner`，`runner-sockets` 卷隔离挂载，与 `egress=false` / `NetworkMode: none` 兼容）、只读工具卷（`/opt/agent-tools`）、只读项目工具卷（`/opt/project-tools`）、只读 Skill 卷（`/opt/bot-skills`，`skill-store` 子路径 `projects/<repository_id>`）、只读工具结果卷（`/results`）与只读模型网关套接字卷（`/run/model-gateway`）划分数据边界。
- **助手电脑（按对话归属短时容器）**：
  - 按飞书群或个人归属隔离，仅经 Docker volume subpath 挂载自身当前代次的持久 HOME 目录（`assistant-homes`）、自身私有 Runner 套接字子路径（`/run/bot-runner`）以及公共服务 Skill 只读子路径（`/opt/bot-skills`，`skill-store` 子路径 `service`），并只读挂载模型网关套接字卷（`/run/model-gateway`）；`/workspace` 与 `/tmp` 为随容器生命周期自动创建与回收的临时磁盘卷（默认各 20 GB，不计入 16 GB 内存上限）。
  - 默认连接关闭容器间通信（`enable_icc=false`）的独立外网 bridge 网络，与 `control` 及其他助手容器隔离；全局关闭外网时切换为 `NetworkMode: none`。
- **搜索服务（`searxng`）**：Compose 网络 `search` 只连 `bot` 和 `searxng`。SearXNG 解析外部网页内容，所以不放进 `control`：它到不了 `manager:8793` 和入口网关。控制面只向固定的 `BOT_SEARXNG_URL` 发查询，地址不由模型提供，因此搜索工具不会变成任意 URL 抓取（SSRF）入口。
- **网页读取服务（`crawl4ai`）**：Compose 网络 `webread` 只连 `bot` 和 `crawl4ai`，理由同 `search`：它的浏览器加载任意外部页面，不能放进 `control`。和搜索不同，`web_read` 的网址由模型提供，所以控制面在请求前解析域名、拒绝非公网地址，读完再检查跳转后的最终网址；crawl4ai 自身再把浏览器的每个连接固定到公网地址（防 DNS 重绑定与子资源访问内网）。两道检查都不依赖 `webread` 网络本身的隔离。
- **可信与不可信代码检出区分**：
  - PR 检视、续修未合入 bot PR 属于非受信任检出：控制面禁止任何后端从该检出自动加载 `.agents/skills/`、`.pi/skills/`、`.codex/skills/`、根目录 `AGENTS.md`/`CLAUDE.md` 或任何本地 hooks/MCP，仅从受控基准分支注入可信配置并将可信 Skill 物化至只读 `/opt/bot-skills` 卷。

## 4. 分布式计算节点架构（ClusterManager 与 node-agent）

- **状态归属与路由边界（`src/cluster/manager.ts`）**：
  - 控制面 `control.sqlite` 仅保存集群期望态与协调账本：`compute_nodes`（默认自动注册内置 `local` 节点）、`compute_node_sessions`、`repository_node_bindings`、`repository_node_volumes`、`assistant_placements` / `assistant_placement_turns` 与 `environment_operation_nodes`；每个节点保留本机实态（`manager.sqlite`、本机容器、本机预编译镜像缓存与宿主机资源水位）。
  - `ClusterManager` 实现 `Manager` 接口并按纯路由表分流：项目笔记与文件树（`/file-tree`、`/files`、`/notes`）始终由控制面权威处理，绝不将写入路由至远端节点；项目生命周期与执行按 `repository_node_bindings` 路由并执行 `binding_epoch` 栅栏校验；全局读接口（`/v1/projects`、`/v1/defaults`、`/v1/storage`、`/v1/precompiled-images`、`/v1/project-tools/mounts`、`/v1/notes-volumes`）聚合本机与在线远端 `docker` 计算节点，全局写接口扇出同步（`driver = 'relay'` 节点严格排除在算力调度、项目绑定、助手分配、全局聚合/扇出与排水之外）。
- **节点身份、双向传输、反向 SSH 中转与统一同步（`src/cluster/hub.ts`、`manager/node-agent.mjs`、`manager/node-sync.mjs`、`manager/node-model-proxy.mjs`、`relay/`）**：
  - 节点通过一次性配对令牌（`bnode_...`，数据库仅存哈希）绑定 Ed25519 公钥并换发绑定至 `node_id` 的短期会话（`bnsess_...`，均纳入全局红线脱敏），配对时强制核验上报 `driver` 与节点注册 `driver` 一致（防提权）；所有远端算力调用采用异步 `operation_id` 立即 ack、断线重连后按 `op.resume` 幂等续传、超阈结果自动 `op.chunk` 分片传输（支持最长 35 分钟启停/构建与 `<=25s` HTTPS 长轮询回退）。
  - 节点目录同步严格复用统一 `FileSyncEngine` 与 `runner/sync-client.mjs`（共享本地 CAS 对象缓存池，向 `/cluster/nodes/sync-token` 申请严格按节点绑定与助手归属校验的短期 `bsync_...` 令牌），不引入第二套同步或冲突合并实现。
  - `docker` 计算节点本地监听 `/run/model-gateway/gateway.sock`（只读挂入容器），将容器 `rrt_...` 模型请求、`rsg_...` SSH 请求（`/v1/ssh/{check,sign}` 及 `Upgrade: bot-ssh-tunnel`）与 `rsec_...` 项目密钥请求（`/v1/secrets/{list,get,env,add}`）经已认证节点 WebSocket（`model.*` / `ssh.tunnel.*`）或流式 HTTP/Upgrade 回退（`/cluster/nodes/model-proxy`、`/cluster/nodes/ssh-tunnel`）转发至控制面 `ModelGatewayHub`、`SshAccess` 与 `SecretAccess`，长期 API Key、SSH 私钥、真实 SSH 主机地址与项目密钥明文永不离开控制面持久落盘。
  - **轻量反向 SSH 中转节点（`driver = 'relay'`、`relay/`）**：纯 Go 零外部依赖单二进制 `bot-ssh-relay`（随 `control-plane.Dockerfile` 多阶段交叉编译内置 5 个平台静态文件并由 `src/projects/relay-binaries.ts` 提供下载）复用同一 Ed25519 配对与认证 WS（`/cluster/nodes/ws`）协议，但仅承载 `tunnel.{open,opened,data,close,error}` 反向 TCP 隧道转发；控制面 `ClusterHub` 在接口层拒绝 `relay` 节点调用 `sync-token`、`poll`、`ack`、`model-proxy`、`ssh-tunnel` 及 WS `model.request`/`ssh.tunnel.open`（`403 relay_node_forbidden`），客户端侧亦显式拒绝 `rpc.request` 与 `op.*` 帧，并以默认仅允许本机回环 `:22` 的拨号白名单收缩暴露面。
  - `src/projects/relay-commands.ts` 维护平台清单并生成安装与生命周期命令，`src/projects/relay-binaries.ts` 负责读取清单、提供二进制与校验和下载，并兼容原有命令导入。
- **助手电脑单写者与排水/改绑安全**：
  - 控制面通过 `assistant_placements`（`owner, node_id, epoch, generation, turn, state, lease_expires_at, affinity_until`）与多回合引用子表 `assistant_placement_turns`（`owner, turn, state, lease_expires_at`）执行 SQLite CAS 租约：同一归属任何时刻至多运行一台容器，在线同节点且 `generation` 一致的并发回合直接登记新 `turn` 并共享该节点上的同一容器（不触发 `owner_busy` 或跨节点迁移；跨代次冲突返回 `owner_incompatible`、超出单容器并发上限/迁移/刷盘锁/旧节点失联且租约未过期返回 `owner_busy`、独占整理冲突返回 `owner_exclusive`），各回合独立续租与释放；显式整机销毁（`release(remove=true)` / `DELETE`）在调用节点销毁与远端 `flush-sync` 之前先经 `casBeginAssistantRemoval` 占用递增 epoch 的 `releasing` 排他锁（默认 180s、按请求超时 + 60s 刷盘窗口动态留足余量，并在各阶段经 `casExtendAssistantReleasing` 续期），未抢到锁（如过期 turn 或并发迁移/销毁进行中）绝不向节点发送破坏性请求；仅在节点明确确认容器已移除（`state='removed'`）后才经 `casFinishAssistantRelease(remove=true)` 删除 placement 与吊销同步令牌，若节点调用失败或未确认移除则保留 `releasing` 跟踪态以阻断跨节点双写，待后续 `DELETE`/巡检重试接管确认后再清理；`fence` 替换容器激活时仅按 reserve 起点记录的 `prior_turns` 单向清理陈旧 `turn`（绝不误删快照后刚并入的新回合）；常规释放即便节点返回 `removed` 也只删请求方自身 `turn`，仅当最后一个活跃 `turn` 释放后才在递增 epoch 的 `releasing` 排他锁保护下对远端节点执行 `flush-sync` 并转 `idle` 或删行（远端节点对已在运行且同 `generation` 的并发 `acquire` 跳过 `pullAssistantHome` 防止覆写未刷回的本地记忆改动）；跨节点迁移严格遵循「先停旧节点容器并经 `SyncClient` 刷回 `assistant-homes` → 原子提交新 placement → 再在新节点拉起容器」，消除跨节点双写。
  - 绑定状态机维护 `bound | active | draining | offline | rebinding`；节点排水后 `claimQueuedTask` 与 `ProjectService.reconcileProject` 立即拒绝新任务认领与失败自动重启，待在跑任务结束或超时后再停止容器；项目改绑先写回 `project-notes` 并就地回收旧节点容器/工作卷（不跨节点拷贝工作卷），孤儿笔记卷回收（`reclaimNotes` / `NotesReclaimer`）严格按 `node_id` 命中真实持卷节点。

## 5. 模块分层总览

```text
src/
├── main.ts / server.ts          # 启动编排、路由分派、静态资源服务、健康/就绪探针
├── core/                        # 加密密封、脱敏、参数校验、基础错误类型
├── identity/ & installations/   # Principal/Tenant、OAuth 登录、安装档案同步、成员缓存、ActorContext
├── dispatch/ & tasks/           # 对象持久 Manager 线程、常设规则、通用任务引擎、优先级/父子/协调
├── agent/ & roles/ & harness/   # runAgent、模型网关、RoleRun 协议、TaskToolGateway、多 Harness 后端
├── review/ & github/ & actions/ & releases/  # 检视与交付验证、github_write 与 Publisher、Actions 扫描、发版本
├── management/ & service-roles/ & channels/  # ManagementService、管理/群聊助手、飞书适配与本地消息账本
├── schedules/                   # 持久化 Schedule/Occurrence 租约与事件通知 Outbox
├── storage/ & memory/ & projects/ & sync/ & cluster/  # SQLite/轨迹/Blob、项目知识、项目电脑、统一 FileSyncEngine、分布式节点集群
└── external/ & public-board/    # 外部执行端凭据 Broker、公开看板增量采集与托管
```
