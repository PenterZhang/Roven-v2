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

## Investigate 问题锚定

Investigate 先由 `QuestionPlanner` 拆解用户长问题，固定核心问题、信息层和实体优先级，再让 Runtime 收集代码事实。

```
User Message         # 长文本、代码片段、症状描述
  ↓
Question Planner     # 核心问题 + 信息分层 + 实体排序
  ↓
Runtime Facts        # definition / source / assignment / transform / display
  ↓
Evidence Context     # 只组织事实和缺口，不预设根因
  ↓
LLM                  # 围绕核心问题做代码层判断
  ↓
Verifier / Gaps      # 缺信息时阻断 diff
```

### Anti-drift 规则

```
1. 先回答 QUESTION PLAN 的 CORE QUESTION
2. 用户期望规则只能作为待验证信息，不能当作代码事实
3. 先检查代码层：单位选择、值来源、转换函数、展示绑定
4. 关键判断必须引用 D* 或 S* 证据编号
5. 缺少代码事实、展示绑定、数据来源或转换实现时输出 G*，不生成 diff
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
