# Planner V3 证据完整但无法收敛问题

## 状态

- 记录日期：2026-07-20
- 性质：Planner V3 架构问题
- 当前动作：仅完成诊断记录，尚未修改业务代码

## 问题现象

Investigate 链路已经能够收集单位选择、变量来源、转换函数、展示绑定等证据，但最终回答仍存在以下问题：

1. 已知前端编码 `0` 表示 `mg/dL`，却无法清楚区分：
   - 单位选择值的编码；
   - 编码代表的单位语义；
   - 后端数值字段的运行时类型；
   - 后端数值字段实际使用的物理单位。
2. 当前端单位映射、转换逻辑和展示绑定均未发现问题，唯一未验证边界只剩后端数据契约时，系统不会输出“后端或前后端契约是当前首要嫌疑”的排除式结论。
3. 模型反而可能提出没有代码证据支持的启发式修复，例如当 `tir > 100` 时强制使用 `mg/dL`。
4. Prompt 中可能出现重复或置信等级不一致的证据，使模型感知到前后冲突。

## 概念混淆

“后端传来的是 `mg/dL` 还是数字”混合了两个不同维度：

| 维度 | 示例 |
|------|------|
| 数据表示类型 | `number`、数字字符串、对象 |
| 物理单位语义 | `mg/dL`、`mmol/L` |

一个后端字段可以同时是 `number` 类型，并以 `mg/dL` 为单位。

当前证据主要以自由文本 `expr/code/note` 表示，没有规范化为带 subject、property、value、scope 和 provenance 的事实。因此以下事实容易被错误合并：

```text
unitSelector.value = 0
unitSelector.encodedMeaning = mg/dL
report.tir.high_value.runtimeType = number
report.tir.high_value.physicalUnit = UNKNOWN
```

其中 `0 → mg/dL` 只证明前端控制值或展示分支的含义，不能自动证明后端数值字段的原始单位。

## 当前在线链路

实际 investigate 路径为：

```text
QuestionPlanner
  → ToolExecutor.trace
  → EvidenceFormatter
  → GapResolver
  → 单次流式 LLM
  → 文本解析 / Diff 检测
```

仓库中虽然存在以下模块，但没有接入当前在线链路：

- `EvidenceMerger`
- `ConvergenceEngine`
- `EvidenceValidator`
- `StreamingValidator`

因此当前 Planner 本质上仍是高级 Context Builder。证据解释、冲突解决、候选排除和修复设计仍由一次自由生成的 LLM 同时承担。

## 根因一：Gap Resolver 没有消费 Runtime 事实

`ReasoningProtocol.runStreaming()` 当前固定传入空对象：

```ts
const resolvedFacts: ResolvedFacts = {}
const gapResult = resolveGaps(gaps, resolvedFacts, coreQuestion)
```

而 `GapResolver` 关闭 Gap 的依据正是 `resolvedFacts`。

结果是：

```text
Runtime 已找到证据
  → EvidenceFormatter 把证据展示给 LLM
  → 证据没有被编译为 resolvedFacts
  → GapResolver 无法确认任何缺口已关闭
  → 确定性状态与 Prompt 中的事实脱节
```

系统因此会出现“LLM 看到了证据，但 Planner 状态仍认为证据未知”的情况。

## 根因二：缺少排除式收敛

期望的推理应当是：

```text
前端单位映射已验证
+ 转换函数已验证
+ 展示绑定已验证
+ 前端数据路径已验证
+ 症状仍然存在
= 前端候选被逐项排除
= 未验证边界只剩后端数据契约
= 后端数据或前后端契约成为当前首要嫌疑
```

这里的结论不是“已经证明后端实现有 Bug”，而是：

> 现有证据没有发现前端单位选择、转换或展示绑定错误。当前唯一未验证的关键边界是后端返回字段的单位契约，因此问题目前最可能位于后端数据或前后端契约不一致；在获得后端响应样本或接口定义前，不能断言具体后端实现错误。

当前 `ConvergenceEngine` 虽然定义了竞争候选和 `CausalBoundary`，但没有参与在线推理，所以系统不会确定性地产生这种“最强剩余候选”。

## 根因三：缺少冲突模型

当前 `EvidenceGap` 主要表达：

- `missing-data-source`
- `missing-transform`
- `missing-semantic`
- `missing-evidence`

但不能表达：

- `conflicting-evidence`
- `semantic-scope-mismatch`
- `encoding-vs-unit-conflict`
- `frontend-contract-vs-backend-contract`

系统无法判断两条证据是：

1. 真正描述同一个 subject/property/scope 的冲突；
2. 分别描述编码、类型或单位的不同事实；
3. 一条是代码事实，另一条只是用户观察或推断。

冲突目前只是同时出现在 Prompt 中的两段文字，最终仍由 LLM 自行裁决。

## 根因四：修复建议没有证据准入门槛

系统 Prompt 虽然要求“证据不足时不要生成 diff”，但在线路径没有调用 `EvidenceValidator` 或 `StreamingValidator`。

流式响应结束后，只要：

- 输出没有被简单文本解析标记为 rejected；
- 输出包含 ` ```diff `；

系统就会尝试生成 ActionProposal。

因此模型可能用领域常识填补未知契约：

```text
后端单位未知
  → 大于 100 的数值通常像 mg/dL
  → 用 tir > 100 猜测单位
  → 在前端增加强制校验
```

该方案没有 D* 代码事实或后端契约支持，属于启发式猜测，不应进入 Fix 阶段。

Review Gate 目前只能保证“用户确认后才写文件”，不能保证“提案本身有足够证据”。

## 根因五：S* / I* 证据重复

`EvidenceFormatter` 当前把 `strong-inference` 同时放入：

- `confirmedSemantic`，编号为 S*；
- `strongInfSemantic`，编号为 I*。

同一条证据可能以两个不同等级重复出现在 Prompt 中。这会造成：

- 重复上下文；
- 证据编号漂移；
- 同一事实具有两个置信等级；
- 模型感知到前后矛盾。

## 根因优先级

1. 在线路径没有接入确定性的收敛与验证层。
2. `resolvedFacts` 永远为空，Gap 无法消费已有证据。
3. 事实模型没有拆分 encoding、runtime type、physical unit、scope 和 provenance。
4. 没有冲突对象及冲突裁决阶段。
5. Fix 没有证据准入门槛，启发式方案可进入 ActionProposal。
6. `strong-inference` 被重复编号为 S* 和 I*。

## 与 Planner V3 计划的关系

V3 的 B1（提取对象修复）和 B2（Semantic Compression）可以改善证据质量，但不足以单独解决本问题。

完整的缺失链路是：

```text
Typed Facts
  → Scope-aware Conflict Resolution
  → resolvedFacts
  → Gap Closure
  → Candidate Elimination
  → Ranked Remaining Cause
  → Fix Eligibility
  → LLM Narration
```

V3 目标应当进一步明确：Planner 负责确定性的证据状态、冲突状态、候选排除和修复资格；LLM 只负责解释已经收敛的结果，不再自行决定事实是否冲突或某个未知契约是否可以用启发式规则代替。

## 后续修复边界

后续处理该问题时，应先验证并分别解决：

1. 修正 S*/I* 重复分类。
2. 将 Runtime 已确认事实编译为 `resolvedFacts`。
3. 引入带 scope 的 Typed Fact，至少拆分编码含义、运行时类型和物理单位。
4. 让冲突成为一等数据结构，而不是 Prompt 文本。
5. 将竞争候选与排除边界接入在线链路。
6. 在生成 Fix 或 ActionProposal 前增加确定性的 Fix Eligibility 校验。
7. 未确认后端契约时，只允许输出“当前首要嫌疑 + 待验证边界”，禁止生成基于数值阈值猜单位的修复。

