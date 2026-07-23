# Frozen: Roven Phase 1 Baseline

Frozen on: 2026-07-22

Original path: `state/phase1-baseline.md`

This file is frozen as historical context for the AtA / AiEdit Phase 1 baseline.

# Roven Phase 1 Baseline

Updated: 2026-07-22

This document records the current stop point after the AtA / AiEdit stabilization pass. Treat it as the handoff note before switching to another module.

## Status

Roven AtA + AiEdit has reached a basic usable Phase 1 baseline.

The recommendation is to stop active micro-tuning here and move to the next module. Further changes in this area should be driven by real failure cases or larger planned architecture work, not by open-ended prompt polishing.

## What Is Working

### AtA investigate path

Current live path:

```text
IntentClassifier
  -> QuestionPlanner
  -> EvidenceRequirement
  -> CodeRuntime bounded expansion
  -> EvidenceFormatter
  -> EvidenceGraph
  -> GapResolver
  -> SkillsRuntime
  -> ReasoningProtocol
  -> local model answer
```

For the `report-jingjie` blood sugar unit case, the path is now stable:

- `QuestionPlanner` keeps only explicit user/code anchors such as `isDefaultUnit`.
- It does not hardcode or guess value-side business entities such as `bloodSugarRanges` or `TIR`.
- `EvidenceRequirement` compiles minimum proof slots such as `unit-behavior`, `value-side-flow`, and `input-contract`.
- `CodeRuntime` fills bounded slots from code evidence, e.g. discovers `bloodSugarRanges` from an assignment using `isDefaultUnit`.
- `EvidenceGraph` marks path/frontier gaps structurally.
- `GapResolver` uses graph membership to keep off-path gaps irrelevant.
- Final output points to the current highest-value boundary without claiming a final root cause.

Expected answer shape:

```text
结论先说：现在最该查的是 `report.tir.*_value` 的后端/API 输入业务契约。

为什么：可推导出的最小判定点：`report.tir.*_value` 已进入转换/计算函数 `convertBs` 所在链路，但该输入字段的后端/API 业务契约未知；因此当前应优先检查输入契约是否与已确认的转换/计算行为一致。

下一步：`report.tir.*_value` 这些输入数值字段的业务单位/量纲是什么，是否已经按相关上下文预处理？

依据：
[T1] 转换/计算函数 `convertBs` 的关键执行行为已知。
[T2] `report.tir.*_value` 的后端/外部输入业务单位、量纲或预处理契约未知；当前只知道它作为 number 进入前端链路。
```

### AiEdit / Diff baseline

The current regression set covers:

- deterministic rename;
- deterministic rename with punctuation/backticks/no-space phrasing;
- single-line template replacement;
- multi-file duplicate `watch(() => { getPageSum(); })` target extraction;
- catch-block insertion target extraction;
- function expression target extraction;
- valid block-replacement diff parsing;
- context-backed insertion-only diff normalization;
- context-free insertion-only diff rejection;
- structured diff diagnostics;
- unsafe/oversized patch rejection;
- bare and fenced unified diff detection;
- idempotent rollback;
- dynamic prompt skill selection for edit / lookup / investigate routes.

Current regression command:

```bash
npm run test:ai-edit
```

Latest result: 24 tests passing.

## What Not To Do Next

Do not keep micro-tuning the current AtA output without a concrete failing case.

Avoid:

- adding project/business-specific entity names back into `QuestionPlanner`;
- expanding `SkillsRuntime` into an agentic tool scheduler;
- using LLM-selected skills;
- making broad prompt changes without a regression case;
- reopening DiffEngine behavior without adding or updating a test.

## Known Non-Blocking Issue

The full TypeScript build still has pre-existing errors in `src/stores/chatStore.ts`:

```text
saveVideoToServer is declared but its value is never read.
numFrames does not exist in the current image/video request type.
```

These are not part of the AtA / AiEdit stabilization work, but they still prevent:

```bash
npx tsc -b --pretty false
```

from passing.

## Recommended Next Steps

Because Phase 1 is usable, switch modules now.

If returning to this module later, use this priority order:

1. Fix only real failures found in user testing, and add regression tests first.
2. Generalize bounded evidence-slot filling beyond the current assignment-target expansion.
3. Evolve `EvidenceGraph` from a first-pass in-memory graph into a richer graph that can represent multiple paths and cross-turn retrieval state.
4. Continue moving prompt sections into `SkillsRuntime` only when the boundary is deterministic and tested.
5. Separately fix the `chatStore.ts` TypeScript errors when the frontend/media module is in scope.

## Last Confirmed Commits

Development repo:

```text
Roven-v2: 544f1af Stabilize AtA evidence graph and runtime prompts
```

Conservative repo and remotes:

```text
Roven: 55c4b4a Stabilize AtA evidence graph and runtime prompts
GitHub upstream/main: 55c4b4a
Gitee origin/master: 55c4b4a
```
