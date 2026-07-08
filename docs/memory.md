# Memory 设计

## 现状

当前系统**没有 Agent Memory**。每次对话独立。

- 对话历史存在 SQLite（`conversations` / `messages` 表）— 聊天记录，不是 Memory
- 代码索引存在 per-project SQLite（`symbol.db`）— Runtime 状态，不是 Memory
- 没有跨对话的知识积累

## 目标架构

```
┌─────────────────────────────────────────────────────┐
│                   Memory Layer                       │
│                                                     │
│  ┌─────────────┐  ┌──────────┐  ┌──────────────┐  │
│  │  Short-term  │  │ Working  │  │  Long-term   │  │
│  │   Memory     │  │  Memory  │  │   Memory     │  │
│  │             │  │          │  │              │  │
│  │ 当前对话上下文│  │ 当前任务  │  │ 跨对话知识   │  │
│  │ Token Budget │  │ Plan+Step│  │ Graph Store  │  │
│  │ 裁剪后 Context│  │ 变量绑定 │  │ Entity/Rel   │  │
│  └─────────────┘  └──────────┘  └──────────────┘  │
│                                                     │
│  ┌─────────────────────────────────────────────┐    │
│  │            Graph Memory                      │    │
│  │  Entity ──relation──► Entity ──► ...         │    │
│  │  查询：graph traverse + vector similarity    │    │
│  └─────────────────────────────────────────────┘    │
└─────────────────────────────────────────────────────┘
```

## Graph Memory

### 核心思想

知识以实体-关系图存储，而不是扁平文档列表。

### Entity 类型

| 类型 | 来源 | 说明 |
|------|------|------|
| Symbol | CodeRuntime | 函数、类、变量 |
| File | CodeRuntime | 源文件 |
| Concept | LLM 提取 | 业务概念（如"血糖单位转换"） |
| Bug | 记录 | 已知问题 |
| Decision | 记录 | 架构决策 |

### Relation 类型

| 关系 | 说明 |
|------|------|
| CALLS | 函数调用 |
| DEPENDS_ON | 文件依赖 |
| IMPLEMENTS | 实现关系 |
| RELATED_TO | 语义关联（LLM 推断） |
| FIXES | 修复关系（Bug → Code Change） |

### 查询方式

```
用户查询
  │
  ▼
Entity Resolution → 找到起点实体
  │
  ▼
Graph Traverse → 沿边类型展开 N 跳
  │
  ▼
Vector Similarity → 在子图中语义匹配
  │
  ▼
Top-K 结果 → 注入 Context
```

### 节点属性

```typescript
interface SymbolNode {
  id, name, kind, file, line
  body: string           // 函数体摘要
  embedding: float[]     // 语义向量
  metadata: {
    exported: boolean
    framework: string
    complexity: number
  }
}
```

## Memory Injection

目标中的注入策略：

1. **Short-term** — 当前对话上下文，Token Budget 裁剪（已实现）
2. **Working** — 当前任务的 plan 和中间结果，逐步累积
3. **Long-term** — 从 Graph Memory 查询相关知识，注入 system prompt
