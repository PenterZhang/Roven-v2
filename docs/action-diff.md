# Action & Diff 设计

## Action Type System (ATS)

### 意图分类

`IntentClassifier` 有两条分类路径：

**Action 分类**（`classify()`）— 修改意图：

```
三层验证:
  1. Keyword Matching — 强/中/弱 rename 模式（中英文）
  2. Entity Resolution — findSymbol in CodeRuntime
  3. Target Name Validation — 合法标识符

结果:
  confidence >= 0.8 → IntentType.Rename
  confidence < 0.8  → IntentType.AiEdit
  多个同名符号      → IntentType.Ambiguous
```

**Query 分类**（`classifyQuery()`）— 查询意图：

```
检测 investigate 模式 ("为什么 X 报错", "X 从哪来")
按优先级提取实体: component > file > symbol
返回: lookup / investigate / explain
```

### IntentType 枚举

```typescript
enum IntentType {
  Query = 'query',
  Rename = 'rename',
  Ambiguous = 'ambiguous',
  AiEdit = 'ai_edit',
  RuntimeRefactor = 'runtime_refactor',  // 未来
}
```

## 双轨修改架构

| 路径 | 触发条件 | 引擎 | 粒度 | 适用场景 |
|------|----------|------|------|----------|
| Route A | Rename (confidence ≥ 0.8) | RenameEngine (AST) | Column 精确 | 符号重命名 |
| Route B | AiEdit (confidence < 0.8) | DiffEngine (LLM diff) | Line 级别 | 模糊修改、逻辑变更 |

## Route A — RenameEngine

**双引擎策略**：
- 定义文件：`ts-morph` AST rename（精确，处理 shadow variables）
- 引用文件：Reference Index + line/column 精确文本替换（高效，跨文件）
- 支持 Vue SFC（提取 `<script>` 块，调整行号）

**输出**：PatchPlan

```typescript
interface PatchPlan {
  id: string
  source: 'runtime'
  patches: FilePatch[]
  risk: 'low' | 'medium' | 'high'
  impact: {
    files: string[]
    referenceCount: number
    definitions: number
    references: number
    riskReasons: string[]
  }
}
```

## Route B — DiffEngine

解析 LLM 输出中的 unified diff：
- 支持 ` ```diff ` 代码块
- 支持裸 `--- a/` 格式
- 使用 `diff` 库的 `parsePatch` 结构化解析
- 将 hunks 应用到原始文件 → modifiedContent

**输出**：FilePatch[]

```typescript
interface FilePatch {
  filePath: string
  originalContent: string
  modifiedContent: string
}
```

## Proposal → Review → Apply

```
Propose
  │  IntentClassifier → RenameEngine/DiffEngine → PatchPlan
  ▼
Diff Preview
  │  前端 ActionProposal 组件展示变更
  ▼
User Review
  │  用户确认或拒绝
  ▼
Apply
  │  创建 EditSnapshot（保存修改前内容）
  │  写入文件
  ▼
Rollback (if needed)
  │  /api/action/rollback → 从 Snapshot 恢复
```

## EditSnapshot

```typescript
interface EditSnapshot {
  id: string
  planId: string
  files: Array<{ filePath: string; contentBefore: string }>
  createdAt: number
}
```

所有修改都有快照，支持一键回滚。
