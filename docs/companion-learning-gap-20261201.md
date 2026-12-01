# 伴学系统差距报告（2026-12-01）

对比对象：最新 AI 伴学产品（豆包爱学、学而思九章/小思、作业帮、有道小P、讯飞、OpenAI Study Mode、Google LearnLM/Guided Learning、Khanmigo、Duolingo Max、StudyFetch、MagicSchool、Curipod）与本地 OpenMAIC v1.5.0。

## 结论

**OpenMAIC 是「一堂课的生成器 + 播放器」，不是「一个学生的学习系统」。**

真正伴学产品的护城河是闭环：**持久学习者状态（画像/掌握度/错题）→ 诊断 → 适配内容或题目 → 做 → 批改/反馈 → 复盘再测 → 家长/教师可见报告**，并有长期留存与合规作为产品化支撑。

## 基线：OpenMAIC 真实能力（避免高估）

- 核心是一键生成 + 播放：主题/文档 → outline → scenes（slide/quiz/interactive/PBL），AI 老师/同学、白板、TTS、导出（`README.md:80-92,717-727,734-797,871-884`）
- 答题是**单场景内判分**：LLM 给 `score + comment`，无错因归类、错题库、复习调度（`app/api/quiz-grade/route.ts:4-5,60-107`）
- `learnerKey` 只是 runtime session 的分区键（`lib/runtime/learner-key.ts:1-13`）
- 「用户画像」只有头像/昵称/简介（`lib/store/user-profile.ts:32-40`、`lib/generation-run-client/start.ts:78-95`）
- `lib/adaptive/` 是**响应式布局**，不是自适应学习（`lib/adaptive/README.md:5`）
- 唯一掌握度引擎在 **PBL v2 场景内**：EWMA、3 档 tier、11 类信号；`record_observation` 明确「analytics only, does NOT advance or gate」（`lib/pbl/v2/types.ts:323-424`、`lib/pbl/v2/prompts/instructor-base-rules.md:232-234`）
- PBL v3 报告是单项目报告，`concepts` 明确「never a mastery score」（`lib/pbl/v3/report.ts:3-77`）
- ZPD 是提示词 Skill + 人工检查清单（`skills/agent-runtime/zone-of-proximal-development/SKILL.md`、`eval/zone-of-proximal-development/README.md:1-5,39-53`）
- 实时语音 = 按键录音→ASR→LLM→TTS 串行；数字人 = 静态头像图 + TTS（`lib/hooks/use-audio-recorder.ts:324-334`、`components/agent/agent-avatar.tsx:3-39`）
- `instrumentation.ts` 是 Next.js 生命周期钩子，不是产品埋点（`instrumentation.ts:129-296`）

## 逐维度差距（P0 = 闭环地基，P1 = 反馈可见性，P2 = 产品化）

| 维度 | OpenMAIC 现状 | 严重级 |
|---|---|---|
| 跨课学情诊断 | 弱/缺失：仅 PBL 项目内 proficiency | **P0** |
| 知识图谱 | 缺失：只有生成式思维导图互动页 | P1 |
| 自适应推题 | 部分且局部：PBL 内 3 档 tier，课堂 quiz 固定题 | **P0** |
| 长期记忆与画像 | 弱：profile 三字段，runtime 非画像 | **P0** |
| 作业批改 | 部分：单题 LLM 打分+一句评语 | P1 |
| 作文批改 | 缺失：无 rubric/段落级反馈 | P1 |
| 错题库 | 缺失：结果只在 runtime scene 态 | **P0** |
| 口语陪练 | 部分：ASR+TTS 串行，无流式/发音评分 | P1 |
| 数字人 | 弱：静态头像 + 语音 | P2 |
| 家长/教师报告 | 部分：PBL 单项目报告，无跨课/角色视图 | P1 |
| 作业与考试闭环 | 缺失：无布置/提交/讲评/再测 | **P0** |
| 多端同步 | 部分：置顶/排序/引导进度只存浏览器 | P2 |
| 内容安全合规 | 弱：无未成年人/K12 合规面 | P1 |
| 评测埋点 | 部分：PBL engagement ledger 仅 evaluator 用 | P1 |
| 个性化学习路径 | 弱：ZPD 是提示词，proficiency 不跨课 | **P0** |
| 引导式答疑 | 部分：PBL 有披露阶梯，普通课堂 chat 无闸门 | P1 |

## 要加什么功能（按落地顺序）

工作量：小 ≈ 1–2 天；中 ≈ 3–7 天；大 ≈ 1–3 周（单人含测试）。

### P0 — 真伴学闭环四块地基

1. **P0-1 持久学习者模型（画像+掌握度+事件账本）｜大**
   - 以 `learnerKey` 为分割键，新增 `LearnerProfile`（学段/学科/目标/偏好）、`ConceptMastery{conceptId,score,confidence,evidence[]}`、append-only `LearningEvent`；课堂 quiz/chat/PBL 统一写入，读模型注入 generation/chat 上下文。
   - 落点：`lib/learner-model/{types,store,events,inject}.ts`、`packages/@openmaic/storage/src/`、`app/api/learner/{profile,mastery,events}/route.ts`、`components/learner/`。
2. **P0-2 错题库+自动复习调度｜中**
   - `quiz-grade` 判分后写 mistake（题干/标准答案/学生答案/错因标签/难度/来源 scene），按概念聚合；复习页抽高频错因重新生成 quiz，答对 N 次归档。
   - 落点：`lib/mistakes/{model,repository,scheduler}.ts`、`app/api/mistakes/route.ts`、`app/api/mistakes/review/route.ts`、挂钩 `app/api/quiz-grade/route.ts:107`。
3. **P0-3 跨场景自适应推题与路径｜大**
   - 把 PBL v2 的 EWMA/tier 引擎抽成共享包（`lib/adaptive-learning/`，**不要复用 `lib/adaptive/` 响应式目录名**）；quiz DSL 增加 `difficulty/conceptIds` 元数据；按 mastery+错题+先备概念排序。
   - 落点：`lib/pbl/v2/operations/kernel/proficiency.ts` → `lib/adaptive-learning/proficiency.ts`、`packages/@openmaic/dsl/src/`、`app/api/adaptive/next/route.ts`。
4. **P0-4 学习侧「诊断→练→复盘→再测」闭环｜中**
   - `/study/:courseId` 页面：入门诊断 3–5 题 → mastery 初值 → 适配练习 → 错题本 → 复盘 → 同概念复测；把 ZPD 三段落成页面状态机。
   - 落点：`app/study/[courseId]/page.tsx`、`lib/study/{session,loop}.ts`。

### P1

作文/整卷批改（rubric+段落批注，`app/api/essay-grade/route.ts`）｜口语陪练（发音流利度+逐句回放，`app/api/speaking/route.ts`）｜家长/教师报告（跨课 `ReportAggregate`，`lib/reports/`）｜内容安全与未成年人保护（K12 模式、入库前脱敏、fail-closed，`middleware.ts`+`lib/safety/`）｜全产品学习埋点（`lib/telemetry/`、`app/api/telemetry/route.ts`、`eval/learning-loop/`）｜引导式答疑闸门（先反问/提示 N 轮后给答案，`lib/chat/`）。

### P2

数字人（`lib/media/avatar-providers.ts`，可插拔 provider）｜多端同步补齐（pins/order/tour 挪到 account-scoped KV）｜知识图谱（从课程概念/先备关系抽轻量 concept graph，`lib/learner-model/concept-graph.ts`）。

## 根本差距

1. **状态生命周期不对**：学习者状态只在 runtime session，课程结束即断，无跨课/跨设备账本。
2. **「画像」不是画像**：只有头像/昵称/简介。
3. **「自适应」名字撞车**：真引擎困在 PBL，且不做门控。
4. **闭环缺环**：能打分但不能沉淀错因、不能推下一题、不能复测、无家长/教师面。
5. **产品化证据缺位**：无来访/复用/掌握度提升的可信度量；而竞争点恰在这个闭环及可验证效果。

最小改造顺序：**P0-1 学习者状态 → P0-2 错题库 → P0-3 共享自适应选题 → P0-4 闭环页面**。在这四块落地前，加更多场景类型不构成伴学系统。

## 参考来源（产品侧，实际检索所得）

- 豆包爱学 https://apps.microsoft.com/detail/xpddr3xtq86w30 ；https://m.36kr.com/p/4005247302422401
- 学而思九章 https://agicamp.com/products/jiuzhang ；https://www.qbitai.com/2025/05/280611.html
- 作业帮 https://cn.chinadaily.com.cn/a/202507/21/WS687dfbeda310028a84abef19.html ；https://finance.sina.com.cn/tech/roll/2026-08-17/doc-ininqtnt7125625.shtml
- 有道小P https://ai.youdao.com/new/xiaoP.s
- 讯飞 https://edu.iflytek.com/solution/school/smart-classroom ；https://www.szlhq.gov.cn/gkmlpt/content/12/12725/post_12725999.html
- OpenAI Study Mode https://openai.com/index/chatgpt-study-mode/
- Google LearnLM/Guided Learning https://blog.google/products-and-platforms/products/education/guided-learning/ ；https://blog.google/products-and-platforms/products/education/ai-learning-era-updates-2026/
- Khanmigo https://www.khanmigo.ai/ ；https://blog.khanacademy.org/new-ai-tools-bring-interactive-diagrams-and-targeted-practice-thanks-to-khan-academys-partnership-with-google-org/
- Duolingo Max https://www.investing.com/news/stock-market-news/duolingo-makes-explain-my-answer-feature-free-for-all-users-93CH-4425400
- StudyFetch https://www.studyfetch.com/press/studyfetch-helps-millions-of-students-learn-responsibly-with-ai-in-2025-2
- MagicSchool https://www.magicschool.ai/blog-posts/ai-teaching-tools-updates-2026
- Curipod https://curipod.com/lang/en-US
