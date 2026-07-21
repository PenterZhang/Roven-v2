# Runtime 设计

## Runtime 接口

所有 Runtime 实现统一接口（`server/runtime/types.ts`）：

```typescript
interface Runtime {
  readonly name: string
  readonly status: 'idle' | 'initializing' | 'ready' | 'error'

  getCapabilities(): Capability
  initialize(): Promise<void>
  index(rootPath: string): Promise<void>
  search(query: Query): Promise<Result>
  execute(action: Action): Promise<Result>
  subscribe(eventType: string, handler: EventHandler): void
  unsubscribe(eventType: string, handler: EventHandler): void
  destroy(): Promise<void>
}
```

**设计意图**：Planner 只需要知道每个 Runtime 有什么能力（`getCapabilities()`），不需要知道内部实现。

## RuntimeManager

单例注册表（`server/runtime/RuntimeManager.ts`）：

- `register(runtime)` / `unregister(name)` — 注册/注销
- `initializeAll()` / `indexAll(rootPath)` / `destroyAll()` — 批量生命周期
- `getCapabilities()` — 返回所有 Runtime 的能力描述，供 Planner 路由
- `search(runtimeName, query)` / `execute(runtimeName, action)` — 路由调用

## CodeRuntime

**管道**：Scanner → Parser → SymbolIndexer → QueryEngine

| 组件 | 职责 |
|------|------|
| Scanner | 发现项目文件 |
| Parser | ts-morph AST 解析，单 pass 产出 Symbols/References/CallEdges/Dependencies/Assignments |
| SymbolIndexer | 三遍索引管道，增量更新（hash 比较） |
| QueryEngine | findSymbol / findReferences / findCallers / findCallees / findDependencies / findAssignments |
| SymbolCardBuilder | 压缩符号卡（~50 tokens/symbol，115:1 压缩比） |
| UsageResolver | 解析符号使用方式 |
| ComponentRegistry | 识别框架组件（Element UI, Ant Design 等） |

**高级方法**：
- `lookup(entity)` — findSymbol → getSymbolCard → usageResolver → bodyPreview → representativeUsages
- `traceVariable(entity)` — 构建 VariableKnowledge：definition / origin / primaryAssignment / primaryReads / gaps

### VariableKnowledge 事实层

`traceVariable()` 输出代码事实，不负责解释用户问题。Investigate 的问题拆解由 Planner 层的 `QuestionPlanner` 完成。

| 信息 | 内容 | 用途 |
|------|------|------|
| Code Facts | definition / source / assignment / transform | 证明变量真实执行路径 |
| Observed Context | display / consumer / symptom | 对齐 UI、用户感知和症状 |
| Gaps | missing-data-source / missing-transform / missing-semantic | 指导下一轮检索补证据 |

Planner 先固定核心问题和信息层，再把 Runtime facts 编译成上下文，要求 LLM 围绕核心问题做代码层判断。

**存储**：per-project SQLite（`~/.roven/projects/<hash>/symbol.db`）

## GitRuntime

**管道**：GitScanner → GitStore → QueryEngine

| 能力 | 说明 |
|------|------|
| log | 最近 500 commits |
| findCommit | 按 hash 查找 |
| branch | 所有分支 |
| fileHistory | 文件历史 |
| blame | 逐行归属 |
| diff | commit 间差异 |

## 扩展新 Runtime

```typescript
// 1. 实现接口
class MyRuntime implements Runtime {
  readonly name = 'my-runtime'
  getCapabilities() {
    return {
      name: 'my-runtime',
      description: '...',
      queryTypes: ['my-query'],
      actionTypes: ['my-action'],
    }
  }
  // ...其他方法
}

// 2. 注册
import { runtimeManager } from './runtime/index.js'
runtimeManager.register(new MyRuntime())

// 3. ToolExecutor 中添加路由
case 'my-tool':
  return await this.executeMyTool(request)
```

## Runtime 之间的关联

Runtime 之间**不直接依赖**，通过两个间接层关联：

1. **ToolExecutor** — 统一路由入口
2. **ContextBuilder** — 组装多 Runtime 结果为统一 Context

```
ToolExecutor
  ├─ lookup(entity) → CodeRuntime.lookup()
  ├─ trace(entity)  → CodeRuntime.traceVariable()
  ├─ executeGit()   → GitRuntime.search()
  ├─ executeRg()    → spawn('rg', ...)  // OS tool
  └─ fallbackToRg() → Runtime 失败时降级
```
