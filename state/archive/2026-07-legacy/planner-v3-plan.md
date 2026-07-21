# Planner V3 开发计划

## 背景

V2 的 Semantic Contract Layer 在真实场景（doctor-dls, convertBs 血糖转换）下暴露了两类问题：

1. **重复展开 + 提取错误**：Semantic Kernel 按 CallSite 提取导致同一函数被重复处理，且 Bug 导致抽到内层调用（toFixed）而非根函数（convertBs）
2. **Reasoning Boundary 缺失**：LLM 用世界知识填补证据空白，把 "×18 系数" 当作 "原始数据是 mmol/L" 的证据，生成了没有 D* 支撑的根因

---

## 问题汇总

| # | 问题 | 根因 | 改动范围 | 难度 |
|---|------|------|----------|------|
| ① | Semantic Kernel 按 CallSite 重复提取，同一函数被展开 6 次 | 无缓存，按节点遍历 | semanticKernel.ts | ★☆☆☆☆ |
| ② | 抽到 toFixed 而非 convertBs | AST 遍历链取最深层 CallExpression | evidenceFormatter.ts / reasoningProtocol.ts | ★★★★☆ |
| ③ | Core Extraction 输出代码行而非语义 | 输出格式设计问题 | semanticKernel.ts | ★★★☆☆ |
| ④ | DataFlow 不经过 Semantic Contract | VariableKnowledge 只有 EvidenceFlowNode | types.ts + evidenceFormatter.ts | ★★★☆☆ |
| ⑤ | Gap Resolver 不使用 Semantic Kernel 闭合 Gap | 架构决策：Gap 只能依赖 resolvedFacts | gapResolver.ts + semanticKernel.ts | ★★★★★ |
| ⑥ | ContextBuilder 不组装 Semantic Contract | 未注入 contract 字段 | evidenceFormatter.ts | ★★☆☆☆ |
| ⑦ | Core Extraction 不是真正的 Semantic Compression | 输出格式缺 Precondition/Assumption | semanticKernel.ts + types.ts | ★★★☆☆ |
| ⑧ | LLM 脑补"原始数据是 mmol/L" | Prompt 缺少 Reasoning Boundary 约束 | reasoningProtocol.ts (SINGLE_SHOT_PROMPT) | ★★☆☆☆ |

---

## 目标架构：两阶段管道

```
┌─────────────────────────────────────────────────────────┐
│                   Structural Layer                       │
│  (静态分析，不依赖 LLM)                                   │
└─────────────────────────────────────────────────────────┘
       │
       ▼
Intent Planner
       │
       ▼
Symbol Resolver ──► Evidence Graph
       │
       ▼
Function Resolver ─► Semantic Kernel Extractor
       │
       ▼
Contract Builder ─► Semantic Kernel Cache（去重）
       │
       ▼
Gap Resolver
       │
       ├──────────► Retrieval（仅补 Contract 缺失）
       │
       ▼
────────────────── Semantic Boundary ────────────────────────
       ▼
Semantic Compression（输出 Contract + Evidence + Gaps）
       │
       ▼
┌─────────────────────────────────────────────────────────┐
│                    Reasoning Layer                       │
│  (LLM 只消费高度压缩的语义，不直接消费源码)                │
└─────────────────────────────────────────────────────────┘
       │
       ▼
Reasoning Guard（结构化约束：Fact / Conditional / Unknown）
       │
       ▼
LLM Reasoning
       │
       ▼
Evidence Verifier
       │
       ▼
Final Answer

Structural Layer 输出：
  - Contract（结构化契约）
  - Evidence（D*/S*/I* 编号）
  - Gaps（OPEN / CLOSED / IRRELEVANT）

Reasoning Layer 输出：
  - 代码事实（Confirmed）：有 D* 支撑
  - 条件推断（Conditional）："如果…则…"形式
  - 未知前提（Unknown）：明确标注缺什么证据
```

---

## 实施计划

### Phase A：Quick Wins（不改架构，立即见效）

#### A1: Semantic Kernel Cache 去重 ✅ 已完成
**改动文件**: `semanticKernel.ts`
**内容**: 加 `Map<functionSymbolId, FunctionSemantic>` 缓存，所有 CallSite 共享一份提取结果
**验证**: convertBs 只有一个 Semantic Kernel 输出，不再重复 6 次

#### A2: Reasoning Boundary Prompt 约束 ✅ 已完成
**改动文件**: `evidenceFormatter.ts`（`renderConstraints()`） + `reasoningProtocol.ts`（`SINGLE_SHOT_PROMPT`）
**内容**:
1. `renderConstraints()` 增加 `REASONING BOUNDARY` 小节，明确禁止事项
2. `SINGLE_SHOT_PROMPT` 增加一条："没有 D* 证据支撑的前提必须保持为 Unknown 或 Conditional"
**验证**: 代码已实现，需真实场景测试 LLM 不再脑补根因

---

### Phase B：Semantic Extraction 修复

#### B1: 提取对象 Bug 修复 🔲 未做
**改动文件**: `evidenceFormatter.ts`（`buildGaps` → `extractBlackboxSemantics` 调用链）
**根因**: 传给 `extractCoreFromFunctionBody` 时取到了内层 CallExpression 而非根函数声明
**状态**: 代码框架已就位（`extractBlackboxSemantics` 函数存在），但 Bug 可能仍存在

#### B2: Semantic Compression 输出格式升级 🔲 未做
**改动文件**: `semanticKernel.ts`（`CoreExtraction` → 新增 `SemanticCompression` 类型）
**内容**: 将 `CoreExtraction`（代码行列表）升级为真正的语义压缩
**状态**: `extractCoreFromFunctionBody` 已实现关键词评分，但输出仍是代码行列表，非结构化 Behavior

---

### Phase C：DataFlow 升级

#### C1: VariableKnowledge 增加 ContractFlow 🔲 未做
**改动文件**: `types.ts`（`VariableKnowledge`） + `evidenceFormatter.ts`
**内容**: DataFlow 链路从 `Function → EvidenceFlowNode` 升级为 `Function → SemanticContract → EvidenceFlowNode`
**状态**: `evidenceFormatter.ts` 中 `formatContext` 已调用 `extractBlackboxSemantics`，但未替换 transform node 为 Semantic Contract

---

### Phase D：Gap Resolver 架构演进

#### D1: Contract Gap 自动关闭 🔲 未做
**选项**: 当前实现采用保守策略（Gap 依赖 resolvedFacts 闭合）

#### D2: Semantic Kernel Cache 全局共享 🔲 未做
**状态**: `extractBlackboxSemantics` 每次调用都重新提取，无缓存

---

## 当前状态总结

| 阶段 | 任务 | 状态 |
|------|------|------|
| A1 | Semantic Kernel Cache 去重 | ✅ 已完成 |
| A2 | Reasoning Boundary Prompt 约束 | ✅ 已完成 |
| B1 | 提取对象 Bug 修复（toFixed vs convertBs） | 🔲 未做 |
| B2 | Semantic Compression 格式升级 | 🔲 未做 |
| C1 | VariableKnowledge ContractFlow | 🔲 未做 |
| D1 | Gap Resolver 架构演进 | 🔲 未做 |
| D2 | 全局 Semantic Kernel Cache | 🔲 未做 |

**核心问题仍存在**：V2 的 8 个问题中，A1/A2 解决，B1~D2 未动。Phase B1（提取 Bug）是关键路径上的第一步。

---

## 冻结文件说明

本次 V3 改动**不涉及**以下冻结模块：

- `server/runtime/runtimes/code/index.ts`（Parser, SymbolIndexer, SymbolCardBuilder, UsageResolver, ComponentRegistry, QueryEngine）
- `server/routes/chat.ts`（buildCodeContext 部分）
- `server/runtime/runtimes/git/`（GitRuntime 全套）

Planner 层文件（`semanticKernel.ts`, `gapResolver.ts`, `contractExtractor.ts`, `evidenceFormatter.ts`, `reasoningProtocol.ts`, `questionPlanner.ts`）不在冻结列表，可正常修改。

---

## 验证标准

每个 Phase 完成后，用同一个测试问题验证：

> "血糖显示十几，但是单位是 mg/dL，是不是有问题？"

**预期 V3 输出格式**：
```
ROOT CAUSE
结论: convertBs 在 unit==1 时执行 ×18 转换 [D6]
条件推断: 若原始值为 mmol/L，则该行为合理；
          若原始值已是 mg/dL，则可能发生重复转换。
          目前没有代码证据证明 report.tir.low_value 的原始单位。[G1]
```

**V2 输出（含 Bug）**：
```
ROOT CAUSE
结论: convertBs 假设原始数据 report.tir.low_value 始终以 mmol/L 为单位提供。
      ← 错误：没有 D* 证据支撑，是 LLM 脑补的世界知识
```

---

## 待确认决策

1. **D1 Gap Resolver**：选项 A（保守）还是选项 B（激进）？
2. **Precondition 字段**：由谁填充？Semantic Kernel 提取时默认 UNKNOWN，还是由 TraversalEngine 读取函数体后填充？
3. **Semantic Compression 输出**：替换 `CoreExtraction` 还是并行存在？
