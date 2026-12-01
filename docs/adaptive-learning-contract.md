# 跨场景自适应学习（P0-3）契约

## 1. 定位与边界

本目录 `lib/adaptive-learning/` 是**跨场景自适应学习**的共享纯函数包，供 quiz / chat / PBL 等场景共同调用。

- **不是** `lib/adaptive/`（那是响应式布局目录，禁止混用、禁止改动）。
- **不是** PBL v2 引擎的副本或包装。`proficiency.ts` 把 PBL v2 的 EWMA / tier / 置信度算术**抽取**成独立实现：
  - 不 `import` 任何 `lib/pbl/**`、`packages/@openmaic/generation/**` 文件；
  - 不改 PBL 任何文件，PBL 继续保留自己的 session 引擎与其转向冷却、动态信号计数；
  - 因此其它分支无需依赖 PBL 分支即可对齐同一套掌握度语义。
- 作用域：跨课、跨场景的**可移植核心**。原本 PBL v2 的引擎只在 PBL 项目内生效（`record_observation` 明确是 analytics only、不门控；`adjust_difficulty` 只听学习者显式要求），本包把这些算术能力开放给其它场景，但不改变 PBL 的对外行为。

明确**未抽取**（属于 PBL session，不属于跨场景核心）：`turnsSinceRetier` 冷却、`dynamicSignalsSinceRetier` 最小信号闸、项目级 `updateProjectAssessment` 的旁路写。跨场景调用方若要门控，请用本包的 `shouldPromote` 置信度闸，并在自己的会话层实现冷却。

权威来源（只读考据，未修改）：
- `packages/@openmaic/generation/src/pbl/operations/kernel/proficiency.ts`（EWMA/tier/置信度原始实现）
- `lib/pbl/v2/types.ts:323-429`（类型与语义注释）
- `lib/pbl/v2/agents/instructor.ts:1473-1481`、`lib/pbl/v2/prompts/instructor-base-rules.md:232-234`（行为边界）

## 2. `lib/adaptive-learning/proficiency.ts`

全部纯函数、确定性，时间由调用方通过 `MasterySignal.ts` 传入，函数内部不读时钟。

```ts
type Tier = 'beginner' | 'intermediate' | 'advanced';

interface MasterySignal {           // kind 共 12 类，与 PBL v2 对齐
  kind: MasterySignalKind;
  direction: number;                // [-1, +1]
  weight: number;                   // [0, 1]
  note?: string;
  ts: string;                       // ISO 时间戳，调用方提供
}

interface MasteryState {
  tier: Tier;
  score: number;                    // [-1, +1]
  confidence: number;               // [0, 1]
  signals: MasterySignal[];         // 上限 50
  lastUpdatedAt: string;            // 新建状态为 ''
}

type MasteryView = Pick<MasteryState, 'tier' | 'score' | 'confidence'>;
```

导出 API：

| 函数 | 语义 |
|---|---|
| `chooseTier(score, currentTier?)` | 带迟滞的分桶。中间态须跨外边界才进入新 tier；已处某 tier 只须跨内边界即离开 |
| `createMastery(tier?, confidence?)` | 新建状态；纯函数，`lastUpdatedAt=''` |
| `updateMastery(current, signal)` | EWMA 折叠，**不改 tier**；纯函数 |
| `aggregateMastery(signals)` | 静态批量的加权均值 + 收缩（证据薄时向 0 拉），用于诊断初值 |
| `shouldPromote(state)` | 返回 `{ promote, to?, reason }`；置信度 < 0.4 一律不升级（含降级） |
| `commitPromotion(state, target)` | 提交 tier 变更，返回新状态 |
| `needsRemediation(state)` | beginner 直接为 true；或 score < -0.33 且置信度足够 |

常量（对齐 PBL v2，测试已锁定）：

| 常量 | 值 | 含义 |
|---|---|---|
| `EWMA_ALPHA` | `0.2` | 每条信号最多移动 `alpha * direction * weight` |
| `CONFIDENCE_GAIN` | `0.5` | 置信度增量 `weight * gain`，上限 1 |
| `MAX_SIGNAL_HISTORY` | `50` | 信号历史保留上限 |
| `MIN_CONFIDENCE_FOR_PROMOTION` | `0.4` | tier 变更硬闸 |
| `DEFAULT_TIER` | `'intermediate'` | 无证据默认档 |
| `TIER_BOUNDS` | `enterAdvanced 0.5 / leaveAdvanced 0.2 / enterBeginner -0.33 / leaveBeginner -0.2` | 迟滞边界 |

数学与 PBL v2 逐项一致：
- `newScore = clamp(alpha * direction * weight + (1 - alpha) * oldScore, -1, 1)`
- `newConfidence = clamp(oldConfidence + weight * 0.5, 0, 1)`
- 静态批量：`direction = Σ(dir*w)/Σw`，`shrink = Σw/(Σw+0.7)`，`score = direction*shrink`

## 3. `lib/adaptive-learning/selector.ts`

纯函数、确定性：同输入恒同输出，无 store、无模型、无时钟。平局按 `id` 升序再按输入顺序打破，不依赖 sort 的稳定性。

```ts
interface ConceptMastery { conceptId: string; score: number; confidence: number; } // score 同为 [-1,+1]
interface MistakeRecord  { conceptIds: string[]; count: number; }
interface Prerequisite   { conceptId: string; requires: string[]; }
interface CandidateItem  { id: string; kind: string; difficulty: number; conceptIds: string[]; }

interface SelectionInput {
  mastery: MasteryView;
  candidates: CandidateItem[];
  conceptMastery?: ConceptMastery[];
  mistakes?: MistakeRecord[];
  prerequisites?: Prerequisite[];
}
// => { nextItem: RankedCandidate | null, ranked: RankedCandidate[], targetDifficulty, remediation }
// RankedCandidate = { item, score, reasons: string[], breakdown }
```

评分（均 clamp 到 `[0,1]`，总分区间 `[-1,1]`）：

```
target  = 当前档中心(beginner -0.6 / intermediate 0 / advanced 0.6)
          + 0.25 * mastery.score
          + (非 remediation 且 confidence>=0.4 ? +0.1 : 0)
          // remediation 时基准改用 beginner 中心且不向上拉伸
fit               = 1 - |candidate.difficulty - target|
need              = 各概念 (1 - (score+1)/2) 的均值；未知概念按 0.5
mistakeBoost      = min(1, 该候选概念错题数之和 / 3)
prerequisitePenalty = min(1, 未掌握先备概念数 * 0.5)   // 先备 score < -0.2 视为未掌握
total             = 0.5*fit + 0.25*need + 0.25*mistakeBoost - prerequisitePenalty
```

`reasons` 为确定性字符串（如 `difficulty matches the target band`、`targets N recorded mistake(s)`、`has an unmet prerequisite concept`），便于上层展示与测试断言。

## 4. HTTP 契约：`POST /api/adaptive/next`

- `runtime = 'nodejs'`，经 `withRequestOwner` 保护，响应自带 owner 的 `responseHeaders`。
- 请求体即 `SelectionInput`。`mastery.tier` 必须是三档之一；`score`/`confidence` 必须是有限数；数组长度上限 `candidates ≤ 500`、`conceptMastery ≤ 500`；非法输入一律 400（`{ error, message }`），JSON 解析失败 400，不产生 500。
- 响应 `{ ownerId, nextItem, ranked, targetDifficulty, remediation }`。`ownerId` 只回显调用方自己的 owner；本路由不读任何存储、不接触其他 owner 的数据，候选完全来自请求体。
- 该端点为纯计算，不写库；持久化掌握度/错题属于 P0-1/P0-2 的独立落点，接入时由调用方把读到的摘要作为本请求的 `mastery`/`conceptMastery`/`mistakes` 传入。

## 5. 测试与变异自检

`tests/adaptive-learning/{proficiency,selector}.test.ts`，单文件运行：

```
cd /mnt/e/work/OpenMAIC-git/.worktrees/adaptive-learning
node node_modules/vitest/vitest.mjs run tests/adaptive-learning/proficiency.test.ts tests/adaptive-learning/selector.test.ts
```

覆盖：EWMA 升/降与纯函数性、历史截断、tier 四个边界与迟滞、置信度不足不升级（升级与降级都拒）、`needsRemediation`、静态收缩、selector 排序/错题加权/先备惩罚/确定性/空集。

变异验证（每次改坏后必须转红，随后自动还原，最终再绿）：

| 变异 | 期望 |
|---|---|
| `EWMA_ALPHA` `0.2 → 0.5` | RED（EWMA 精确断言） |
| `TIER_BOUNDS.enterAdvanced` `0.5 → 0.3` | RED（tier 边界断言） |
| selector `W_MISTAKE` `0.25 → 0.05` | RED（错题加权排序断言） |

实测结果：baseline 0 tests-failed / 30 passed，三次变异 rc=1（均转红），还原后再次 30/30 通过 —— `MUTATION CHECK PASS`。

## 6. 其它分支对齐须知

1. 只对齐本契约的类型与常量，不要 import `lib/pbl/**`；PBL 侧如需复用，可改为调用本包，但本次未改 PBL。
2. 不要把本包放进 `lib/adaptive/`（响应式目录），也不要改 `package.json`。
3. quiz DSL 当前没有 `difficulty`/`conceptIds` 元数据，quiz-grade 也不产出它们；调用方需在生成候选时自行附加这两个字段（本包的 `CandidateItem` 即最小契约），不要假设 DSL 已提供。
