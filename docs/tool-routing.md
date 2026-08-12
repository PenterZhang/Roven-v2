# Tool Routing Policy

## 当前路由策略

ToolExecutor（`server/runtime/planner/toolExecutor.ts`）根据意图和实体类型选择工具：

```
请求进入
  │
  ├─ entity.kind === 'component'
  │   → CodeRuntime.lookup()
  │   └─ 失败 → rg 搜索
  │
  ├─ intent === 'investigate'
  │   → CodeRuntime.traceVariable()
  │   └─ 失败 → CodeRuntime.lookup()
  │       └─ 失败 → rg 搜索
  │
  ├─ intent === 'lookup'
  │   → CodeRuntime.lookup()
  │   └─ 失败 → rg 搜索
  │
  ├─ intent === 'git'
  │   → GitRuntime.search()
  │
  └─ 默认
      → rg 搜索
```

## Chat 路由（搜索决策）

`chat.ts` 中有独立的搜索决策管道，在 ToolExecutor 之前运行：

```
用户消息
  ↓ webSearchMode = 'auto' | 'force' | 'off'
decideStaticSearch() — 强规则（"联网搜索"、"最新" 等关键词）
  ↓ 命中 → decision='search'
TavilySearchRuntime.search()
  ↓ 未命中 且 mode='auto'
EvidenceNeedRouter — LLM 判断 requiresWeb / source / query
  ↓ requiresWeb=true
TavilySearchRuntime.search()
  ↓ requiresWeb=false 或 mode='off'
跳过搜索，继续 Planner 管道
```

## iMessage 路由（独立体系）

`imessage.ts` 是独立的路由体系，不经过 ToolExecutor：

```
轮询消息
  ↓
resolveIMessageCommand() — 斜杠命令（/tm, /s, /t, /m 等）
  ↓ 匹配
内置命令处理（Terminal / Search / Task / Model）
  ↓ 不匹配斜杠
generateDraft() — LLM 生成回复草稿
  ├─ buildSmartSearchEvidence() — 联网搜索（EvidenceNeedRouter）
  └─ callReplyModel() — 本地 Ollama / 在线 API
  ↓
IMessageSender — 发送 iMessage
```

## Fallback 链

```
Runtime query → 失败 → rg 搜索 → 失败 → 返回空结果
```

rg（ripgrep）是最后的 fallback，作为 OS tool 调用，不是 Runtime。

rg 配置：
- `--json` 输出
- `--max-count 20`
- 类型过滤：`*.{ts,tsx,js,jsx,vue,css,scss}`

## 目标路由策略

```typescript
interface RoutingPolicy {
  // 基于意图的路由
  intentRoutes: Map<IntentType, ToolChain>

  // 基于能力的路由（Runtime 声明自己能做什么）
  capabilityRoutes: Map<string, RuntimeName>

  // Fallback 链
  fallbackChain: ToolName[]

  // 并行策略
  parallelStrategy: 'first-success' | 'all' | 'fastest'
}
```

### 路由决策因素

| 因素 | 说明 |
|------|------|
| Intent | lookup → 精确查找；investigate → 变量追踪；explain → 摘要 |
| Entity Kind | component → 组件查找；symbol → 符号查找；file → 文件查找 |
| Runtime Status | not ready → fallback 到 rg |
| Confidence | 高 → 直接路由；低 → 多工具并行 |
| Cost | 优先低成本工具（AST index），高成本工具（LLM call）最后 |

### 并行策略

- **first-success**：多个工具并行，第一个成功的结果返回
- **all**：所有工具都执行，结果合并
- **fastest**：竞速，最快返回的结果胜出
