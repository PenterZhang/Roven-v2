# Roven 开发记录

## 2026-06-24

### Bug 修复：停止对话后消息全部清除
- **问题**：点击停止按钮后，整个会话内容被清空
- **原因**：`stopConversation` 在取消请求后，错误地将 `messages: []` 清空了所有消息，同时调用后端 `clearMessages` 删除数据库中所有消息
- **修复**：`stopConversation` 只负责 `abortController.abort()`，清理逻辑交给 `sendMessage` 的 `AbortError` catch 和 finally 块处理
- **文件**：`src/stores/chatStore.ts:331`

### Bug 修复：会话列表排序不对
- **问题**：发送消息后，当前会话不会跳到列表顶部
- **原因**：`sendMessage` 更新了 `updatedAt` 但没有重新排序 conversations 数组
- **修复**：在 `set` 调用后加 `.sort((a, b) => b.updatedAt - a.updatedAt)`
- **文件**：`src/stores/chatStore.ts:188`

### 数据库路径迁移
- **变更**：数据库从项目内 `data/roven.db` 迁移到 `~/.roven/data/roven.db`
- **原因**：运行时数据不应放在开发目录内，统一管理到用户主目录
- **实现**：使用 `os.homedir()` + `.roven/data/`，首次启动自动迁移旧数据（含 WAL 文件）
- **文件**：`server/db.ts`

### 架构讨论：Code Intelligence Engine (CIE)
- 确立了 Roven 的 Runtime 架构方向
- Runtime = 领域服务（非工具函数）
- 统一接口：`initialize / index / search / execute / subscribe`
- 待实现的第一步：基于「选择文件夹」入口构建 CIE

### Runtime 骨架搭建
- 创建 `server/runtime/` 目录，建立可扩展的 Runtime 体系
- **文件结构**：
  ```
  server/runtime/
  ├── index.ts                    # 入口，导出全局 RuntimeManager
  ├── types.ts                    # 统一类型定义
  ├── RuntimeManager.ts           # Runtime 管理器
  ├── storage/                    # 存储层
  │   ├── workspace.ts            # ~/.roven/ 目录管理
  │   └── projectStore.ts         # 每个项目的 symbol.db + graph.db
  └── runtimes/
      ├── code/                   # Code Runtime
      │   ├── types.ts            # Symbol / Reference / CallEdge 类型
      │   ├── scanner.ts          # 文件发现
      │   ├── parser.ts           # ts-morph AST 解析（不存储 AST）
      │   ├── symbolIndexer.ts    # Symbol + Reference 提取与写入
      │   ├── queryEngine.ts      # 查询引擎
      │   └── index.ts            # CodeRuntime 主类
      └── git/                    # Git Runtime（预留）
          └── index.ts
  ```
- **核心设计**：
  - Runtime 统一接口：`name / status / getCapabilities / initialize / index / search / execute / subscribe / destroy`
  - RuntimeManager 负责注册和路由
  - **存储架构**：Runtime Workspace + SQLite 混合模式
    - 项目目录是真相，`~/.roven` 只是缓存，删除后可 100% 重建
    - 每个项目独立目录：`~/.roven/projects/<hash>/`
  - **CodeRuntime 内部管道**：Scanner → Parser → SymbolIndexer → QueryEngine
    - v0.1 只做 Symbol + Reference，不做 CallGraph
    - AST 不存储，只作为中间产物，提取完立即丢弃
    - 技术选型：ts-morph（底层是 TypeScript Compiler API）
  - 每个 Runtime 通过 `getCapabilities()` 声明自己的能力，供 Planner 路由决策
- **下一步**：实现 CodeRuntime 的 AST 解析和 Symbol 索引

### Bug 修复：发送消息后输入框不清空
- **问题**：发送消息后输入框文字没有被清空
- **原因**：`handleSend` 用 `updateInputText('')` 清空输入框，但这走的是 500ms 防抖保存。当 `sendMessage` 创建新会话切换 `currentId` 时，`useEffect` 触发 `loadDraft` 从后端拉到旧草稿，输入框又被填回去
- **修复**：在 `draftStore` 新增 `saveDraftImmediate()` 方法（取消防抖直接写后端），`handleSend` 中在 `sendMessage` 前 `await saveDraftImmediate()`
- **文件**：`src/stores/draftStore.ts`, `src/components/MessageInput/MessageInput.tsx`

### Bug 修复：Reference Index 引用关系索引不完整
- **问题**：`time` 变量有 33 个文件在用，但索引只查出 3-4 个
- **根因**（三个叠加）：
  1. `parser.ts` 的 `extractReferences` 只提取 import 和函数调用，普通变量读取没捕获
  2. `symbolIndexer.ts` 的引用解析用 `for...break` 匹配第一个同名符号就停，所有引用全链到一个符号上
  3. `chat.ts` 的 `buildCodeContext` 有 `wantsRefs` 关键词正则判断，不含"引用/调用"等词就不查引用
- **修复**：
  - `parser.ts`：新增属性访问（`obj.property`）和变量读取（Identifier）引用提取
  - `symbolIndexer.ts`：优先匹配同文件定义的符号，其次匹配其他文件
  - `chat.ts`：去掉 `wantsRefs` 正则，始终查引用；合并所有同名符号的引用并全局去重
- **文件**：`server/runtime/runtimes/code/parser.ts`, `server/runtime/runtimes/code/symbolIndexer.ts`, `server/routes/chat.ts`

### Bug 修复：重复索引导致数据翻倍
- **问题**：每次重新索引不清旧数据，`time` 符号被插入 5 次
- **原因**：`ProjectStore` 用 `CREATE TABLE IF NOT EXISTS`，`index()` 每次新建 `ProjectStore` 但不清理
- **修复**：`ProjectStore` 新增 `clearAll()` 方法，`CodeRuntime.index()` 开头调用
- **文件**：`server/runtime/storage/projectStore.ts`, `server/runtime/runtimes/code/index.ts`

### Git Runtime 实现
- **定位**：增强层，为代码实体提供"演化理解"维度（谁改的/为什么改/什么时候变复杂的）
- **架构**：Scanner → Store → QueryEngine → Runtime，遵循现有 Runtime 模式
- **文件结构**：
  ```
  server/runtime/runtimes/git/
  ├── gitStore.ts       # SQLite 存储（git.db）
  ├── gitScanner.ts     # git CLI 数据提取（不依赖第三方库）
  ├── queryEngine.ts    # 查询门面
  └── index.ts          # GitRuntime 主类
  ```
- **数据模型**（`~/.roven/projects/<hash>/git.db`）：
  - `commits`：hash, short_hash, author, email, date, message
  - `branches`：name, is_current, is_remote, head_hash
  - `file_changes`：commit_hash, file_path, change_type, additions, deletions
- **支持的查询**：
  - `log`：提交历史（可按文件过滤）
  - `findCommit`：查单个提交
  - `branch`：分支列表
  - `fileHistory`：文件修改历史
  - `blame`：逐行归属（实时查询 git blame）
  - `diff`：两个提交之间的变更概要
- **路由集成**：
  - `/api/runtime/index` 同时触发 Code + Git 索引
  - `/api/runtime/git/query` POST 查询 Git 数据
  - `/api/runtime/status` 返回 Code + Git 双状态
- **Chat 集成**：用户消息包含 git 关键词（谁改/什么时候/blame/commit/提交/变更/引入）时，自动查询相关文件的 git 历史注入 LLM 上下文
- **文件**：`server/runtime/runtimes/git/*`, `server/routes/runtime.ts`, `server/routes/chat.ts`, `server/runtime/index.ts`

### 引用索引修复与 Context Builder 设计反思
- **修复的问题**：引用索引只返回同文件 read、跨文件引用丢失、输出被截断
- **最终实现**：统计 + 分类预览 + 跨文件优先 + 同文件 read 压缩
- **遗留的设计问题**（待重新规划）：
  - `buildCodeContext` 的 system prompt 在引导 LLM 做"分析推断"而不是"陈述事实"
  - LLM 会把索引事实（在哪用）和业务推断（用于图表绘制）混为一谈
  - 需要区分两种模式：
    - **索引模式**：纯事实（定义位置、引用数、文件列表、读写统计、import 关系）
    - **分析模式**：索引事实 + LLM 推断（业务用途、架构角色、数据流）
  - 输出应明确标记 FACTUAL DATA vs Analysis，让 Agent 知道哪些能 100% 相信
  - 参考 ChatGPT 建议：统计信息 → 分类预览 → 按需展开（三层结构）
  - **下一步**：重新设计 Context Builder 的输出格式和 prompt 策略

---

## 2026-06-25

### Code Intelligence 模块完成

**Phase 1-3 全部完成并冻结（14 个文件）**

#### 新增功能

1. **Symbol Card Builder**（L3 摘要卡片）
   - 输出 100~300 token 的压缩知识卡片
   - 压缩比 115:1（对比原始引用数据）
   - 包含：name, kind, definition, refs, consumers, risk, definitions

2. **Usage Resolver**（使用解析器）
   - 文件 + 符号名 → import 来源 → 定义文件 → Symbol Card
   - 支持相对路径和路径别名（@/, _js/, _c/）

3. **Component Registry**（组件注册表）
   - 三层解析：本地组件 → 第三方框架 → Element UI 前缀规则
   - 自动从 package.json 检测框架（element-ui, @wangeditor 等）

4. **Vue 组件名提取**
   - Parser 从 .vue 文件名提取组件名作为 component 符号
   - 解决了 94/95 Vue 组件不在索引中的问题

5. **Agent 路由重写**（buildCodeContext v2）
   - 智能分流：el-* → resolveComponent，符号 → getSymbolCard
   - Token 效率：~50/symbol（旧版 ~5000/symbol）

#### Git Runtime 完成
- 4 个文件，8 个查询类型全部验证通过
- 已接入系统（routes/runtime.ts + routes/chat.ts）

#### 验证结果（doctor-dls 项目）
- Symbol Index: 669 符号, 2979 引用, 81 Vue 组件
- Agent 路由: 8/8 场景通过
- Git Runtime: 8/8 场景通过

#### 冻结
- 14 个文件标记为 FROZEN，禁止修改
- CLAUDE.md + memory 系统记录冻结状态

### 下一阶段：Action Layer

**Phase 4：Action Layer**（当前）
- 建 server/runtime/actions/ 目录
- Diff Engine → Edit Plan → Apply Engine

**Phase 5：Refactor Engine**
- Rename Symbol, Extract Function, Move File, Delete Symbol

**Phase 6：Knowledge 独立化**
- 从 runtimes/code/ 拆出 knowledge/ 目录

---

### Phase 4：Action Layer 完成

**Phase 4 全部完成（6 个文件）**

#### 新增文件

1. **server/runtime/actions/types.ts**
   - FileChange, DiffResult, EditPlan, EditSnapshot, ImpactAnalysis, SafetyCheck

2. **server/runtime/actions/diffEngine.ts**
   - readFile — 读取文件内容
   - diffFile — 生成单文件 unified diff
   - diffFiles — 多文件 diff
   - previewPlan — 从 EditPlan 生成 diff 预览
   - summarize — diff 统计摘要

3. **server/runtime/actions/editPlanner.ts**
   - renameSymbol — 符号重命名计划（跨文件，基于 Code Intelligence 索引）
   - editFile — 文件修改计划
   - analyzeImpact — 依赖影响分析
   - checkSafety — 安全检查

4. **server/runtime/actions/editStore.ts**
   - SQLite 存储（edit.db）：edit_plans + edit_snapshots 表
   - 保存/查询/更新计划和快照

5. **server/runtime/actions/applyEngine.ts**
   - applyPlan — 执行修改（保存快照 → 写入文件）
   - rollbackPlan — 回滚修改（从快照恢复）
   - previewPlan — 预览修改

6. **server/runtime/actions/index.ts**
   - ActionManager 统一入口

#### API 路由

- **server/routes/action.ts** — /api/action/*
  - POST /diff — 生成 diff 预览
  - POST /preview — 从 EditPlan 生成 diff
  - POST /read-files — 读取文件内容
  - POST /rename — 生成重命名计划
  - POST /impact — 分析影响范围
  - POST /check-safety — 安全检查
  - POST /apply — 执行修改
  - POST /rollback — 回滚修改
  - GET /history — 编辑历史

#### 依赖

- 安装 `diff` + `@types/diff` — unified diff 生成

#### 集成

- server/index.ts — 注册 /api/action 路由
- server/routes/runtime.ts — 共享 CodeRuntime 给 action.ts

#### 验证

- TypeScript 编译通过
- Diff Engine 功能测试通过（单文件修改、新文件、删除文件、多文件摘要）

---

### Action Layer v2 重构（进行中）

**核心设计变更**：从"自动执行"改为"提案 → 预览 → 确认 → 执行"

#### 设计讨论（6 轮）

1. **Review Gate 缺失** — Action 在 finally 块自动执行，用户无法确认
2. **两条通路** — Route A: Runtime Refactor（不经过 LLM）, Route B: AiEdit（经过 LLM）
3. **Action Classification** — 三层验证（关键词 + Entity Resolution + 目标验证）+ confidence 评分
4. **PatchPlan 统一结构** — Runtime 和 LLM 都输出同一个 PatchPlan
5. **Rename 必须 AST 级别** — ts-morph rename，不使用文本替换
6. **Reference Index 不参与执行** — 只用于风险评估，ts-morph 自己计算引用

#### 已完成

1. **types.ts v2** — IntentType, ConfidenceResult, FilePatch, PatchPlan, EditSnapshot
2. **intentClassifier.ts** — 三层验证 + confidence 评分
3. **renameEngine.ts** — 双引擎策略：
   - 定义文件：ts-morph AST rename（精确）
   - 引用文件：Reference Index + 精确替换（高效）
4. **vueParser.ts** — Vue SFC `<script>` 块提取和替换
5. **API 路由 v2** — POST /api/action/propose（合并 classify + rename）
6. **前端 api.ts** — actionApi.propose, apply, rollback, diff
7. **chatStore.ts** — 移除旧的 executeActionBlock 自动执行逻辑

#### 验证结果

- Intent Classification: ✅ "把 time 改成 currentTime" → Rename, confidence 0.8
- Rename Engine (.js): ✅ Cache.js: time → currentTime
- Rename Engine (.vue): ✅ 37 文件, 132 refs, 包含 Vue SFC
- Apply + Rollback: ✅ 写入 + 恢复

#### 当前状态

- **后端**: 完整可用（propose → apply → rollback）
- **前端**: Diff UI 组件尚未实现（ActionProposal）
- **已知限制**: Vue 文件的列级精确替换可能有边界情况

#### 下一步

- P0: 前端 ActionProposal 组件（最简 Diff UI）
- P0: 测试 Vue 文件 rename 的边界情况
- P1: Apply + Rollback 完善（快照持久化）
- P2: AiEdit（Route B：LLM patch）

---

## 2026-06-29

### 架构复盘：Investigate 意图回答质量

#### 问题现象

模型回答不够具体，没有引用 `App.vue:194` 这样的具体行号。模型看到的是 "5 assignments" 的摘要，而不是实际代码。

#### 根因分析（三个层面）

**① 索引失效策略不完整**
- 文件修改后，Parser、SQLite、Cache 没有完整刷新
- 数据库行号与源码不一致（如数据库记录 195 行，实际在 311 行）
- 增量索引的 hash 比较通过，但行号已过期
- 需要完善：文件变化检测 → Parser 重建 → SQLite 覆盖 → Cache 刷新 → Symbol 重新定位

**② Runtime Evidence Builder 缺失**
- Runtime 能查到 Definition、Assignment、Usage，但不会组织"关键证据"
- 模型需要的是 Evidence Chain：Source → Transform → Consumer
- 例如：`report.user_info.bs_unit` → `isDefaultUnit` → `convertBs()` → `bloodSugarRanges.high` → Template
- 需要增加：Evidence 排序、代表性代码片段、数据流链

**③ PromptBuilder 越权**
- PromptBuilder 写了 Observation、Possible Cause、Suggest 等推理内容
- 这替模型做了分析，导致模型回答模板化、啰嗦
- 正确架构：Runtime 查事实 → PromptBuilder 组织事实 → LLM 分析事实

#### 职责边界（架构原则）

- **Runtime**：只负责查事实（Definition、Assignment、Call、Code）
- **PromptBuilder**：只负责组织事实，不做任何分析
- **LLM**：负责分析事实、形成结论
- **Roven**：负责把 Runtime 能查到的事实尽可能做全

#### 下一步

- P0: 修复索引失效策略（确保行号准确）
- P0: 实现 Evidence Builder（排序 + 代码片段 + 数据流链）
- P1: 清理 PromptBuilder 中的推理内容

#### 已完成（2026-06-29 晚）

**① 索引失效策略** ✅
- 根因：Parser 解析 Vue SFC 时，提取 `<script>` 内容后行号是相对于 script 块的，不是整个文件
- 修复：在 `parser.ts` 中计算 `<script>` 标签前的行数作为偏移，所有 `getStartLineNumber()` 调用都加上 `lineOffset`
- 影响：所有 Vue 文件的符号行号将正确反映在原文件中的位置

**② Evidence Builder** ✅
- 当前 `buildVariableKnowledge` 已经在组织证据链：origin → primaryAssignment → primaryReads
- 每个节点都包含 `file:line` 和代码片段
- 行号修复后，`readSnippet` 将读取正确的代码行

**③ PromptBuilder 不越权** ✅
- `buildVariableKnowledgeSections` 只组织事实，不写分析
- `INVESTIGATE_RULES` 已简化为纯规则，不替模型思考

---

### PromptBuilder 性能优化与 UI 修复（2026-06-29 深夜）

#### 问题 1：模型回答没有引用证据

**根因分析**
- VariableKnowledge 的 Key Facts section 有 468 tokens
- MAX_CONTEXT_TOKENS 只有 400 tokens
- 该 section 被标记为 `trimmable=false`，导致完全被跳过
- 模型看到的只是 Project Metadata 和 "其他引用: 9 处"

**解决方案**
- 实现按 Intent 分配 budget 的方案
- investigate 意图分配 1200 tokens，其他意图保持原有预算
- VariableKnowledge 的 Key Facts 标记为可裁剪

**修改文件**
- `server/runtime/planner/promptBuilder.ts`：添加 INTENT_BUDGETS，修改 build 方法支持 intent 参数
- `server/routes/chat.ts`：传递 intent 参数给 PromptBuilder

#### 问题 2：回复速度慢（2min50s）

**根因分析**
- 对话历史太长，发送了所有历史消息给 Ollama
- 之前的英文回答大约 2000-3000 字符，中文回答也有 1000-2000 字符
- Prefill 非常慢

**解决方案**
- 限制历史长度：最多保留最近 6 条消息（3 轮对话）
- 最多 4000 字符，超出时自动移除最旧的消息

**修改文件**
- `src/stores/chatStore.ts`：添加历史截断逻辑

#### 问题 3：删除 .roven 后模型配置丢失

**根因分析**
- 删除 .roven 目录后，config.json 也被删除
- localModel 变成空字符串，使用了默认值 gemma4:26b

**解决方案**
- 启动时自动从 Ollama 获取本地模型列表
- 如果 localModel 为空，自动设置为第一个模型
- 如果 config 为空，使用默认配置

**修改文件**
- `src/stores/modelStore.ts`：修改 fetchLocalModels 和 loadAll 方法

#### 问题 4：设置页面 UI 问题

**问题描述**
- "Provider" 命名不直观
- 添加供应商和添加模型逻辑混乱
- 不能切换到线上模型配置页面

**解决方案**
- "Provider" 改为 "供应商"
- 添加供应商：只需要供应商名称、API Base URL、API Key
- 添加模型：选择供应商 + 填写模型名称 + 配置不同能力（chat、images、videos）
- 任何时候都能切换到线上模型配置页面

**修改文件**
- `src/components/SettingsPanel/SettingsPanel.tsx`：重命名 Provider 为供应商，修改表单逻辑
- `src/components/SettingsPanel/SettingsPanel.module.scss`：添加供应商卡片间距

#### 问题 5：UI 细节修复

**问题描述**
- 选中文字颜色不明显
- 复制按钮位置不对
- 用户消息和 Roven 消息布局不对称

**解决方案**
- 修改全局 ::selection 样式，使用白色半透明背景
- 复制按钮放到 content 底部
- 用户消息和 Roven 消息布局对称

**修改文件**
- `src/index.scss`：修改 ::selection 样式
- `src/components/MessageBubble/MessageBubble.tsx`：添加复制按钮
- `src/components/MessageBubble/MessageBubble.module.scss`：修改复制按钮样式和布局

---

## 2026-06-30

### Traversal Engine：从"建议引擎"到"执行引擎"

#### 设计目标

让 Roven 的 Investigation Report 从"写出来的"变成"跑出来的"：
- ❌ 之前：Traversal 返回线索，LLM 决定下一步
- ✅ 现在：Traversal 自动展开，LLM 只需总结

#### 核心设计原则

1. **Execution Ownership**：Traversal Engine = brain, LLM = narrator
2. **Auto-Expansion**：看到未验证 → 自动读取，不等 LLM 决定
3. **Related Symbols**：从源码中提取相关符号，自动展开

#### 已完成

1. **TraversalEngine** (`server/runtime/core/traversal.ts`)
   - `getNextHops()` — 返回符号的所有下一跳
   - `autoExpand()` — 自动展开依赖链，读取函数体
   - `findRelatedSymbols()` — 从源码中提取相关符号
   - `readFunctionBody()` — 读取函数实现

2. **ToolExecutor** (`server/runtime/planner/toolExecutor.ts`)
   - `traverse()` — 标准路径展开
   - `traverseWithRelated()` — 带相关符号的路径展开

3. **QueryEngine** (`server/runtime/runtimes/code/queryEngine.ts`)
   - 添加了 `findCallees()` 方法

4. **PromptBuilder** (`server/runtime/planner/promptBuilder.ts`)
   - INVESTIGATE_RULES 改为 markdown 格式
   - 删除了 Confidence 百分比
   - 增加了 token 预算（1200 → 3000）
   - 添加了 traversalNodes 渲染逻辑

5. **Investigation Report 格式优化**
   - 删除 ASCII 边框，改用 markdown
   - 删除"置信度"，改为"状态：未验证"
   - Root Cause 改为 Conclusion，默认"（未达成）"
   - 强制区分 Evidence / Unknown / Hypothesis

#### Bug 修复：traversalNodes 未渲染到 Prompt

**问题**：traverseWithRelated 找到了 `convertBs` 并展开（返回 1 node），但 PromptBuilder 的 sections 里没有 traversal 部分。

**根因**：`chat.ts:378` 设置属性名为 `traversal`，但 `promptBuilder.ts:267` 读取的是 `traversalNodes`。属性名不匹配导致数据流断裂。

**修复**：`server/routes/chat.ts`
1. 统一属性名为 `traversalNodes`
2. 修复多实体时 traversal 节点关联：使用 `traversalByEntity` Map 按实体名关联 traversal 数据到对应的 knowledge 对象

**验证**：重启服务器后，日志应显示 `traversalNodes=X`（不是 `null`）

#### Bug 修复：TraversalEngine rootPath 未设置

**问题**：LLM 报告"无法确定 convertBs 函数的具体实现"，但 traversal 数据应该包含它。

**根因**：`ToolExecutor.getTraversal()` 创建 TraversalEngine 时没有设置 rootPath，导致 `readFunctionBody()` 无法读取文件，返回 `undefined`。

**修复**：`server/runtime/planner/toolExecutor.ts`
1. `getTraversal()` 创建 TraversalEngine 后设置 rootPath
2. `setRootPath()` 同步更新 TraversalEngine 的 rootPath

**验证**：重启服务器后，traversal nodes 应包含函数体代码

#### 阶段校准：从 Code Understanding 到 Data Semantics

**当前系统能力**：
- ✔ 代码级 tracing（AST / symbol）
- ✔ 函数级读取（已解决 convertBs）
- ✔ 调用链 traversal（已跑通）

**暴露的真实问题**：
- ❌ 数据语义层缺失（Data Semantics Layer）
- ❌ TypeScript 类型只能解决 shape，不能解决 meaning
- ❌ 缺少 backend contract layer（数据单位契约）

**关键判断**：
- 当前 bug 是 100% semantics problem，不是 code problem
- 问题是："这个数字在现实世界是什么意思？"
- 不是："function 怎么调用错了"

**阶段判断标准**：
- 如果问题是 `function怎么调用错了` → traversal
- 如果问题是 `数值对不对` → semantics

**结论**：
- 不做 TS interface traversal（方向错误）
- 记录 gap：需要 Semantic Contract Reconstruction Layer
- 下一阶段：从 code understanding 升级到 data meaning inference

**Phase 5.5 定义**：
- 名称：Semantic Contract Reconstruction Layer
- 核心：Unit Provenance Graph（追踪字段的完整 unit 生命周期）
- 三个子层：Structural Schema → Contract Schema → Semantic Schema
- 下一步：追踪一个字段的完整 unit 生命周期（从 API → convertBs → UI）

#### Phase 5.5.1：tir.high_value 单字段语义 Trace

**目标**：用一个字段，把"单位从产生 → 传递 → 转换 → 消失"的全链路跑通

**字段**：`report.tir.high_value`

**Trace 结果**：

① **Source**
```
report.tir.high_value
- 来源：API response（report 对象）
- 具体值：未知（无法从代码推断）
- 单位：未知 ❓
```

② **Contract**
```
- TypeScript 类型：未找到
- API 文档：未找到
- 单位定义：未找到 ❓
- 隐式假设：代码假设 bs_unit=0 时值已是 mmol/L
```

③ **Transform**
```
convertBs(isDefaultUnit.value, report.tir.high_value)
├── isDefaultUnit 来源：URL 参数 bs_unit，默认 0
├── convertBs 逻辑：
│   ├── unit == 0 → multiplier = 1（不转换）
│   └── unit == 1 → multiplier = 18（mmol/L → mg/dL）
└── 当前场景：bs_unit=0，所以 multiplier=1，值不变
```

④ **Render**
```
UI 显示：isDefaultUnit == 0 ? 'mmol/L' : 'mg/dL'
当前场景：显示 "mmol/L"
数值：直接显示 convertBs 返回值（未转换）
```

**Semantic Break Point（语义断点）**：
```
位置：Source → Transform 之间
问题：代码假设 report.tir.high_value 在 bs_unit=0 时已是 mmol/L
      但这个假设没有被验证
后果：如果后端返回的是 mg/dL（如 250），
      convertBs(0, 250) = 250 * 1 = 250
      UI 显示 "250 mmol/L"（错误！应该是 ~13.9 mmol/L）
```

**结论**：
- 语义断点已定位：**Source 层的单位假设未验证**
- 根因：缺少 backend contract layer，无法确认后端数据单位
- 下一步：需要从后端 API 或数据库确认 report.tir.high_value 的真实单位

#### Phase 5.5 实现：Semantic Contract Reconstruction Layer

**目标**：从"代码理解"升级到"数据语义推断"

**实现内容**：

1. **TraversalEngine.traceFieldSemantics()** (`server/runtime/core/traversal.ts`)
   - 追踪字段的语义生命周期
   - Source：数据从哪来
   - Transform：经过什么转换
   - Render：最终怎么显示
   - Unit Assumption：代码假设的单位

2. **ToolExecutor.traceFieldSemantics()** (`server/runtime/planner/toolExecutor.ts`)
   - 暴露语义追踪能力给上层调用

3. **Chat Route 集成** (`server/routes/chat.ts`)
   - investigate 意图自动调用语义追踪
   - 将语义追踪结果附加到 VariableKnowledge

4. **PromptBuilder 渲染** (`server/runtime/planner/promptBuilder.ts`)
   - 渲染语义追踪结果到 prompt
   - 包括：Source、Transform、Render、Unit Assumption

**验证方法**：
- 重启服务器
- 测试 investigate 问题
- 检查日志：`[Planner] semantic trace: xxx → source=yes/no, transforms=N`
- 检查 LLM 输出是否包含语义追踪信息

#### v0.2 收敛版本：从"研究系统"回归"调试工具"

**背景**：
- 系统从"解决问题"偏移成"解释系统本身"
- 有展开机制（traversal, semantic trace, hypothesis），没有收敛机制
- 输出像研究论文，不像 debugger

**核心改动**：

1. **冻结 traversal/semantic/hypothesis 代码**
   - 冻结文件：traversal.ts（autoExpand, findRelatedSymbols, traceBackward, expandUntilEvidence, traceFieldSemantics）
   - 冻结文件：toolExecutor.ts（traverseWithRelated, traceFieldSemantics）
   - 原因：这些功能暂时不参与系统

2. **简化 investigate 流程**
   - 移除：traverseWithRelated 调用
   - 移除：traceFieldSemantics 调用
   - 保留：trace（变量追踪）— 只收集事实

3. **简化 PromptBuilder**
   - 移除：traversal nodes 渲染
   - 移除：semantic trace 渲染
   - 保留：origin、primaryAssignment、primaryReads

4. **更新 INVESTIGATE_RULES**
   - 新格式：FACTS → CONSISTENCY CHECK → ROOT CAUSE
   - 删除：Hypothesis、Unknown、下一步需要的证据
   - 核心约束：不要生成假设，只输出事实

**验证方法**：
- 重启服务器
- 测试 investigate 问题
- 检查 LLM 输出是否符合新格式：FACTS → CONSISTENCY → ROOT CAUSE

#### 详细进度

见 `state/traversal-engine-progress.md`

---

## 2026-07-01

### Feature：Investigate Diff → ActionProposal 卡片

**目标**：LLM 输出 unified diff 时，自动解析并展示为 ActionProposal 卡片（和 rename 一样的 UI）

#### 实现内容

1. **DiffEngine.parseUnifiedDiff** — 自定义 diff 解析器（不依赖 diff 库的 parsePatch）
   - 文件：`server/runtime/actions/diffEngine.ts`
   - 支持 ` ```diff ` 代码块和裸 diff 格式
   - 宽容处理 LLM 输出的不准确 hunk 头

2. **SSE action 扩展** — 流结束时检测 diff，携带 action 字段
   - 文件：`server/routes/chat.ts`（detectDiffAction、streamOllama、streamOpenAI）
   - 触发条件：累积文本包含 ` ```diff `

3. **前端 action 处理**
   - `src/utils/streamChat.ts` — yield 新增 action 字段
   - `src/stores/chatStore.ts` — 流结束后设置 message.action

4. **ActionProposal 卡片适配**
   - `src/types/index.ts` — ActionProposal 新增 source: 'rename' | 'fix'、summary
   - `src/components/ActionProposal/ActionProposal.tsx` — fix 模式 UI
   - `src/components/MessageBubble/MessageBubble.tsx` — fix 卡片在正文下方

5. **Apply/Rollback API**
   - `server/routes/action.ts` — POST /action/apply-patches、/action/rollback-patches
   - `src/utils/api.ts` — applyPatches、rollbackPatches 方法

#### 发现并修复的问题

1. **readFile 缺 await**
   - 文件：`server/routes/chat.ts:453`
   - 问题：`diffEngine.readFile()` 返回 Promise 而非字符串，注入给 LLM 的是 `[object Promise]`
   - 修复：加 await

2. **文件全文注入导致 LLM 响应极慢**
   - 问题：整个 App.vue（25KB）注入 system prompt，总计 54k 字符，本地模型需 3-4 分钟
   - 修复：删除文件全文注入，PromptBuilder 的变量知识已足够
   - 效果：system prompt 从 54k 降到 5k，响应时间 ~1 分钟

3. **diff 检测只匹配 `--- a/` 前缀**
   - 问题：LLM 输出 `--- src/App.vue`（没有 a/ 前缀），检测不触发
   - 修复：改用 ` ```diff ` 作为触发条件

4. **CSS 代码块误匹配**
   - 问题：LLM 输出的 CSS 代码块也包含 `--- `，被 diff 提取器先匹配到
   - 修复：只匹配 ` ```diff ` 代码块，不匹配 ` ```css ` 等

5. **卡片位置放反**
   - 问题：fix 卡片渲染在正文上方
   - 修复：改为正文 → 卡片顺序

6. **parsePatch 对 hunk 格式太严格**
   - 问题：diff 库的 `parsePatch` 要求 hunk 头行数精确匹配，LLM 输出经常不准确
   - 修复：重写解析器，直接提取 +/- 行，不依赖 hunk 头验证

#### 存疑问题

1. **diff 内容正确性** — LLM 生成的 diff 可能包含错误的修改（如把整个文件的 CSS 也删了），需要用户确认后再 apply
2. **LLM 输出格式不稳定** — 有时输出 ` ```diff ` 块，有时输出裸 diff，有时不输出 diff。需要更好的 prompt 引导
3. **investigate vs lookup 意图** — 用户问"convertBs 有问题"被分类为 lookup 而非 investigate，导致走不同管道
4. **context 注入策略** — 目前 PromptBuilder 注入的是符号级摘要（Symbol Card），不注入函数体。LLM 能否基于摘要生成准确的 diff？
5. **diff 只作用于单个函数** — 如果 LLM 输出的 diff 涉及多处修改（如同时改 convertBs 和 isDefaultUnit），解析器能否正确处理？
6. **apply 后的代码质量** — LLM 生成的 diff apply 后代码是否可运行？需要用户自行验证

---

### DiffEngine 重写 + UI 优化

**时间**：2026-07-01（续）

#### 已修复的问题

1. **DiffEngine 行号盲信**
   - 问题：`applyChanges` 盲目信任 hunk 头的 `@@ -456,8 @@` 行号，文件变了就改错位置
   - 修复：重写为 `applyHunks`，用上下文+删除行的**内容**匹配实际位置（精确+模糊）
   - 文件：`server/runtime/actions/diffEngine.ts`

2. **LLM 文件路径错误**
   - 问题：LLM 在 diff 头写 `--- a/src/App.vue`，但实际代码在 `PrintCycle.vue`
   - 修复：当文件不存在或 hunk 匹配失败时，用 `grep -r` 搜索项目找正确文件
   - 文件：`server/runtime/actions/diffEngine.ts`（findFileByContent）

3. **LLM markdown 引用污染 diff**
   - 问题：LLM 把 diff 包在 `>` 引用块里，导致 `- >isDefaultUnit.value = ...`，删除行多了 `>`
   - 修复：`cleanMarkdownQuotes` 检测 `-`/`+` 后紧跟 `>` 的行，自动去掉
   - 文件：`server/runtime/actions/diffEngine.ts`

4. **grep 错误处理**
   - 问题：`grep` exit code 1（没找到）被当作异常抛出，中断整个流程
   - 修复：区分 exit code 1（正常无结果）和其他错误
   - 文件：`server/runtime/actions/diffEngine.ts`

5. **BEFORE/AFTER 展示整个文件**
   - 问题：diff 卡片展示整个文件内容（几千行），不是修改区域片段
   - 修复：`DiffEngine.extractSnippet()` 只提取修改区域前后各 10 行上下文
   - 文件：`server/runtime/actions/diffEngine.ts`、`server/routes/chat.ts`

6. **等待动画**
   - 问题：等待 AI 响应时只有一个闪烁光标
   - 修复：显示"正在等待AI输出"文案 + 三个跳动的点动画
   - 文件：`src/components/MessageBubble/MessageBubble.tsx`、`MessageBubble.module.scss`

#### 未修复的问题

1. **LLM 生成代码质量** — LLM 不知道 `bs_unit` 只是数字 `0`/`1`，生成了 `rawValue === "mmol/L"` 的错误代码
   - 原因：Planner 注入的 VariableKnowledge 缺少类型约束信息
   - 方向：PromptBuilder 需要注入变量的类型信息或使用约束

2. **LLM 输出格式不稳定** — 有时不输出 diff，有时 diff 格式不规范
   - 原因：INVESTIGATE_RULES 的 diff 示例不够强，模型遵循度不够
   - 方向：加强 prompt 引导，或后处理 LLM 输出

3. **hunk 匹配精度** — LLM 生成的删除行和文件实际内容有细微差异时匹配失败
   - 现状：已加标准化比较（trim + 合并空格），但仍有边界情况
   - 方向：更智能的模糊匹配（如忽略注释差异）

#### 往后计划

- **P0**：Planner 上下文注入变量类型约束，提升 LLM 生成代码质量
- **P1**：加强 INVESTIGATE_RULES 的 diff 输出格式引导
- **P2**：Apply 功能端到端验证（用户确认 → 执行 → 回滚）
- **P3**：多文件 diff 支持验证

---

## 2026-07-01

### DiffEngine 重写：CodeEdit 方案

**问题**：diff 应用把 719 行文件变成 26 行。

**根因链**（逐步发现）：
1. 前端 `computeDiff` 用逐行比较，行号偏移导致整个文件变成一个 hunk
2. 服务端 `extractSnippet` 有同样的问题
3. `detectDiffAction` 用 `extractSnippet` 生成 diffs，apply 时直接写 snippet 到文件
4. `applyHunks` 的 `expectedOld` 不包含尾部上下文，splice 吃掉后续所有行

**最终修复**：
- `DiffEngine` 引入 CodeEdit 方案：每个 hunk 只替换变更行（`removedLines` → `addedLines`），上下文仅用于定位
- `applyEdits` 从后往前应用，避免偏移问题
- `detectDiffAction` 改用完整 `originalContent`/`modifiedContent` + `edits`
- 前端 `computeDiff` 改用 `diff` 库的 `diffLines`（LCS 算法）
- `apply-patches` 和 `rollback-patches` 路由改用 CodeEdit，不再写完整文件

**文件**：
- `server/runtime/actions/diffEngine.ts` — 重写 applyHunks → hunksToEdits + applyEdits
- `server/runtime/actions/types.ts` — 新增 CodeEdit 接口
- `server/routes/action.ts` — apply-patches/rollback-patches 改用 CodeEdit
- `server/routes/chat.ts` — detectDiffAction 传递完整内容 + edits
- `src/components/ActionProposal/ActionProposal.tsx` — computeDiff 改用 diffLines
- `src/types/index.ts` — ActionProposal.diffs 加 edits 字段
- `src/utils/api.ts` — FilePatch/applyPatches/rollbackPatches 类型更新
- `src/stores/chatStore.ts` — diffs 构造加 edits

### LLM 幻觉：证据污染问题

**问题**：LLM 把 DISPLAY 层的 `'mmol/L'` 当成 DATA 层可能的值，生成 `rawValue === "mmol/L"` 的错误 fix。

**分析**：
- 规则 9（UNDEFINED 停止）和规则 14（UNKNOWN 硬停止）都写了，但 gemma4:12b 没遵守
- 核心问题：prompt 约束对小模型不可靠，LLM 在推理过程中"忘了"规则

**已做**：
- INVESTIGATE_RULES 加了证据分层（DATA/TRANSFORM/DISPLAY）、契约扩展禁止、证据闭包
- FACTS 输出格式强制按层级分类

**效果**：分层生效了，但 LLM 仍然绕过规则生成幻觉。

**结论**：需要流程约束（Reasoning Protocol），不能只靠 prompt 约束。

### Reasoning Protocol（进行中）

**设计**：两阶段 LLM + 中间代码校验

```
Stage 1: FACT Extractor (LLM) → 结构化 JSON { facts[], unknowns[], contractStatus }
Stage 2: Evidence Validator (代码) → 校验层级完整性、UNKNOWN 屏障、契约扩展、证据闭包
Stage 3: Root Cause + Fix (LLM) → 只消费校验后的 FACTS，没有原始代码上下文
```

**关键约束**：Stage 3 不接收原始代码，只接收 Stage 2 校验过的 FACTS。LLM 没有机会从代码里脑补值。

**状态**：
- ✅ types.ts — 新增 ExtractedFact、ExtractedFacts、ValidationResult、ReasoningResult
- ✅ evidenceValidator.ts — 代码校验器（5 条规则）
- ✅ reasoningProtocol.ts — 三阶段编排
- ✅ chat.ts — investigate 分支接入 ReasoningProtocol
- 🔄 测试中 — 流式调用已修复（非流式 Ollama 调用卡死，改用流式收集）

**文件**：
- `server/runtime/planner/types.ts` — 新增 Reasoning Protocol 类型
- `server/runtime/planner/evidenceValidator.ts` — 新建，代码校验器
- `server/runtime/planner/reasoningProtocol.ts` — 新建，三阶段编排
- `server/runtime/planner/promptBuilder.ts` — 拆分 prompt（FACT Extractor + Reasoning）
- `server/routes/chat.ts` — investigate 分支改用 ReasoningProtocol

### 其他

- **data/ 迁移**：项目内 `data/roven.db` 已删除，数据库统一在 `~/.roven/data/`
- **git 清理**：`data/` 和 `.history/` 加入 `.gitignore`，从 git 追踪中移除
- **线上清理**：已 force push 远程仓库


## 2026-07-02

### 流式推理架构重构（已回滚）

**目标**：将 investigate 路径从 2 次 LLM 调用改为 1 次 LLM 调用 + 流式输出

**尝试的方案**：
1. 新增 `StreamingSectionParser` — 流式 section 解析器（检测 ## FACTS / ## ROOT CAUSE / ## FIX 分界线）
2. 新增 `StreamingValidator` — 流式校验器（对每个完成的 section 做校验）
3. 修改 `reasoningProtocol.ts` — 新增 `runStreaming()` 方法
4. 修改 `chat.ts` — investigate 路径改为流式推送

**遇到的问题**：
- **UI 延迟**：async generator 模式下 token 不实时推送到前端，改用 callback 模式
- **thinking 丢失**：`streamOllamaWithCallback` 只 yield content，未处理 thinking
- **模型响应慢**：去掉格式约束后模型生成更长内容，总时间反而增加

**反幻觉规则测试**：
- 将所有 prompt 中的反幻觉规则注释掉（ANSWER_RULES、INVESTIGATE_RULES、FACT_EXTRACTOR_PROMPT、REASONING_PROMPT、SINGLE_SHOT_PROMPT）
- 将四层验证管道注释掉（StreamingSectionParser、StreamingValidator）
- 将输出格式注释掉（## FACTS、## ROOT CAUSE、## FIX）
- 清理了所有硬编码的项目特定内容（mmol/L、isDefaultUnit、bloodSugarRanges 等）

**回滚原因**：
- 去掉格式约束后模型输出不可控
- 流式方案需要更好的 prompt 工程配合
- 决定先回滚到稳定版本，重新设计

**回滚操作**：
- 备份所有受影响文件到 `~/一些有趣的项目/Roven-backup/`（69 个文件）
- `git checkout HEAD -- .` + `git clean -fd` 恢复到上一个 commit
- 选择性恢复了前端 UI、前端逻辑、文档、images、state 文件、action/media 路由、actions 运行时文件

**经验教训**：
- 流式输出的关键是 callback 模式而非 async generator
- 反幻觉规则和输出格式是两回事，可以分别控制
- 回滚前一定要备份，选择性恢复比全量回滚更安全

## 2026-07-02

### 架构重构：从约束堆砌到证据引用架构

**问题背景**：
- 之前不断加约束（16 条规则 + 两阶段协议 + 流式校验 + 代码级验证），结果越来越差
- 模型把注意力花在遵守格式上，不花在分析问题上
- 小模型（gemma4:12b-mlx）无法遵循复杂格式指令

**核心认知转变**：
- 规则越多 → 模型越"怂" → 越容易瞎编
- 证据质量 > 规则数量
- 500 tokens 好证据 > 8000 tokens 垃圾

**改动链路**：

1. **砍约束**（v0.3）
   - INVESTIGATE_RULES: 16 条 → 3 条
   - SINGLE_SHOT_PROMPT: 严格格式 → 格式随意
   - 去掉流式校验 abort 逻辑

2. **修证据链**
   - `truncateExpr` maxLen: 120 → 99999（不截断表达式）
   - `readSnippet` context: 2 → 50 行
   - 模板提取 `{{ }}` 精准提取变量名

3. **重构为证据引用架构**（v0.5-v0.6）
   - 新增 `EvidenceFormatter` — 结构化证据块 + 编号
   - Entity 过滤：只用模板提取，不追踪噪音
   - 去掉格式 gate，直接流式输出

4. **4 层上下文结构**（v0.6）
   - 🟢 Goal Layer — 目标锚点，防漂移
   - 🟡 Active Evidence — 带编号证据，re-ranking
   - 🔵 Symbol Map — 结构索引
   - 🔴 Constraints — 简单规则

**关键文件变更**：
- `server/runtime/planner/evidenceFormatter.ts`（新增）
- `server/runtime/planner/reasoningProtocol.ts`（重写）
- `server/runtime/actions/intentClassifier.ts`（模板提取）
- `server/runtime/core/parser.ts`（不截断表达式）
- `server/routes/chat.ts`（传参更新）

**遗留问题**：
- `extractKeyLines` 可能提取到不相关的代码行
- Symbol Map 只包含已追踪的变量，不包含项目全局符号
- 未测试大项目下的 token 预算控制

## 2026-07-03

### Investigate 双链路重构：Data Flow + Semantic Flow

**目标**：解决模型幻觉和注意力偏移问题，不再只给模型一堆证据，而是强制按两条链路对齐：

```
Data Flow Chain      # 代码/变量真实执行路径
  ↓
Semantic Flow Chain  # UI / 用户感知 / 症状
  ↓
Evidence Compiler    # 合并成上下文
  ↓
LLM
  ↓
Feedback / Gaps      # 缺什么信息
  ↓
Retrieval Engine     # 后续按 gap 补证据
```

**核心变化**：
1. `VariableKnowledge` 增加 `dataFlow`、`semanticFlow`、`gaps`
2. `CodeRuntime.traceVariable()` 产出双链路证据：
   - Data：definition / source / assignment / transform
   - Semantic：display / consumer
   - Gaps：missing-data-source / missing-semantic
3. `EvidenceFormatter` 重构为 Evidence Compiler：
   - 输出 `DATA FLOW CHAIN`
   - 输出 `SEMANTIC FLOW CHAIN`
   - 输出 `FEEDBACK / GAPS`
   - 输出双链路对齐任务和约束
4. `ReasoningProtocol` prompt 改为双链路消费协议：
   - 关键判断必须引用 D* / S*
   - 链路断开时输出 G*，不生成 diff
   - 禁止把 UI 展示文本反推为数据真实取值

**修改文件**：
- `server/runtime/planner/types.ts`
- `server/runtime/runtimes/code/index.ts`
- `server/runtime/planner/evidenceFormatter.ts`
- `server/runtime/planner/reasoningProtocol.ts`
- `server/routes/chat.ts`
- `docs/llm-integration.md`
- `docs/runtime.md`

**附带修复**：
- `src/components/AmbiguousPicker/AmbiguousPicker.tsx` 补齐 `ActionProposal.source` 和 `diffs[].edits`，修复构建类型错误。

**验证**：
- `npm run build` ✅
