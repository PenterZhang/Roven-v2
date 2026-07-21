# Roven 路线图

## Phase 1-3：Runtime 层 ✅ 已完成并冻结

### Code Intelligence（10 个文件）
- [x] Symbol Index（符号索引：function, class, interface, enum, variable, component）
- [x] Reference Index（引用追踪：import, call, read）
- [x] Parser（ts-morph + Vue SFC 支持）
- [x] Symbol Card Builder（L3 摘要卡片，115:1 压缩比）
- [x] Usage Resolver（import 解析 + 路径别名支持）
- [x] Component Registry（本地组件 + 第三方框架识别）
- [x] Agent 路由（智能分流：getSymbolCard / resolveComponent）
- [x] 验证：8/8 场景通过（doctor-dls 项目）

### Git Runtime（4 个文件）
- [x] Commit 索引（git log + numstat）
- [x] Branch 列表
- [x] File History
- [x] Blame（逐行归属）
- [x] Diff（两个提交对比）
- [x] 验证：8/8 场景通过

### 基础设施
- [x] RuntimeManager（注册、路由、生命周期）
- [x] 存储层（~/.roven/projects/<hash>/symbol.db + git.db）
- [x] API 路由（/runtime/query, /runtime/index）

---

## Phase 4：Action Layer ✅ 已完成

### 目标
从"能回答问题"进化到"能修改代码"。

### 架构
```
server/runtime/actions/
├── types.ts          # 类型定义
├── diffEngine.ts     # Diff Engine：生成 unified diff
├── editPlanner.ts    # Edit Planner：生成修改计划
├── editStore.ts      # 编辑历史 SQLite 存储（edit.db）
├── applyEngine.ts    # Apply Engine：执行修改 + 快照 + 回滚
└── index.ts          # ActionManager 统一入口

server/routes/action.ts   → /api/action/* API 路由
```

### 核心链路
```
用户："把 time 改成 currentTime"
  ↓
[CodeRuntime] findSymbol(time) → 定义位置
  ↓
[CodeRuntime] findReferences(time) → 151 处引用
  ↓
[Action: EditPlanner] renameSymbol() → 修改计划
  ↓
[Action: DiffEngine] previewPlan() → diff 预览
  ↓
[Action: ApplyEngine] applyPlan() → 执行修改（含快照）
  ↓
[Action: ApplyEngine] rollbackPlan() → 回滚（如需要）
```

### Phase 4.1：Diff Engine ✅
- [x] 读取文件内容
- [x] 生成 unified diff（使用 diff 库）
- [x] 支持单文件和多文件 diff
- [x] 统计 additions/deletions
- [x] 支持新文件和删除文件

### Phase 4.2：Edit Plan ✅
- [x] 符号重命名计划（rename symbol）— 跨文件
- [x] 文件修改计划（edit file）
- [x] 依赖影响分析（analyzeImpact）
- [x] 安全检查（checkSafety）

### Phase 4.3：Apply Engine ✅
- [x] 执行修改计划（applyPlan）
- [x] 生成 diff 快照（可回滚）
- [x] 回滚修改计划（rollbackPlan）
- [x] 编辑历史存储（edit.db）

### API 端点
- POST /api/action/diff — 生成 diff 预览
- POST /api/action/preview — 从 EditPlan 生成 diff
- POST /api/action/read-files — 读取文件内容
- POST /api/action/rename — 生成重命名计划
- POST /api/action/impact — 分析影响范围
- POST /api/action/check-safety — 安全检查
- POST /api/action/apply — 执行修改
- POST /api/action/rollback — 回滚修改
- GET  /api/action/history — 编辑历史

---

## Phase 4.5：Action Layer v2 ✅ 已完成（架构升级：2026-07-14）

### 目标
从"自动执行"改为"提案 → 预览 → 确认 → 执行"

### 核心设计变更
- 删除：Action 自动执行（executeActionBlock）
- 删除：Action 放到 finally 块
- 新增：Review Gate（用户确认后才执行）
- 新增：Intent Classification（三层验证 + confidence）
- 新增：Rename Engine（ts-morph AST 级别）

### 两条通路
- Route A: Runtime Refactor（不经过 LLM）— rename/move/extract/delete
- Route B: AiEdit（经过 LLM）— 增加缓存/修复 bug/重构逻辑

### IntentClassifier 三段式架构（2026-07-14 升级）

**核心原则：确定性任务不走 LLM，LLM 只处理意图模糊的边界情况**

```
User Input
  ↓
Rule Matcher（高置信 patterns，不查代码）
  ↓ confidence = 1.0
Deterministic Intent → RenameEngine / DeleteEngine（不走 LLM）
  ↓ confidence < 0.95
Entity Resolution（查符号索引）
  ↓
Ambiguous → 返回候选列表
Not Found → AiEdit
  ↓ confidence < 0.5
LLM Confirm / Reasoning
```

**Deterministic Patterns（直接返回 intent）：**
- rename: `把 X 改成 Y`、`把 X 重命名为 Y`、`rename X to Y`、`重命名 X 为 Y`
- delete: `删除 X`、`把 X 删掉`
- lookup: `查看 X`、`哪里调用了 X`
- investigate: `为什么 X 错/不对`

**关键约束：**
- 简单符号修改（rename/delete/format）→ Rule Matcher → confidence = 1.0 → 直接执行
- 需要推理的修改（"把这个函数重构一下"）→ AiEdit → LLM
- 调查类问题（"为什么 X 错了"）→ investigate → ReasoningProtocol

### 状态

#### ✅ 已完成
- [x] types v2（IntentType, ConfidenceResult, FilePatch, PatchPlan）
- [x] IntentClassifier（三段式架构：Rule Matcher → Entity Resolution → LLM）
- [x] RenameEngine（双引擎：ts-morph + Reference Index）
- [x] vueParser（Vue SFC <script> 提取/替换）
- [x] API v2（/api/action/propose）
- [x] Apply + Rollback 后端
- [x] chatStore 清理（移除自动执行）

#### ✅ 已完成（新增）
- [x] 前端 ActionProposal 组件（fix 模式 Diff UI）
- [x] DiffEngine 重写（内容匹配替代行号信任）
- [x] chat.ts rename 直连 RenameEngine（不经过 LLM）
- [x] MEDIUM_RENAME_PATTERNS Bug 修复（支持"X 方法改成 Y"中间有文字）
- [x] DiffEngine 文件搜索（grep 定位错误文件路径）
- [x] DiffEngine markdown 引用清理
- [x] DiffEngine 代码片段提取（BEFORE/AFTER 只展示修改区域）
- [x] 等待动画（"正在等待AI输出" + 跳动的点）

#### 🔲 待做
- [ ] Vue 文件 rename 边界测试
- [ ] 快照持久化（edit.db）
- [ ] Planner 注入变量类型约束（提升 LLM 生成代码质量）
- [ ] 加强 INVESTIGATE_RULES 的 diff 格式引导

### 路线图
```
P0  Intent Classification ✅
P0  Rename Engine (AST) ✅
P0  PatchPlan ✅
P0  Minimal Diff UI 🔲
P1  Apply ✅ + Rollback ✅
P2  AiEdit (Route B)
P3  RuntimeRefactor (Move/Extract/Delete)
P4  Auto Apply
```

---

## Phase 5：Traversal Engine ✅ 已完成

### 目标
从"建议引擎"到"执行引擎"：
- ❌ 之前：Traversal 返回线索，LLM 决定下一步
- ✅ 现在：Traversal 自动展开，LLM 只需总结

### 核心设计原则
1. **Execution Ownership**：Traversal Engine = brain, LLM = narrator
2. **Auto-Expansion**：看到未验证 → 自动读取，不等 LLM 决定
3. **Related Symbols**：从源码中提取相关符号，自动展开

### 架构
```
server/runtime/core/
└── traversal.ts        # Traversal Engine

server/runtime/planner/
└── toolExecutor.ts     # traverse() + traverseWithRelated()
```

### 核心能力
- `getNextHops()` — 返回符号的所有下一跳
- `autoExpand()` — 自动展开依赖链，读取函数体
- `findRelatedSymbols()` — 从源码中提取相关符号
- `readFunctionBody()` — 读取函数实现

### 已验证
- traversalNodes 数据流接通（属性名修复）
- rootPath 设置修复（函数体可读取）
- LLM 能正确消费 traversal 数据（convertBs 源码可见）

### 阶段判断
- ✔ 代码级 tracing（AST / symbol）
- ✔ 函数级读取
- ✔ 调用链 traversal
- ❌ 数据语义层缺失（Data Semantics Layer）

### 状态

#### ✅ 已完成
- [x] TraversalEngine 核心（getNextHops, autoExpand, findRelatedSymbols）
- [x] ToolExecutor 集成（traverse, traverseWithRelated）
- [x] QueryEngine 扩展（findCallees）
- [x] PromptBuilder 渲染 traversalNodes
- [x] Investigation Report 格式优化（markdown, 无置信度）

#### 🔲 待做
- [ ] 修复 traversalNodes 渲染问题（当前没有显示在 Prompt 里）
- [ ] 优化 IntentClassifier 实体提取（减少噪音）
- [ ] 增加 token 预算动态调整

### 详细进度
见 `state/traversal-engine-progress.md`

---

## Phase 5.5：Semantic Contract Reconstruction Layer ✅ 已实现（已冻结）

### 目标
从"代码理解"升级到"数据语义推断"：
- ❌ 之前：知道 convertBs(unit, value) 的代码逻辑
- ✅ 现在：追踪 report.tir.high_value 的完整 unit 生命周期

### 问题本质
- TypeScript 类型只能解决 shape（结构），不能解决 meaning（语义）
- 当前 bug 是 100% semantics problem，不是 code problem
- 问题是："这个数字在现实世界是什么意思？"

### 三个子层

**🟡 1. Structural Schema（已有）**
```
tir.high_value: number
来源：TS / API / DTO
```

**🟠 2. Contract Schema（已实现）**
```
tir.high_value:
  unit: unknown
  source: backend contract
  mapping: bs_unit?
```

**🔴 3. Semantic Schema（核心）**
```
250 → mg/dL
14.2 → mmol/L
```

### 核心能力（必须能回答的问题）

1. **这个字段是什么单位？**
   `tir.high_value → mmol/L or mg/dL?`

2. **单位从哪里来？**
   `API? DTO? frontend? config?`

3. **是否被转换过？**
   `convertBs applied? once or twice?`

4. **是否存在隐式默认单位？**
   `backend default assumption?`

### 工程目标：Unit Provenance Graph

```
report.tir.high_value
  ↓
API response
  ↓
backend service
  ↓
DB column
  ↓
unit = mg/dL (explicit or implicit)
```

### 阶段判断标准
- 如果问题是 `function怎么调用错了` → traversal（已解决）
- 如果问题是 `数值对不对` → semantics（已解决）

### 实现内容

1. **TraversalEngine.traceFieldSemantics()** — 追踪字段的语义生命周期
2. **ToolExecutor.traceFieldSemantics()** — 暴露语义追踪能力
3. **Chat Route 集成** — investigate 意图自动调用语义追踪
4. **PromptBuilder 渲染** — 渲染语义追踪结果到 prompt

### 状态
- ✅ 已实现
- ✅ 已验证
- 🔒 已冻结（2026-06-30）— 系统从"研究系统"回归"调试工具"

---

## Phase 7：Media Generation Pipeline ✅ 已完成并冻结（2026-07-13）

### 目标
图片/视频生成后保存到本地，数据库持久化，UI 从本地路径加载。

### 问题
- 之前：视频轮询用错字段 `remixed_from_video_id`（应为 `url`），视频 API 缺 `width`/`height` 导致 fetch failed
- 之前：图片/视频保存到 `media` 文件夹而非 `files/images|videos`，UI 引用线上 URL，刷新后消失

### 架构

**存储路径**
```
~/.roven/files/images/  — 图片
~/.roven/files/videos/  — 视频
```

**API**
```
POST /api/media/save   — 保存 base64 或下载远程 URL 到本地
GET  /api/media/file   — 读取本地文件（安全检查：只允许 ~/.roven/files/）
```

**前端**
```
generateMedia() → /api/chat/generate
  ↓
结果：{ url: "https://..." }
  ↓
saveMediaToServer({ url })  — 下载到 ~/.roven/files/images|videos/
  ↓
getMediaUrl(localPath)      — 生成 /api/media/file?path=...
  ↓
conversationApi.updateMessage() — 持久化到数据库
  ↓
Markdown: ![generated](/api/media/file?path=...)
```

**视频参数约束（Agnes API）**
| 参数 | 约束 |
|------|------|
| `width`/`height` | 必填像素值（1080p→1920×1080, 2k→2048×1080, 4k→3840×2160） |
| `num_frames` | ≤441，且满足 `8n+1`（前端从 duration×frameRate 计算后对齐） |
| `frame_rate` | 24 / 30 / 60 fps（用户可选） |
| 轮询 URL 字段 | `pollData.url`（不是 `remixed_from_video_id`） |

### 已验证
- [x] 图片生成 → 下载到本地 → 数据库持久化 → 刷新页面保留
- [x] 视频生成 → 下载到本地 → 数据库持久化 → 刷新页面保留
- [x] frameRate 三档（24/30/60fps）UI 可选
- [x] num_frames 正确对齐 8n+1 规则
- [x] 视频 width/height 必填，不再 fetch failed

---

## Phase 5：Planner 层（Investigate 引擎）✅ 实际已全部实现

### 实际文件清单（17 个文件）

| 文件 | 行数 | 状态 | 职责 |
|------|------|------|------|
| `reasoningProtocol.ts` | 473 | ✅ | 流式推理协议：Question Plan → Evidence Formatter → 单次 LLM 调用 |
| `evidenceFormatter.ts` | 530 | ✅ | formatContext（核心）：D*/S*/I* 编号、gap 构建、core extraction |
| `semanticKernel.ts` | 427 | ✅ | extractSemanticFromBlackBox（黑盒提取）+ extractCoreCodeFromFunctionBody |
| `types.ts` | 534 | ✅ | 完整类型系统：VariableKnowledge, EvidenceFlowNode, EvidenceGap, Contract, ConvergenceResult... |
| `promptBuilder.ts` | 406 | ✅ | token budget 选择器，按优先级裁剪 sections |
| `toolExecutor.ts` | 383 | ✅ | trace/lookup/traverse/fallbackToRg |
| `gapResolver.ts` | 304 | ✅ | resolveGaps：OPEN/CLOSED/IRRELEVANT 判定 |
| `streamingValidator.ts` | 303 | ✅ | 流式输出校验（FACTS/ROOT CAUSE/FIX sections） |
| `evidenceMerger.ts` | 293 | ✅ | MergedEvidence 图构建（节点/边/黑盒报告） |
| `questionPlanner.ts` | 280 | ✅ | plan()：coreQuestion + informationLayers + subtasks |
| `convergenceEngine.ts` | 273 | ✅ | 竞争因果候选生成（strong/medium/weak） |
| `evidenceValidator.ts` | 254 | ✅ | 静态校验（UNKNOWN 屏障、DISPLAY 反推检测） |
| `contractExtractor.ts` | 221 | ✅ | extractContractGap：FunctionSemantic → EvidenceGap[] |
| `streamingParser.ts` | 162 | ✅ | StreamingSectionParser：流式 section 边界检测 |
| `metadataDetector.ts` | 101 | ✅ | 项目元数据检测（Framework/UI/State/Build） |
| `contextBuilder.ts` | 97 | ✅ | ToolResult[] → Context 结构化组装 |
| `index.ts` | 30 | ✅ | 导出入口 |

### 核心链路（已验证）

```
用户消息 → QuestionPlanner.plan() → QuestionPlan
                                    ↓
ToolExecutor.trace(entity) → VariableKnowledge[]
                                    ↓
EvidenceFormatter.formatContext() → FormattedContext
  ├── questionPlan 渲染
  ├── D*/S*/I* 编号链
  ├── buildGaps() → EvidenceGap[]
  ├── extractBlackboxSemantics() → FunctionSemantic[]
  ├── extractContractGaps() → EvidenceGap[]（带 contract）
  └── extractCoreCodeFromTransforms() → CoreExtraction[]
                                    ↓
GapResolver.resolveGaps() → OPEN/CLOSED/IRRELEVANT
                                    ↓
ReasoningProtocol.runStreaming() → 单次 LLM 调用
  ├── SINGLE_SHOT_PROMPT（带 Reasoning Boundary 约束）
  ├── 流式 token 输出
  └── 解析 ROOT CAUSE + FIX
```

### 关键设计（已实现）

1. **EvidenceConfidence 三级体系**
   - D*（confirmed）→ 可作根因证据
   - S*（strong-inference）→ 辅助理解，禁止作根因
   - I*（weak-inference）→ UI反推后端，禁止作根因

2. **Contract Layer**（semanticKernel.ts + contractExtractor.ts）
   - 黑盒函数 → 结构化 contract（描述未知，不预设领域）
   - behavior.operations.type ∈ {unknown-transform, unknown-mapping, unknown}
   - Gap Resolver 只用 resolvedFacts 闭合，不用 roleCandidate

3. **Gap Resolver**（gapResolver.ts）
   - CLOSED = critical needVerify 全 resolved + 因果路径完整
   - IRRELEVANT = 不在因果路径上
   - OPEN = 在因果路径上且有未解决 critical 项

4. **Reasoning Boundary**（reasoningProtocol.ts SINGLE_SHOT_PROMPT）
   - 没有 D* 证据支撑的前提必须保持为 Unknown 或 Conditional
   - 不能把 UI 展示文本反推成代码层真实取值
   - 证据不足时输出"证据不足"和 G* 缺口

### 文档 vs 代码差异

roadmap.md 写"Phase 5.7 待验证"，但代码**已全部实现并集成**：
- questionPlanner.ts ✅
- contractExtractor.ts ✅
- gapResolver.ts ✅
- semanticKernel.ts ✅
- convergenceEngine.ts ✅
- evidenceMerger.ts ✅
- streamingValidator.ts ✅
- streamingParser.ts ✅

### 🔲 Planner 层剩余工作

1. **V3 Quick Wins A1/A2** — A1（Semantic Kernel Cache）✅ 已完成，A2（Reasoning Boundary）✅ 已完成
2. **Phase B1** — 提取对象 Bug 修复（抽到 toFixed 而非 convertBs）
3. **Phase B2** — Semantic Compression 格式升级
4. **Phase C1** — VariableKnowledge 增加 ContractFlow
5. **Phase D1** — Gap Resolver 架构演进（选项 A/B）
6. **Phase D2** — 全局 Semantic Kernel Cache

---

## Phase 5.5：Action Layer v2 ✅ 实际完成

### 实际文件（6 个文件）

| 文件 | 行数 | 状态 | 职责 |
|------|------|------|------|
| `diffEngine.ts` | 604 | ✅ | unified diff 生成 + applyEditsToFile + snippet 提取 |
| `intentClassifier.ts` | 380 | ✅ | 三层验证 + confidence（lookup/investigate/rename/ambiguous） |
| `renameEngine.ts` | 279 | ✅ | AST 级重命名（ts-morph） |
| `types.ts` | 157 | ✅ | PatchPlan/FilePatch/IntentType/RiskLevel |
| `vueParser.ts` | 62 | ✅ | Vue SFC `<script>` 提取/替换 |
| `index.ts` | 70 | ✅ | ActionManager 入口 |

### 实际 API（server/routes/action.ts，7 个端点）

| 端点 | 状态 | 职责 |
|------|------|------|
| `POST /api/action/propose` | ✅ | classify + rename 合并 |
| `POST /api/action/select-symbol` | ✅ | 歧义选择后执行 rename |
| `POST /api/action/apply` | ✅ | 执行修改（内存快照） |
| `POST /api/action/rollback` | ✅ | 回滚修改 |
| `POST /api/action/diff` | ✅ | diff 预览 snippet |
| `POST /api/action/apply-patches` | ✅ | 直接应用代码编辑（investigate diff 提案用） |
| `POST /api/action/rollback-patches` | ✅ | 撤销 patches |

### 文档 vs 代码差异

roadmap.md 写的是旧版 9 端点（diff/preview/read-files/rename/impact/check-safety/apply/rollback/history），实际已精简为 7 端点。editPlanner.ts 和 editStore.ts（SQLite）未实现，快照存内存。

### 🔲 Action Layer v2 剩余工作

1. **Vue rename 边界测试** — vueParser 处理 `<script>` 块
2. **edit.db 快照持久化** — 当前存内存，重启丢失
3. **前端 ActionProposal 组件** — Diff UI 对接（roadmap 写已做，需验证）

---

## Phase 5：Refactor Engine

### 目标
扩展 Refactor Pipeline

### 能力
- [x] Rename Symbol（AST 级别，已实现）
- [ ] Extract Function（提取函数）
- [ ] Move File（移动文件 + 更新引用）
- [ ] Delete Symbol（安全删除 + 清理引用）

---

## Phase 6：Knowledge 独立化

### 目标
将 Knowledge 层从 runtimes/ 中拆分出来。

### 结构
```
server/runtime/knowledge/
├── symbolCardBuilder.ts    # 从 runtimes/code/ 迁入
├── moduleCardBuilder.ts    # 新增：模块级摘要
└── projectCardBuilder.ts   # 新增：项目级摘要
```

---

## 长期愿景

Roven 的核心壁垒：
- Runtime 层：产生知识（Code + Git）
- Knowledge 层：压缩知识给模型读
- Action 层：消费知识、产出变更

模型可以随时换，但这套 Runtime → Knowledge → Action 管道无法复制。
