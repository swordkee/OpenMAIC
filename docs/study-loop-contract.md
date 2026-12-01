# 学习侧「诊断 → 练 → 复盘 → 再测」闭环契约（P0-4）

状态：已落地（本分支）。本文只描述契约与后续对接点，不 import 未合并分支的文件。

## 1. 为什么这样切

`docs/companion-learning-gap-20261201.md` 的「根本差距」指出：OpenMAIC 只能在单个 runtime scene 内判分，
课程结束状态即断，不能沉淀错因、推下一题、复测。ZPD（`skills/agent-runtime/zone-of-proximal-development/`）
只是提示词与人工检查清单，不是自动诊断/撤架，因此本闭环**不依赖 workbench / agent runtime**
（本机 `slots.agent: null`），只用已有的 `/api/quiz-grade` 做判分。

## 2. 状态机（`lib/study/loop.ts`，纯函数、无 React）

阶段（顺序即展示顺序）：`diagnose → practice → review → retest → done`。

事件与合法迁移表（表中没有的条目一律拒绝）：

| 当前阶段 | 事件 | 下一阶段 |
|---|---|---|
| diagnose | `DIAGNOSE_COMPLETE` | practice |
| practice | `PRACTICE_COMPLETE` | review |
| review | `REVIEW_COMPLETE` | retest |
| retest | `RETEST_PASSED` | done |
| retest | `RETEST_FAILED` | practice（闭环回环，带未掌握的错题） |
| done | `RESTART` | diagnose（同课程新一轮） |

对外 API：`transition(from, event)` 迁移（非法事件抛 `IllegalStudyTransitionError`）、
`tryTransition` / `canTransition`（UI 隐藏不可用动作）、`isStudyStage` / `isLoopEvent`（解析外部值）、
`stageIndex`（进度指示）。

**反例锁**：`tests/study/loop.test.ts` 枚举了全部 5×6 个 (阶段, 事件) 组合并与独立写死的期望表逐项比对。
新增、删除或改向任何一条边都会转红；只测「正向路径全绿」不足以证明门控有效。

## 3. 会话结构（`lib/study/session.ts`）

```
StudySession {
  sessionId: string            // "study:<courseId>"，同课程一份
  courseId: string
  stage: StudyStage
  items: StudyItem[]           // { id, question, points, guidance? }
  diagnosis: DiagnosisResult | null   // { answers, initialMastery, diagnosedAt }
  practiceAnswers: AnswerRecord[]     // 当前练习轮，复测失败时清空重来
  mistakeIds: string[]         // 仍错的题 id，复盘/复测只处理这些
  retest: RetestResult | null  // { answers, passed, score, retestedAt }
  updatedAt: string            // ISO
}
AnswerRecord = { itemId, answer, score, comment, correct }  // 正确阈值：得分 ≥ 0.8 × points，与 quiz-view 一致
```

`reduceSession(session, event, data, now)` 先调用纯状态机判合法性，再按事件更新数据：

- `DIAGNOSE_COMPLETE`：写诊断结果；`mistakeIds` = 诊断答错的题；`initialMastery` = 正确数 / 总数。
- `PRACTICE_COMPLETE`：练习中答对的题移出错题列表；未作答的题保留；新错的题加入。
- `REVIEW_COMPLETE`：只推进阶段。
- `RETEST_PASSED`：要求 `retest.passed === true`；清空 `mistakeIds`（本轮归档）→ done。
- `RETEST_FAILED`：要求 `retest.passed === false`；`mistakeIds` 收缩为复测仍错的题，`practiceAnswers` 清空 → practice。
- `RESTART`：清空结果，回到 diagnose（保留 sessionId）。

数据不变量：合法事件缺 payload / payload 矛盾时抛 `InvalidStudyEventDataError`；非法事件在**任何字段写入前**抛错。
`createLocalStudySessionStore(storage?)` 是可注入的 `Storage` 抽象（无新依赖、SSR 安全），按
`openmaic.study.v1.<encodeURIComponent(courseId)>` 持久化；读到结构非法或跨课程的 JSON 一律视为「无会话」，
不做半量 hydration。

## 4. 页面与组件

- `app/study/[courseId]/page.tsx`：客户端入口，用 `useParams` 取 courseId；不改现有路由。
- `components/study/stage-indicator.tsx`：首屏阶段轨道 + 「当前阶段 / 下一步动作」，展示文本不参与迁移判定。
- `components/study/study-loop-client.tsx`：按阶段渲染题目编辑、作答、复盘、复测、完成；
  判分复用 `POST /api/quiz-grade`（`{question, userAnswer, points, commentPrompt, language}` → `{score, comment}`），
  UI 复用 `@/components/ui/{button,card,input,textarea,progress,alert}`。

## 5. 与 P0-1/2/3 的对接点（只写契约，不提前 import）

| 后续模块 | 对接位置 | 契约 |
|---|---|---|
| P0-1 学习者模型 | `StudySession.items` / `DiagnosisResult.initialMastery` | 由 `LearnerProfile` + `ConceptMastery` 注入先备概念与初始掌握度；诊断写回事件账本（`LearningEvent`），不改本状态机的事件名 |
| P0-2 错题库 | `mistakeIds` / `AnswerRecord` | 诊断与练习判分后把 `AnswerRecord` 作为 mistake 落库；复测答对 N 次归档时只清空 `mistakeIds`，不删除历史记录 |
| P0-3 自适应选题 | `StudyItem` | 用 mastery + 错题 + 先备概念排序后替换本地题库；`difficulty/conceptIds` 作为 `StudyItem` 的可选扩展字段，不影响阶段迁移 |

对接原则：第三方模块只提供**数据**，阶段推进权始终归本状态机；页面在 workbench 关闭时必须仍可用。

## 6. 验证

`npx vitest run tests/study/loop.test.ts tests/study/session.test.ts`：覆盖合法迁移、非法迁移拒绝、
首诊断到复测闭环、复测失败回练习、持久化往返与损坏数据 fail-closed。
反例验证：临时把 `STUDY_TRANSITIONS.retest.RETEST_PASSED` 改向（或增加一条非法边）→ 测试转红；还原后转绿。
