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

## Phase 4.5：Action Layer v2 ✅ 已完成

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

### 状态

#### ✅ 已完成
- [x] types v2（IntentType, ConfidenceResult, FilePatch, PatchPlan）
- [x] IntentClassifier（三层验证 + confidence）
- [x] RenameEngine（双引擎：ts-morph + Reference Index）
- [x] vueParser（Vue SFC <script> 提取/替换）
- [x] API v2（/api/action/propose）
- [x] Apply + Rollback 后端
- [x] chatStore 清理（移除自动执行）

#### ✅ 已完成（新增）
- [x] 前端 ActionProposal 组件（fix 模式 Diff UI）
- [x] DiffEngine 重写（内容匹配替代行号信任）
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

## Phase 5.6：v0.2 收敛版本 ⬅️ 当前

### 目标
从"研究系统"回归"调试工具"：
- ❌ 之前：有展开机制（traversal, semantic trace, hypothesis），没有收敛机制
- ✅ 现在：FACTS → CONSISTENCY CHECK → ROOT CAUSE

### 核心问题
- 系统从"解决问题"偏移成"解释系统本身"
- 输出像研究论文，不像 debugger
- 没有"收敛机制"，只有"展开机制"

### 三层结构（收敛版）

**🥇 Layer 1：FACT LAYER**
只做一件事：把代码+数据"原样拿出来"
- convertBs 实现
- isDefaultUnit 来源
- API response
- report.tir

**🥈 Layer 2：CONSISTENCY CHECK**
只回答一个问题："这些东西对不对得上？"
- OK（前后端一致）
- MISMATCH（明确冲突）
- UNKNOWN（缺证据）

**🥉 Layer 3：ROOT CAUSE**
一句话结论 + 一个证据点：
- 结论：...
- 证据：...

### 实现内容

1. **冻结 traversal/semantic/hypothesis 代码**
   - 冻结文件：traversal.ts（autoExpand, findRelatedSymbols, traceBackward, expandUntilEvidence, traceFieldSemantics）
   - 冻结文件：toolExecutor.ts（traverseWithRelated, traceFieldSemantics）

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

### 验证方法
- 重启服务器
- 测试 investigate 问题
- 检查 LLM 输出是否符合新格式：FACTS → CONSISTENCY → ROOT CAUSE

### 状态
- ✅ 已实现
- 🔲 待验证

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
