# LLM 集成

## 双通道接入

| 通道 | 协议 | 典型后端 | 用途 |
|------|------|----------|------|
| Ollama | NDJSON stream (`/api/chat`) | 本地模型 (qwen, llama) | 离线推理、隐私场景 |
| OpenAI-compatible | SSE stream (`/chat/completions`) | OpenAI, DeepSeek, SiliconFlow | 在线推理、强模型 |

两条通道在 `server/routes/chat.ts` 统一封装，前端通过 `provider` 字段切换。

## 流式架构

```
Frontend (streamChat.ts)          Backend (chat.ts)
       │                                │
       │ POST /api/chat                 │
       ├──────────────────────────────► │
       │                                │── Planner Pipeline
       │                                │── 注入 system prompt
       │                                │
       │ ◄──── SSE stream ─────────────┤── fetch → LLM
       │  data: {content, thinking}     │    (逐 chunk 转发)
       │  data: {done, action?}         │── 流结束时检测 diff
```

### 关键设计

- **增量流式**：后端不缓冲，每收到 chunk 立即 SSE 转发
- **Thinking 分离**：支持 `reasoning_content` / `reasoning` 字段
- **中断处理**：前端 AbortSignal → 后端 AbortController
- **Diff 检测**：流结束时检测 `--- a/`，触发 DiffEngine

### 协议差异

**Ollama (NDJSON)**：
```
{"message":{"content":"Hello"},"done":false}
{"message":{"content":" world"},"done":false}
{"message":{"content":""},"done":true}
```

**OpenAI (SSE)**：
```
data: {"choices":[{"delta":{"content":"Hello"}}]}
data: {"choices":[{"delta":{"content":" world"}}]}
data: [DONE]
```

## Investigate 双链路

Investigate 不再依赖严格四段式输出或 JSON mode，而是由 Runtime 先构造双链路证据，再交给 Evidence Compiler 压缩成上下文。

```
Data Flow Chain      # 代码/变量真实执行路径
  ↓
Semantic Flow Chain  # UI / 用户感知 / 症状
  ↓
Evidence Compiler    # 合并成 prompt context
  ↓
LLM                  # 只做链路对齐和结论
  ↓
Feedback / Gaps      # 缺什么证据
```

### Anti-hallucination 规则

```
1. 关键判断必须引用 D* 或 S* 证据编号
2. 不得把 UI 展示文本反推成数据真实取值
3. 不得把用户症状当成代码事实
4. 任一链路断开时输出 G* 缺口，不生成 diff
5. 只有 Data Flow 与 Semantic Flow 闭环时才给确定根因和修复
```

## Action Prompt

当关联了项目时，system prompt 注入 Action Layer 能力提示：

```
你是一个代码修改助手。你可以直接修改用户的代码。
当用户要求修改代码时，直接输出修改指令：
```roven-action
{"action":"rename","oldName":"原名","newName":"新名"}
```
系统会自动查找所有引用并执行修改。
```

## History 管理

- 前端截断：最近 6 条消息
- 每条最长 4000 字符
- system prompt 在最后一条用户消息前插入
