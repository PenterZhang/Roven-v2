# Traversal Engine 进度

## 目标

让 Roven 从"建议引擎"变成"执行引擎"：
- ❌ 之前：Traversal 返回线索，LLM 决定下一步
- ✅ 现在：Traversal 自动展开，LLM 只需总结

## 当前运行流程

```
用户消息
    ↓
IntentClassifier（意图分类）
    ↓
提取实体（bloodSugarRanges, isDefaultUnit, ...）
    ↓
对每个实体：
    ├── trace（变量追踪）→ VariableKnowledge
    └── traverseWithRelated（自动路径展开）
            ├── autoExpand() → 读取函数体
            └── findRelatedSymbols() → 从源码中提取相关符号
                    ↓
                对相关符号再 autoExpand()
                    ↓
                输出 nodes（包含函数体）
    ↓
PromptBuilder 构建 Prompt
    ↓
LLM 生成 Investigation Report
```

## 已完成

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

## 已修复问题

**traversalNodes 没有被渲染到 Prompt 里** ✅ 已修复

### 根因

`chat.ts:378` 设置属性名为 `traversal`，但 `promptBuilder.ts:267` 读取的是 `traversalNodes`。

属性名不匹配导致 traversal 数据从未到达 PromptBuilder。

### 修复

`server/routes/chat.ts`:
1. `(context.variableKnowledge as any).traversal = allTraversals` → `traversalNodes`
2. `traversal: allTraversals` → `traversalNodes: allTraversals`
3. 修复多实体时 traversal 节点关联：使用 `traversalByEntity` Map 按实体名关联 traversal 数据到对应的 knowledge 对象

### 验证方法

重启服务器后，日志应显示：
```
[PromptBuilder] buildVariableKnowledgeSections: bloodSugarRanges, traversalNodes=X (不是 null)
```

## 已修复问题

**TraversalEngine rootPath 未设置** ✅ 已修复

### 根因

`ToolExecutor.getTraversal()` 创建 TraversalEngine 时没有设置 rootPath，导致 `readFunctionBody()` 无法读取文件，返回 `undefined`。

### 修复

`server/runtime/planner/toolExecutor.ts`:
1. `getTraversal()` 创建 TraversalEngine 后设置 rootPath
2. `setRootPath()` 同步更新 TraversalEngine 的 rootPath

### 验证方法

重启服务器后，traversal nodes 应包含函数体代码（如 convertBs 的实现）

## 关键代码位置

- TraversalEngine: `server/runtime/core/traversal.ts`
- ToolExecutor: `server/runtime/planner/toolExecutor.ts`
- PromptBuilder: `server/runtime/planner/promptBuilder.ts`
- Chat Route: `server/routes/chat.ts`

## 设计原则

1. **Execution Ownership**：Traversal Engine = brain, LLM = narrator
2. **Auto-Expansion**：看到未验证 → 自动读取，不等 LLM 决定
3. **Related Symbols**：从源码中提取相关符号，自动展开
