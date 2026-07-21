# Roven-v2 Architecture

> **Roven 是一个 AI Agent Runtime，用于执行复杂软件工程任务。**
>
> 核心不是"调几个 Tool"，而是 **Runtime 才是整个系统**。

---

## 核心链路

每一次任务，都流经这条管道：

```
用户消息
  │
  ▼
IntentClassifier          ← 识别意图 + 提取实体
  │
  ▼
ToolExecutor              ← 路由到正确的 Runtime
  │
  ▼
Runtime                   ← Code / Git / ...（可插拔）
  │
  ▼
ContextBuilder            ← 组装结构化上下文
  │
  ▼
PromptBuilder             ← Token Budget 裁剪 → Markdown
  │
  ▼
LLM                       ← Ollama / OpenAI-compatible
  │
  ▼
DiffEngine                ← 检测输出中的修改意图
  │
  ▼
Proposal → Review → Apply ← 用户确认后写入文件
```

---

## 1. System Overview

```
┌─────────────────────────────────────────────────────────────┐
│                    Frontend (React 19)                       │
│  ChatPanel ─ MessageInput ─ MessageBubble ─ ActionProposal  │
└────────────────────────┬────────────────────────────────────┘
                         │ SSE stream
┌────────────────────────▼────────────────────────────────────┐
│                   Express Backend (:3900)                     │
│                                                              │
│  ┌──────────────────────────────────────────────────────┐   │
│  │                Planner Pipeline                      │   │
│  │  IntentClassifier → ToolExecutor → ContextBuilder   │   │
│  │                                    → PromptBuilder   │   │
│  └────┬──────────────┬──────────────┬───────────────────┘   │
│       │              │              │                        │
│  ┌────▼─────┐  ┌─────▼─────┐  ┌────▼─────┐                │
│  │  Code    │  │   Git     │  │  Action  │                │
│  │ Runtime  │  │  Runtime  │  │ Manager  │                │
│  └────┬─────┘  └─────┬─────┘  └────┬─────┘                │
│       └───────────────┴──────┬──────┘                       │
│                         SQLite (symbol.db)                   │
└─────────────────────────────────────────────────────────────┘
```

**技术栈**：React 19 / Zustand / Express 5 / ts-morph / SQLite / Electron 42

---

## 2. Runtime Layer

Runtime 是系统的核心抽象。每个 Runtime 实现统一接口：

```typescript
interface Runtime {
  readonly name: string
  readonly status: 'idle' | 'initializing' | 'ready' | 'error'

  getCapabilities(): Capability   // 声明能力，供 Planner 路由
  initialize(): Promise<void>
  index(rootPath: string): Promise<void>
  search(query: Query): Promise<Result>
  execute(action: Action): Promise<Result>
  destroy(): Promise<void>
}
```

**已注册的 Runtime**：

| Runtime | 能力 | 索引方式 |
|---------|------|----------|
| **CodeRuntime** | 符号查找、引用追踪、变量追踪、组件识别 | ts-morph AST 解析，增量更新（hash 比较） |
| **GitRuntime** | log、blame、diff、fileHistory | git log/branch 扫描 |

扩展新 Runtime 只需：实现接口 → 注册到 RuntimeManager → ToolExecutor 中添加路由。

Runtime 之间**不直接依赖**，通过 ToolExecutor 路由、ContextBuilder 组装结果。

> 详细设计：[docs/runtime.md](docs/runtime.md)

---

## 3. Planner Pipeline

Planner 是系统的"大脑"，负责将用户意图转化为具体的工具调用。

### 3.1 意图分类

```
用户输入
  │
  ▼
IntentClassifier
  ├─ classifyQuery() → 查询意图：lookup / investigate / explain
  └─ classify()      → 修改意图：Rename / AiEdit / Ambiguous
```

分类依据：keyword matching → entity resolution (CodeRuntime) → confidence scoring。

### 3.2 Tool 路由

ToolExecutor 根据意图和实体类型选择工具：

```
intent=lookup     → CodeRuntime.lookup()    → 失败 → rg 搜索
intent=investigate → QuestionPlanner → CodeRuntime.traceVariable() → 失败 → lookup → rg
intent=git        → GitRuntime.search()
```

### 3.3 Context 组装

ContextBuilder 将 ToolResult 组装为结构化 Context：

```typescript
interface Context {
  symbols: LookupSymbolResult[]      // 符号定义、引用、调用者
  components: LookupComponentResult[] // 组件信息
  files: FileInfo[]                  // 文件信息
  searchHits: SearchHit[]           // rg 搜索结果
  git: GitResult[]                  // Git 信息
  variableKnowledge?: VariableKnowledge  // 变量追踪结果
}
```

### 3.4 Prompt 构建

PromptBuilder 将 Context 转为 Markdown，注入 system prompt。

**核心原则**：Runtime 可以无限丰富，但 Prompt 必须保持极简。本地模型的瓶颈是 Prefill（读 Prompt），不是 Generate（生成回答）。

**Investigate 锚点**：长问题先被拆成 `coreQuestion + informationLayers + entities`，后续证据和回答必须围绕核心问题。

**Token Budget**：按 intent 分配预算（lookup: 300 / investigate: 3000），超预算时按优先级裁剪。

> 详细设计：[docs/context-engineering.md](docs/context-engineering.md)

---

## 4. LLM 接入

双通道，前端通过 `provider` 字段切换：

| 通道 | 协议 | 用途 |
|------|------|------|
| Ollama | NDJSON stream | 本地模型，离线推理 |
| OpenAI-compatible | SSE stream | 在线模型（DeepSeek, SiliconFlow 等） |

**流式架构**：后端不缓冲 LLM 输出，每收到 chunk 立即 SSE 转发。支持 thinking/reasoning 分离。客户端断开 → AbortSignal 取消 LLM 请求。

---

## 5. Action & Diff

### 5.1 双轨修改

| 路径 | 触发条件 | 引擎 | 粒度 |
|------|----------|------|------|
| **Route A** | Rename (confidence ≥ 0.8) | RenameEngine (ts-morph AST) | Column 精确 |
| **Route B** | AiEdit (confidence < 0.8) | DiffEngine (LLM unified diff) | Line 级别 |

### 5.2 生命周期

```
Propose → Diff Preview → User Review → Apply (with Snapshot) → Rollback (if needed)
```

所有修改都创建 EditSnapshot，支持一键回滚。

> 详细设计：[docs/action-diff.md](docs/action-diff.md)

---

## 6. Memory

### 现状

当前没有 Agent Memory。每次对话独立。代码索引（symbol.db）是 Runtime 状态，不是 Memory。

### 目标

```
Short-term Memory    ← 当前对话上下文（Token Budget 裁剪）
Working Memory       ← 当前任务状态（Plan + Step + 变量绑定）
Long-term Memory     ← 跨对话知识（Graph Store: Entity/Relation）
```

Graph Memory 核心：知识以实体-关系图存储，查询走 graph traverse + vector similarity 混合路径。

> 详细设计：[docs/memory.md](docs/memory.md)

---

## 7. Execution Walkthrough

### Walkthrough 1：符号查找

```
用户: "getTime 函数在哪里"

① IntentClassifier
   → intent=lookup, entity={name:"getTime", kind:"function"}

② ToolExecutor.lookup()
   → CodeRuntime.lookup({name:"getTime", kind:"function"})
   → 找到: src/utils/date.ts:42, exported=true, 15 references

③ ContextBuilder
   → Context.symbols = [{name:"getTime", file:"src/utils/date.ts", line:42, ...}]

④ PromptBuilder.build(context, metadata, budget=300, intent="lookup")
   → 输出: "## getTime\n类型: function\n定义: src/utils/date.ts:42\n引用: 15 处..."

⑤ LLM
   → "getTime 函数定义在 src/utils/date.ts 第 42 行，被 15 处引用。"
```

### Walkthrough 2：问题诊断

```
用户: "为什么 report.tir.high_value 显示 NaN"

① IntentClassifier
   → intent=investigate, entity={name:"high_value", kind:"variable"}

② ToolExecutor.trace()
   → CodeRuntime.traceVariable({name:"high_value"})
   → VariableKnowledge:
     - definition: report.vue:156
     - origin: api.getReport() → response.data.tir.high_value
     - primaryAssignment: report.vue:168 → high_value = convertBs(unit, rawValue)
     - primaryReads: report.vue:203 → <span>{{ high_value }}</span>

③ ContextBuilder
   → Context.variableKnowledge = {name, definition, origin, assignments, reads}

④ PromptBuilder.build(context, metadata, budget=3000, intent="investigate")
   → 输出四段式约束: FACTS / UNCERTAINTY CHECK / ROOT CAUSE / FIX

⑤ LLM 输出:
   FACTS: high_value 由 convertBs(unit, rawValue) 赋值
          convertBs 中 unit==1 时乘以 18，否则原值返回
          rawValue 来自 API，单位未在代码中定义
   ROOT CAUSE: 契约未定义 — API 返回的 rawValue 单位不确定
   FIX: 无法生成修复方案，需要先确认后端数据单位
```

### Walkthrough 3：代码修改

```
用户: "把 getTime 改成 formatTime"

① IntentClassifier.classify()
   → type=Rename, confidence=0.95, oldName="getTime", newName="formatTime"

② RenameEngine.plan()
   → 定义文件: ts-morph AST rename (src/utils/date.ts)
   → 引用文件: 15 处 line/column 精确替换
   → PatchPlan: {risk:"medium", impact:{files:6, references:15}}

③ 前端 ActionProposal 展示 Diff
   → 用户 Review → 确认

④ /api/action/apply
   → 创建 EditSnapshot → 写入 6 个文件

⑤ 用户发现有问题
   → /api/action/rollback → 从 Snapshot 恢复
```

---

## 8. Implemented vs Planned

| 能力 | 状态 | 说明 |
|------|------|------|
| Runtime 接口 + RuntimeManager | ✅ Implemented | 可插拔 Runtime 架构 |
| Planner Pipeline (单轮) | ✅ Implemented | Intent → Tool → Context → Prompt |
| AST 解析 + 符号索引 | ✅ Implemented | ts-morph，增量更新，115:1 压缩比 |
| 双轨 Diff (AST + Text) | ✅ Implemented | RenameEngine + DiffEngine |
| Context Engineering (Token Budget) | ✅ Implemented | 按 intent 分配预算，优先级裁剪 |
| Agent Loop (多步规划) | 🚧 Planned | 当前是单轮管道 |
| Multi-agent Coordination | 🚧 Planned | 当前是单 agent |
| State Machine Runtime | 🚧 Planned | PLANNING → EXECUTING → REVIEWING → DONE |
| Graph Memory | 🚧 Planned | Entity-Relation 图 + 混合查询 |
| Embedding / Rerank | 🚧 Planned | AST-based 方法已覆盖大部分场景 |
| Queue / Scheduler | 🚧 Planned | 当前同步单任务 |
| Failure Recovery | 🚧 Planned | LLM 输出异常时的自动重试/修正 |

---

## 9. Design Principles

1. **Runtime 无限丰富，Prompt 保持极简** — Prefill 是瓶颈，不是 Generate
2. **精确优于近似** — AST 优于 embedding（在代码理解场景）
3. **事实优于推断** — 输出 FACTS，不输出 Hypothesis
4. **Proposal 优于直接执行** — 所有修改经过用户 Review
5. **Snapshot 优于不可逆** — 所有修改支持回滚
6. **渐进式扩展** — Runtime 接口允许无缝添加新能力

---

## 10. Project Structure

```
server/
├── index.ts                     # Express 入口
├── routes/
│   ├── chat.ts                  # LLM 流式对话 + Planner Pipeline
│   ├── runtime.ts               # Runtime 管理
│   └── action.ts                # Action Layer (propose/apply/rollback)
└── runtime/
    ├── RuntimeManager.ts        # Runtime 注册表 + 生命周期
    ├── planner/                 # IntentClassifier → ToolExecutor → ContextBuilder → PromptBuilder
    ├── actions/                 # RenameEngine + DiffEngine
    ├── core/                    # AST Parser + SymbolIndexer + TraversalEngine
    └── runtimes/
        ├── code/                # CodeRuntime (符号索引、引用图、变量追踪)
        └── git/                 # GitRuntime (log、blame、diff)

src/
├── components/                  # ChatPanel / MessageBubble / ActionProposal / ...
├── stores/                      # Zustand: chatStore / draftStore / modelStore
└── utils/                       # streamChat / api / media
```

---

## Detailed Docs

- [Runtime 设计](docs/runtime.md) — 接口、扩展、关联
- [Context Engineering](docs/context-engineering.md) — Token Budget、Symbol Card 压缩、Prompt 构建
- [Action & Diff](docs/action-diff.md) — ATS、双轨修改、Diff 生命周期
- [Memory 设计](docs/memory.md) — Graph Memory、三层架构
- [Tool Routing Policy](docs/tool-routing.md) — 路由策略、fallback、并行
- [LLM 集成](docs/llm-integration.md) — 双通道、流式、Structured Output
