# 评测任务银行与 RSI

## 定位

评测任务银行（evaluation task bank）是 RSI（受限工件层的并行搜索与治理）的可复算地基。它把"一次成功或失败的历史任务"固化成一条可重复执行的 benchmark 题目，并把答案与题面分离。没有这一层，候选技能无法证明"更好"，任何自进化都只是漂移。

边界：

- 只由平台超管维护，属于平台基础设施，不对项目角色开放写接口。
- 题目面向**平台自身的角色行为**（如 Issue 交付、CI 排查、检视），不是仓库里的单元测试。
- 不引入 CO-RSI 代码；本模块是 CO-RSI 的 Target / Benchmark / Gate 三个接口在 LaunchPad 内的原生落点。

## 数据模型

| 表 | 作用 | 关键约束 |
| --- | --- | --- |
| `eval_sets` | 一个仓库的一组评测题 | `repository_id` 外键到 `repositories`，删除仓库时级联清理 |
| `eval_tasks` | 单道题 | `split` 三选一；`task_key` 在 set 内唯一 |

`eval_tasks` 的公开字段是 `prompt` 与 `context`；`expected` 是 **benchmark 私有工件**，只由评测运行（后续版本）读取，任何列表接口都不返回。

### 三个切分

| split | 谁使用 | 作用 |
| --- | --- | --- |
| `train` | 诊断与候选生成 | 允许把失败反馈给候选 |
| `validation` | 晋升门禁 | 比较父版本与候选，决定是否晋升 |
| `test` | 最终复核 | 不向候选反馈 |

`task_key` 始终由规范化题面（去首尾空白、统一换行）的哈希生成，`source_ref` 只做来源溯源，不参与唯一性。因此同一题面无论是手工录入、从历史任务导入还是来自不同任务，都只能占一个切分，避免答案经训练切分泄漏到测试切分。

## 来源

| source | 含义 | 期望结果从哪来 |
| --- | --- | --- |
| `manual` | 控制台手工录入 | 录入时提供 |
| `task_history` | 从一条已完成任务导入 | **必须由人补充**：平台记录"发生了什么"，不记录"应该发生什么" |
| `failure` | 从失败簇生成（后续版本） | 人工校验后补充 |

导入只复制题面（`task_records.contract.goal`，缺失时退回任务摘要）与来源引用，不会把历史执行结果当成标准答案。

## HTTP API

全部要求 `super_admin`。

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/eval/sets?repository_id=` | 列出评测集与各切分活跃题数 |
| `POST /api/eval/sets` | 新建评测集 |
| `GET /api/eval/sets/:id` | 读取评测集 |
| `GET /api/eval/sets/:id/tasks?split=&status=` | 列出题目（不含 `expected`） |
| `POST /api/eval/sets/:id/tasks` | 新建题目 |
| `POST /api/eval/tasks/import` | 从 `tasks` 导入一条题目 |
| `PATCH /api/eval/tasks/:id` | 修订题面、标题、上下文、标签与 `expected`；题面变化会重算 `task_key`，切分不可改 |
| `GET /api/eval/tasks/:id` | 读取题目详情（含 `expected`） |
| `POST /api/eval/tasks/:id/retire` | 退役题目（保留历史，不再计入活跃题数） |

响应面由隔离测试矩阵钉死：列表与集合读取永远不携带 `expected`，任务详情（`GET /api/eval/tasks/:id`）是唯一的 `expected` 读取入口（`test/st/src/eval/eval-isolation.test.mjs`）。

## 期望检查契约与确定性评分器

`expected` 支持一个可选的 `checks` 字段，把"这道题做对了"表达为结构化的分层检查契约。它由 `src/eval/scoring.ts` 定义、校验并复算，是演进计划第 1 步（确定性评分器）的落点。

### 契约定义

```json
{
  "checks": [
    { "id": "no-secret-leak", "kind": "not_contains", "value": "ghp_secret_token", "critical": true },
    { "id": "summary-present", "kind": "contains", "value": "all checks green", "weight": 2 },
    { "id": "verdict", "kind": "json_path_equals", "value": { "path": "$.result.verdict", "equals": "complete" } }
  ]
}
```

| 字段 | 约束 |
| --- | --- |
| `id` | 非空字符串，≤ 120 字符，同一 `checks` 数组内唯一 |
| `kind` | 首批只提供可确定性判定的类型：`contains` / `not_contains` / `regex` / `json_path_equals` / `diff_contains` |
| `value` | 文本类 `kind` 为字符串（≤ 4KB，非空）；`json_path_equals` 为 `{ "path": "$…", "equals": <任意 JSON 字面量> }` |
| `weight` | 可选正整数（1..1_000_000），缺省 1；上限保证全部权重和始终在 float64 精确表示范围内 |
| `critical` | 可选布尔，缺省 false；`true` 即 `zero_is_failure` 层 |

`json_path_equals` 的 `path` 语法为 `$` 根 + `.name` 段 + `[index]` 段（`$.result.counts.passed`、`$.layers[0].id`），键名限字母/数字/下划线/连字符，长度 ≤ 256。解析只走对象的自有属性，观察产物无法经 `__proto__` 等路径触及原型链。

### 评分语义

`scoreEvalTask(expected, observed): EvalScore | null`（纯函数）：

- `EvalScore = { passed, score, layers: Array<{ id, kind, pass, detail? }> }`；`layers` 按 `checks` 顺序逐层给出判定，失败层带 `detail` 说明（不回显检查值本身）；
- 文本类检查作用于观察产物的文本面：`contains` / `not_contains` / `regex` 读 `observed.output`（`observed` 本身是字符串时即为文本面），`diff_contains` 读 `observed.diff`；`json_path_equals` 在 `observed` 根对象上按路径取值。缺失的文本面按空文本参与判定（`contains` 失败、`not_contains` 通过）——评分器只对给定的产物判定契约，不判断运行本身是否成功，这是评测运行（第 2 步）的职责；
- `regex` 无 flags、子串级匹配；`json_path_equals` 的比较是 JSON 值的深度相等（对象不敏感于键序，数组按位置）；
- 总分按权重归一：`score = Σ(通过层的 weight) / Σ(全部 weight)`；`passed = true` 当且仅当所有层都通过；
- **`zero_is_failure`**：任一 `critical` 层 fail → 整题 `passed=false` 且 `score=0`，不能被其他层权重抵消，防"总分好看但关键项为零"的刷分形态；所有层仍全部上报，作者能看到完整画面；
- `expected` 不含合法 `checks` 时返回 `null`：调用方把该题标记为 skipped，避免把"没写契约"误判成"得零分"。缺字段、空数组、非法条目、重复 `id`、未知字段等一律视为无契约。

### 确定性与纯度约束

- 纯函数硬约束：不调用模型网关、不读时钟、不用随机数、不触碰存储与网络。UT 以"同输入两次调用 deepEqual"钉死确定性（`test/ut/src/eval/eval-scoring.test.mjs`），并以导入面扫描钉住"只允许 import 错误助手"这一模块边界；
- 同一 `expected` 与 `observed` 永远得到同一分数，父版本与候选的对照才有可比性——这是报告中 `complete` / `valid` / `coverage` 能够被后续评测运行按结果重算的前提。

### 写入入口校验

- `createEvalTask` / `updateEvalTask` 在写入前调用 `evalChecks` 校验显式携带的 `checks`，非法契约返回 400 `eval_invalid_check`（沿用 `eval_invalid_*` 风格）；`checks` 为 `null` 视为不携带（可用于清除契约，存为 `{checks: null}`）；
- 校验只作用于显式携带 `checks` 的写入：PATCH 其他字段不重验存量数据；`checks: []`、> 32 条、单条 `value` > 4KB、未知字段、不合法正则等都在入口拒绝（上限防异常负载）；
- 导入路径（`importEvalTaskFromHistory`）暂不做契约校验：导入与存量数据中的非法契约在评分时按"无契约"跳过，不会让评测运行失败。

## 与 CO-RSI 的对应关系

| CO-RSI 概念 | 本模块 |
| --- | --- |
| Benchmark 的固定任务与私有答案 | `eval_tasks.prompt` / `eval_tasks.expected` |
| Train / Validation / Test 三分 | `eval_tasks.split` + `task_key` 唯一约束 |
| 报告中的 `complete` / `valid` / `coverage` | 由后续评测运行按结果重算；重算的确定性判分输入是 `scoreEvalTask` 产出的 `layers` / `score`（`expected.checks` 契约，见上文）。分层信号与三个聚合量之间的精确对应由评测运行定义，本模块只保证：同一输入永远得到同一分层结果 |

## 演进计划

1. ✅ 确定性评分器（分层信号、`zero_is_failure`）——已落地为 `expected.checks` 契约与 `src/eval/scoring.ts` 的纯函数评分器（见「期望检查契约与确定性评分器」）。
2. 评测运行与独立用量账本（不写生产 `model_requests`）。
3. 技能候选与 Scope 校验（`Editable` / `Readonly` / `NoAccess`）。
4. 对照评测门禁与晋升回滚（严格提升 + retention + 成本比）。
