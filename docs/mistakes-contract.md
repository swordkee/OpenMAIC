# 错题库与复习调度契约（P0-2）

状态：已实现（分支 `feat/mistakes-review`）。面向其它分支（P0-1 学习者模型、P0-3 自适应推题、P0-4 学习闭环、家长/教师报告）对齐用。

## 1. 范围与非目标

- **范围**：判分后沉淀错题 → 按概念聚合 → 按错因频次与复习间隔排出待复习题 → 复习结果回写并按「答对 N 次」归档。
- **非目标**：本批不自动生成错因（`errorTags` 由调用方给，LLM 归类属 P1）；不注入学习画像（P0-1）；不改判分逻辑；不建前端页面（P0-4）。

## 2. 数据模型 `lib/mistakes/model.ts`

`Mistake`（字段稳定，改动需同步本文件与 repository 的 SQL 投影）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | `string` | `mis_<uuid>`，一次作答一条，不按内容去重 |
| `ownerId` | `string` | 请求解析出的 owner，**唯一授权边界**，所有查询强制带 |
| `learnerKey` | `string` | owner 内的学习分区；服务端派生值 = `ownerId` |
| `stageId` / `sceneId` | `string` | 来源课程 stage / scene，缺省 `''` |
| `conceptIds` | `string[]` | 概念标签；P0-3 前的课堂 quiz 无此元数据，可为空 |
| `question` / `standardAnswer` / `studentAnswer` | `string` | 题干 / 标准答案 / 学生答案 |
| `errorTags` | `string[]` | 错因标签，决定复习优先级（频次） |
| `difficulty` | `number \| null` | 1..5，未知为 `null` |
| `source` | `'quiz-grade' \| 'manual' \| 'import' \| 'review'` | 来源；未知值读回降级为 `manual` |
| `createdAt` | `number` | epoch 毫秒 |
| `reviewCount` | `number` | 已复习次数 |
| `lastReviewedAt` | `number \| null` | 上次复习时刻（epoch 毫秒） |
| `archived` | `boolean` | 归档后保留历史、不再调度 |

约束：列表上限 32/12 条、单条 128/64 字符；题干/答案 8000 字符；写入时截断不报错。ID 列表、标签均去重。

## 3. 持久化 `lib/mistakes/repository.ts`

表 `mistake_entries`：`id TEXT PRIMARY KEY`、`owner_id`、`learner_key` 索引 `(owner_id, learner_key, created_at DESC)` + 部分索引 `WHERE archived = FALSE`。`concept_ids` / `error_tags` 是 **JSON 文本列**（`'[]'` 默认），不用 PG 数组类型；SQL 只用 `$n` 占位符，PG 与嵌入式 PGlite 均通。id 列表用 `jsonb_array_elements_text($n::jsonb)` 展开，避免驱动数组编码差异。

| 函数 | 语义 |
|---|---|
| `ensureMistakeSchema(db)` | 幂等建表/索引；并发撞目录唯一索引（42P07/42710/23505）视为他人已建 |
| `ensureMistakeSchemaOnce(db, key?)` | 按 pool 记忆化 |
| `getMistakeDatabase()` | 由 `DATABASE_URL` → 共享 provider 的 `pool`，未配置返回 `undefined` |
| `appendMistake(db, input, now?)` | 追加一条，返回落库记录 |
| `listMistakes(db, {ownerId, learnerKey?, conceptId?, includeArchived?, limit?, offset?})` | **ownerId 必填**；按创建时间倒序；`conceptId` 用 JSON 包含过滤 |
| `mistakesByConcept(db, {ownerId, learnerKey?, includeArchived?})` | 按概念聚合，返回 `{conceptId,count,mistakeIds,errorTags,mistakes}`，频次倒序，未分类（`''`）排最后 |
| `recordReview(db, ownerId, ids, {correct, learnerKey?, masteryReviewCount?, reviewedAt?})` | 单条 UPDATE：计数 +1、写 `last_reviewed_at`、答对且达阈值即归档；异 owner/异 learner 的 id 静默跳过 |
| `archiveMistake(db, ownerId, id)` / `archiveMistakes(db, ownerId, ids)` | 手动归档，仅限本 owner |

**隔离硬规则**：`owner_id = $1` 必须写在每条语句的 WHERE 内（不是读后过滤）；`learnerKey` 只是 owner 内的分区过滤，永远不能替代 owner 条件。`tests/mistakes/repository.test.ts` 的隔离用例即反例锁。

## 4. 复习调度 `lib/mistakes/scheduler.ts`（纯函数）

- 间隔：`REVIEW_INTERVAL_DAYS = [0,1,3,7,14,30]`，按 `reviewCount` 取（末位重复）；未复习题 `interval=0`，写入即到期。
- `nextReviewAt = (lastReviewedAt ?? createdAt) + interval * 1d`。
- `planReview(mistakes, {now, limit=10, maxPerConcept?})`：只取未归档且 `dueAt <= now` 的题。
- 排序：`priority = errorWeight*100 + min(overdueDays,30)*3 + (difficulty ?? 3)` 降序，其次 `dueAt` 升序，其次 `id`。
  - `errorWeight` = 该题各 `errorTags` 在**本次扫描集合**中的出现次数之和 —— 错因频次压倒逾期程度。
- `maxPerConcept`：任一概念达到配额即跳过该题，避免同一概念刷屏。
- `toReviewTask(candidate)` → `{kind:'mistake-review', mistakeId, learnerKey, stageId, sceneId, conceptIds, question, standardAnswer, errorTags, difficulty, reviewCount, priority}`，供 P0-3/P0-4 的题目生成消费；**不含 ownerId**。
- `summarizeErrorTags(mistakes)` → `[{tag,count}]`，可直接进提示词或 UI。
- 纯函数：不读时钟（`now` 显式传入）、无 I/O，单测可锁定精确顺序。

## 5. HTTP API

所有端点：`withRequestOwner` 解析身份，owner 不接受 body/query 指定；未配置 `DATABASE_URL` 时一律 `404`（与其他服务端持久化路由一致）；错误只返回通用文案，不回显内部信息。

### `GET /api/mistakes`
Query：`learnerKey`、`conceptId`、`includeArchived=1`、`groupByConcept=1`、`limit`（≤200，默认 50）、`offset`。
返回 `{mistakes,count}`；`groupByConcept=1` 时返回 `{groups,count}`。

### `POST /api/mistakes`
```json
{ "question": "…", "studentAnswer": "…", "standardAnswer": "…",
  "stageId": "s1", "sceneId": "sc1", "learnerKey": "…",
  "conceptIds": ["c1"], "errorTags": ["符号错误"], "difficulty": 3,
  "source": "manual" }
```
必填 `question`、`studentAnswer`；`learnerKey` 缺省 = `ownerId`。成功 `201 {mistake}`。

### `PATCH /api/mistakes`
`{ "ids": ["mis_…"] }`（1..100）→ `{archived}`，只归档本 owner 的行。

### `GET /api/mistakes/review`
Query：`learnerKey`、`limit`（≤50，默认 10）、`maxPerConcept`。
返回 `{plan:{generatedAt,scanned,due,candidates},tasks:[ReviewTask]}`。

### `POST /api/mistakes/review`
`{ "mistakeIds": ["mis_…"], "outcome": "correct" | "incorrect", "learnerKey": "…"? }`
→ `{reviewed, archived, mistakes}`。每次作答计一次；`correct` 且 `reviewCount+1 >= MISTAKE_MASTERY_REVIEWS (3)` 时归档；`incorrect` 只计数不归档。异 owner/异 learner 的 id 不计入 `reviewed`。

## 6. 判分钩子（`app/api/quiz-grade/route.ts`）

`POST /api/quiz-grade` 请求体新增**可选**字段：`stageId`、`sceneId`、`learnerKey`、`conceptIds`、`standardAnswer`、`errorTags`、`difficulty`。判分逻辑与响应体不变。

- 仅当 `score < points`（答错或部分对）且三个定位字段齐全时写库，`source='quiz-grade'`。
- owner 在钩子内用 `authenticateRequestOwner(req)` 解析（**不信任 body 里的身份**），解析失败/无 `DATABASE_URL`/写库异常一律吞掉并记 warn 日志，判分响应照常返回；解析产生的 `Set-Cookie` 会附在判分响应上。
- 因此：客户端若要沉淀错题，需在判分请求里带上上述字段（`learnerKey` 来自 `/api/persistence/...` 的 learnerKey 引导）。

## 7. 变更规则

1. 增字段：同时改 `model.ts`、`repository.ts` 的 `PROJECTION`/`INSERT`、本文件与测试；老库靠 `ALTER TABLE` 加法迁移（本表由 `ensureMistakeSchema` 的 `CREATE TABLE IF NOT EXISTS` 建立，加列需新增独立幂等语句）。
2. 归档规则（阈值 3）只改 `MISTAKE_MASTERY_REVIEWS`。
3. 复习间隔只改 `REVIEW_INTERVAL_DAYS`；排序公式改动必须同步更新 `tests/mistakes/scheduler.test.ts` 的顺序断言。
4. 任何新的读路径都必须接受必填 `ownerId`；不接受「先全表读再过滤」。
