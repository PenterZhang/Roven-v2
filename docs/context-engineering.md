# Context Engineering

## 核心原则

> Runtime 可以无限丰富，但 Prompt 必须保持极简。
>
> 本地模型的瓶颈是 Prefill（读 Prompt），不是 Generate（生成回答）。
> Prompt 越长，Prefill 越慢。PromptBuilder 是一个"选择器"，不是"格式化器"。

## Token Budget 系统

### 按 Intent 分配预算

| Intent | Budget (tokens) | 说明 |
|--------|----------------|------|
| `lookup` | 300 | 单符号查找，极简 |
| `search` | 400 | 搜索结果 |
| `investigate` | 3000 | 变量追踪，需要展示证据链 |
| `compare` | 1500 | 对比 |
| `rename` | 200 | 重命名确认 |
| `explain` | 500 | 解释 |

### Section 优先级

每个 context section 有 `priority`（数字越小越优先）和 `trimmable` 标志：

| 优先级 | 内容 | 可裁剪 |
|--------|------|--------|
| 1 | 符号定义（name, kind, file:line） | ❌ |
| 2 | 函数体预览 (bodyPreview) | ✅ 按行截断 |
| 3 | 代表性调用 (representativeUsages) | ❌ |
| 4 | 调用者列表 (callers, top 5) | ❌ |
| 5 | 引用统计 (ref count, file count) | ❌ |
| 6 | 消费模块 (consumers) | ❌ |
| 7 | 项目元数据 (framework, UI lib) | ❌ |

### 裁剪策略

```
1. rules 文本（ANSWER_RULES / INVESTIGATE_RULES）不计入 budget
2. 按优先级从高到低加入
3. 超预算时：
   a. 先缩短 trimmable sections（body preview 按行截断）
   b. 再丢弃低优先级 sections
   c. 至少保留 20 tokens 给 trimmable section
```

## Symbol Card 压缩

**压缩比**：115:1，~50 tokens/symbol

```
原始：完整函数体 + 所有引用 + 所有调用者
压缩：签名 + 定义位置 + 引用统计 + Top-5 消费模块
```

## Variable Knowledge 渲染

investigate 意图的特殊渲染顺序（按信息密度）：

```
⭐ Origin（值的真正来源）
⭐ Primary Assignment（最关键的赋值点）
⭐ Primary Reads（最关键的读取点）
Other Assignments（补充）
Other Reads Count（统计）
```

模型天然先读前面的内容，所以最重要的放最前。

## History 截断

前端限制：
- 最近 6 条消息
- 每条最长 4000 字符

## 项目元数据检测

`metadataDetector.ts` 读取 `package.json`，输出紧凑的元数据字符串：

```
框架: Vue 3 | UI: Element Plus | CSS: SCSS | State: Pinia | Build: Vite | TS: true
```

带缓存，同一项目只检测一次。
