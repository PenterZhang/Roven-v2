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

## SearchRuntime（Tavily 联网搜索）

**集成方式**：非 Runtime 类，直接在 `chat.ts` / `imessage.ts` 中调用 `TavilySearchRuntime`。

| 组件 | 职责 |
|------|------|
| TavilySearchRuntime | Tavily API 调用、多 query 并行搜索、结果去重合并 |
| EvidenceNeedRouter | LLM 意图分析：判断是否需要联网、来源（local_project / conversation / external_current 等） |
| searchDecision | 静态规则决策（显式搜索指令优先） |

**搜索决策流程**：

```
用户消息
  ↓
decideStaticSearch() — 强规则（/search、/s、联网指令）
  ↓ 不满足
EvidenceNeedRouter — LLM 分析（requiresWeb / source / query）
  ↓
TavilySearchRuntime.search(query) → WebSearchBundle
  ↓
renderWebSearchEvidence() → Markdown 证据块，注入 system prompt
```

**EvidenceNeedSource 类型**：

| 值 | 说明 |
|---|------|
| `local_project` | 项目代码已足够 |
| `local_files` | 本地文件已足够 |
| `conversation` | 对话历史已足够 |
| `general_knowledge` | 通用知识可回答 |
| `external_current` | 需要实时网络信息（新闻/天气/股价等） |
| `external_reference` | 需要参考引用 |
| `unknown` | 路由失败 |

**搜索特性**：
- 新闻类查询支持分 section（AI圈 / 科技圈 / 金融圈），每个 section 单独配额
- 日期约束（今天/昨天/具体日期）自动映射为 Tavily `start_date` / `end_date`
- `8n+1` 帧视频生成规则与此模块无关，仅媒体生成使用
- `requiresWeb=false` 时跳过搜索，节省 Tavily quota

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

## iMessageRuntime

**管道**：IMessageScanner → MessageStore → IMessageSender / IMessageTerminal

| 组件 | 职责 |
|------|------|
| IMessageScanner | 读取 macOS Chat.db，扫描新消息（增量 cursor 机制） |
| MessageStore | 消息去重、Echo 消铃（发送后 60s 内收到同质消息标记为 echo）、草稿管理 |
| IMessageSender | 通过 AppleScript 发送 iMessage |
| IMessageTerminal | tmux session 管理 + 流式输出收集，支持远程启动 Claude Code |

**消息状态机**：

| 状态 | 说明 |
|------|------|
| `new` | 新扫描到的入站消息 |
| `seen` | 已查看 |
| `outbound_echo` | 自己发送的 echoed（发出后 60s 内收到同质消息） |
| `sent` | 已确认送达 |
| `drafted` | 草稿已生成 |
| `failed` | 发送失败 |

**终端远程 Claude（IMessageTerminal）**：

```
用户发 /tm codex
  → IMessageTerminalSessionManager.run()
  → tmux new-session -d -s roven-imessage-{key}
  → tmux send-keys 'codex' Enter
  → 启动轮询（每 2s capture-pane）
  → diffTerminalSnapshot() 增量输出
  → sanitizeTerminalOutput() 清理 ANSI 序列
  → 回调 onOutput() → 通过 iMessage 转发给联系人
```

**定时任务**：
- 支持每天定时发送（`/t 每天 09:00 ...`）
- 任务存 SQLite（`imessage_scheduled_tasks` 表）
- 定时任务Runner 每 60s 检查到期任务并执行

**斜杠命令**：

| 命令 | 说明 |
|------|------|
| `/tm 命令` | 远程运行 tmux 命令（如 `/tm codex` 启动 Claude Code） |
| `/tms` | 查看远程终端状态 |
| `/exit` | 断开终端桥接 |
| `/tmk` | 结束 tmux session |
| `/s 关键词` | 强制联网搜索 |
| `/t 每天 时间 任务` | 创建定时任务 |
| `/tl` | 查看定时任务 |
| `/tc 任务ID` | 取消定时任务 |
| `/m 模型名` | 切换 iMessage 模型 |
| `/pause` | 暂停自动回复 |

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

1. **ToolExecutor** — 统一路由入口（Code/Git）
2. **ContextBuilder** — 组装多 Runtime 结果为统一 Context

**实际架构（非全局 RuntimeManager）**：

```
chat.ts / imessage.ts
  ├─ TavilySearchRuntime     ← 直接调用，非 RuntimeManager
  │   └─ EvidenceNeedRouter  ← LLM 决策是否需要搜索
  ├─ MessageRuntime          ← 直接调用，非 RuntimeManager
  │   ├─ IMessageScanner
  │   ├─ MessageStore
  │   ├─ IMessageSender
  │   └─ IMessageTerminal
  └─ ToolExecutor (CodeRuntime + GitRuntime)
      ├─ lookup(entity)      → CodeRuntime.lookup()
      ├─ trace(entity)      → CodeRuntime.traceVariable()
      ├─ executeGit()       → GitRuntime.search()
      ├─ executeRg()        → spawn('rg', ...)  // OS tool
      └─ fallbackToRg()     → Runtime 失败时降级
```

**注意**：SearchRuntime 和 iMessageRuntime **未注册到 RuntimeManager**，直接在路由层通过 `setCodeRuntime()` / `setGitRuntime()` 注入共享实例，或直接 `new` 实例调用。
