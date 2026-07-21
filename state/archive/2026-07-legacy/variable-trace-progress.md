# Variable Trace 开发进度

## 状态：代码已完成，待验证

## 当前问题

模型回答不够具体，没有引用 `App.vue:194` 这样的具体行号。模型看到的是 "5 assignments" 的摘要，而不是实际代码。

## 根因分析（三个层面）

### ① Parser Vue SFC 行号偏移 Bug ✅ 已修复

**问题**：Parser 解析 Vue SFC 时，提取 `<script>` 内容后行号是相对于 script 块的，不是整个文件。

**示例**：
- 数据库记录：`bloodSugarRanges` 在 `App.vue:238`
- 实际文件：`bloodSugarRanges` 在 `App.vue:354`
- 偏移：116 行（`<script>` 标签前有 116 行模板代码）

**修复**：在 `parser.ts` 中计算 `<script>` 标签前的行数作为偏移，所有 `getStartLineNumber()` 调用都加上 `lineOffset`。

**文件**：`server/runtime/core/parser.ts`

### ② Evidence Builder 需要增强

**现状**：Runtime 能查到 Definition、Assignment、Usage，但不会组织"关键证据"。

**目标**：Runtime 应该提供 Evidence Chain：Source → Transform → Consumer，每个节点带 file:line 和代码片段。

**当前结构**（已足够好）：
- `origin`：init 赋值（ref() / reactive() 的初始值）
- `primaryAssignment`：从外部数据源赋值（API、params、config 等）
- `primaryReads`：函数调用（transform）或关键模板使用

**下一步**：行号修复后，验证 readSnippet 是否正确读取代码片段。

### ③ PromptBuilder 不越权 ✅ 已验证

**原则**：Runtime 查事实 → PromptBuilder 组织事实 → LLM 分析事实

**现状**：
- `buildVariableKnowledgeSections` 只组织事实，不写分析
- `INVESTIGATE_RULES` 已简化为纯规则，不替模型思考

## 已完成的改动

### 核心管道（7 个文件）
1. **core/types.ts** — 新增 `Assignment` 类型（language-agnostic）
2. **core/parser.ts** — 提取赋值关系 + Vue SFC 行号偏移修复
3. **core/symbolIndexer.ts** — 收集并写入 assignments 表
4. **storage/projectStore.ts** — assignments 表 + CRUD
5. **runtimes/code/queryEngine.ts** — `findAssignments(symbolId)`
6. **runtimes/code/index.ts** — `traceVariable()` + `buildVariableKnowledge()`
7. **planner/toolExecutor.ts** — `trace(entity)` 方法

### Planner 集成（4 个文件）
8. **planner/types.ts** — `VariableKnowledge` 接口 + `TraceResult` + `investigate` intent
9. **planner/promptBuilder.ts**
   - `buildVariableKnowledgeSections()` — 按信息密度排序渲染
   - `INVESTIGATE_RULES` — investigate 专用精简规则
10. **actions/intentClassifier.ts** — `detectInvestigate()` 检测调查类问题
11. **routes/chat.ts** — investigate 路径集成 + 自动索引

### Bug 修复
12. **isExternalSource** — 检查整个表达式而非仅前缀
13. **setRootPath** — files 表有数据但 symbols 为空时，自动清空残留数据
14. **chat 路由自动索引** — CodeRuntime 为 idle 时自动触发 index()
15. **source_expr 列名** — SQLite 返回 snake_case，代码访问 camelCase（已修复）
16. **Vue SFC 行号偏移** — Parser 解析 Vue 文件时行号未加偏移（已修复）

## 验证结果

### 通过 ✅
- investigate 意图检测：`intent=investigate confidence=0.85`
- traceVariable 找到数据：`origin=yes, primary=yes, reads=1`
- 97 symbols, 146 assignments（Vue 3 Composition API 变量正确提取）
- VariableKnowledge 渲染到 prompt（382 tokens, 3/4 sections）

### 待验证（重启服务器后）
1. 行号是否正确（App.vue:354 而不是 App.vue:238）
2. readSnippet 是否正确读取代码片段
3. 模型是否引用具体赋值链（`App.vue:310`、`convertBs()`、`report.tir.high_value`）

## 架构原则

- Runtime 只认 `Symbol / Reference / Assignment / CallEdge`，语言无关
- Parser 负责语言适配，Runtime 不知道 Vue
- **Find → Rank → Summarize**（不是 Find → Dump）
- VariableKnowledge 是统一知识对象，跨语言复用
- 信息密度 > Token 数量（少而精）

## 下一步

1. 重启服务器，删除 `~/.roven/projects/` 重新索引
2. 验证行号是否正确
3. 验证模型是否引用具体文件行号
4. 如果回答仍偏通用 → 考虑调整 VariableKnowledge 的渲染格式
