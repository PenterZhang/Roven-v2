# Roven Current State

Updated: 2026-07-21

This file is the single entry point for the current project state. Older state files were moved to `state/archive/2026-07-legacy/` and should be treated as historical context, not as current truth.

## Current Baseline

Roven has reached a basic usable AtA investigate baseline.

The current investigate path is:

```text
IntentClassifier
  -> QuestionPlanner
  -> CodeRuntime trace / references
  -> EvidenceFormatter
  -> GapResolver
  -> ReasoningProtocol
  -> local model answer
```

The current behavior is acceptable for the `report-jingjie` blood sugar unit case:

- It does not keep blaming or over-analyzing `convertBs`.
- It recognizes that structural and behavior evidence are closed.
- It keeps semantic, contract, and causal closure open when backend field units are unknown.
- It avoids heuristic fixes such as `tir > 100 => force mg/dL`.
- It asks the highest value next question around `report.tir.*_value` unit contract.

Expected answer shape:

```text
Current answerable:
- Frontend evidence can answer that the issue is not an unknown conversion path: `report.tir.*_value` flows through `convertBs` before `bloodSugarRanges`.
- The current smallest decision point is whether the `report.tir.*_value` input-unit contract matches the `convertBs` input assumption.

Most suspicious boundary:
- Based on known frontend evidence, the next highest-value boundary to verify is the backend/API input contract for `report.tir.*_value`; this is not a final root cause.

Minimum evidence:
- Frontend conversion behavior is known.
- Data flow into `bloodSugarRanges` is known.

Minimal missing evidence:
- `report.tir.*_value` physical unit / preprocessing contract is not known from frontend evidence.

Next ask:
- What physical unit do report.tir.*_value fields use, and does the backend/API preprocess them according to bs_unit?
```

## Recent Fixes

### AtA Closure Output

`EvidenceFormatter` now emits:

- `TYPED BOUNDARY FACTS`
- `FEEDBACK / GAPS`
- `KNOWLEDGE CLOSURE STATE`
- `QUESTION REDUCTION`

This prevents the model from treating one closed layer as full closure.

### Typed Boundary Facts

The formatter now separates facts that were previously conflated:

```text
isDefaultUnit display mapping = KNOWN
convertBs behavior = KNOWN
report.tir.*_value physical unit = UNKNOWN
```

This avoids the bad output pattern:

```text
0 是否真的代表 mmol/L 也无法确定
```

The frontend display mapping may be known while backend value unit remains unknown.

### Gap Scope Reduction

Unit contract gaps are now built from the current causal expression path, not from every `report.*` field visible in a multi-line snippet.

For the TIR case:

```text
report.tir.high_value
report.tir.low_value
report.tir.very_high_value
report.tir.very_low_value
```

are grouped as:

```text
report.tir.*_value
```

Side fields such as `report.avg_bloodsugar` and `report.device_bloodsugar_total` should not become blocking gaps unless they are on the current question path.

### Prompt Boundary

`ReasoningProtocol` now instructs the model to:

- read `TYPED BOUNDARY FACTS` first;
- never downgrade `KNOWN` facts into unknowns;
- never upgrade `UNKNOWN` facts into known facts;
- answer with maximum reachable conclusion when semantic/contract/causal closure is open;
- avoid generating a fix diff when closure is open.

Follow-up adjustment:

- The previous six-section audit format was replaced because it made answers rigid and caused over-strong exclusion language.
- The intermediate diagnosis-style format was also replaced because `Unresolved Branches` encouraged possibility-tree enumeration, which conflicts with AtA's minimum-evidence goal.
- When closure is open, the model must answer in four sections: current answerable, minimum evidence, minimal missing evidence, and next ask.
- Confirmed frontend behavior must not be put back into the root-cause candidate pool. For example, once `convertBs` behavior is known, "`convertBs` was not called" is downgraded; however, "`convertBs` business correctness" is still unresolved until the input contract is known.
- "Cannot confirm final root cause" must not degrade into vague output. The answer should still state the current smallest suspicious boundary, e.g. `report.tir.*_value` data contract vs frontend conversion assumption.

### P1-3: Minimal Evidence Answer Protocol

Implemented on 2026-07-20:

- `ReasoningProtocol` now defines AtA as: answer with the smallest necessary evidence set; if not answerable, ask only the question with the highest uncertainty reduction.
- Closure-open answers now use `当前能回答 -> 最小依据 -> 最小缺失证据 -> 下一问`.
- `EvidenceFormatter` now emits `MINIMAL EVIDENCE PROTOCOL`, which explicitly defines the required proof set, answer seed, the single blocking missing evidence, and the exact next ask.
- `EvidenceFormatter` also emits `CANONICAL SYMBOL RENDERING`, a compact list of backtick-wrapped identifiers that the LLM must copy instead of rewriting.
- `QUESTION REDUCTION` now renders only the highest-value question; alternate questions are intentionally hidden unless new evidence changes the minimum blocking gap.
- Goal: preserve AtA epistemic caution while avoiding closure-audit output and possibility-tree enumeration.

Follow-up refinement on 2026-07-21:

- `TypedBoundaryFact` now carries `canonicalText`.
- The minimal proof set is no longer just known facts. It is:
  - Known support
  - Blocking unknown
- `MINIMAL EVIDENCE PROTOCOL` now emits `Required proof set for current answer` and `Answer seed`.
- `ReasoningProtocol` instructs the model to copy Answer seed / canonicalText rather than reinterpret evidence.
- This moves the LLM role from evidence interpreter toward evidence presenter.

### P1-5: Directional Diagnosis for AtA

Implemented on 2026-07-21:

- Minimal evidence output now includes `当前最可疑边界`.
- This section is not a root-cause selection. It is a directional diagnosis: the boundary that should be checked first given the current minimal proof set.
- Closure-open answers now use:
  - 当前能回答
  - 当前最可疑边界
  - 最小依据
  - 最小缺失证据
  - 下一问
- Goal: make Roven useful as an engineering locator, not only as a missing-evidence reporter.
- For the `report-jingjie` case, the expected directional diagnosis is that the next highest-value boundary is the backend/API contract for the incoming `report.tir.*_value` values, while still avoiding a claim that the backend is definitively wrong.

### P0-P2 Implementation Pass

Implemented on 2026-07-20:

- P0-1: `TIR`-style business concepts are now typed as `semantic-entity` instead of `symbol` and are kept as semantic context rather than traced as code symbols.
- P0-2: CodeRuntime now distinguishes query store source (`fresh-index`, `restored-cache`, `stale-cache`, `index-failed`) and logs final SQLite query-store stats separately from incremental index deltas.
- P0-3: GitRuntime now distinguishes `ready`, `unavailable`, and `failed`; non-git projects no longer log Git indexing as complete.
- P1-1: ContextBuilder now accepts `VariableKnowledge` directly and logs `variables=N`, so investigate logs reflect the actual reasoning context.
- P1-2: User expectation rules are now rendered as heuristic expectations, not facts.
- P1-3: EvidenceFormatter now emits compact `CAUSAL PATH FRONTIER`, uses the minimal-evidence answer protocol, and owns canonical symbol rendering through `CANONICAL SYMBOL RENDERING`.
- P1-4: Generic prompts and evidence formatting no longer hardcode the `report-jingjie` unit-conversion case; domain vocabulary is isolated in `domainHeuristics.ts` as weak routing hints.
- P1-6: Humanized Answer Presenter first pass adds a `HUMAN ANSWER SEED` and changes open-answer output from protocol-style five sections to user-facing four sections: conclusion first, why, next step, evidence.
- UI-1: Deleting the current conversation now immediately clears or switches `draftStore` state, including `projectFolder`; deleted conversation project records are also removed from `localStorage` via `removeConversationDraft`.
- UI-2: Pending diff/action proposal cancel now dismisses the proposal by clearing `message.action`; previously the cancel button had no click handler.
- UI-3: Bare unified diffs emitted by the model are now detected as fix proposals, not just fenced diff code blocks. When a fix proposal is attached, the raw diff text is stripped from the assistant message body so the ActionProposal card owns apply / rollback / cancel.
- UI-4: The temporary `fileContext.ts` prompt-injection path was removed. Targeted non-rename edits now start from `CodeRuntime.buildEditContext()`, which returns runtime-selected edit target blocks instead of first-N-line file snippets.
- UI-5: The generic code-edit prompt no longer advertises internal action JSON / `roven-action` output. JSON replacement and natural-language old/new guessing are disabled in the chat route; only valid unified diffs can become fix proposals.
- UI-6: `DiffEngine.validatePatches()` now rejects unsafe fix proposals before they reach the UI, including small tasks that accidentally become large/whole-file diffs.
- UI-7: `DiffEngine` now rejects empty `oldText` edits and context-free insertion-only hunks. Context-backed insertion-only hunks are normalized into safe replacement edits using surrounding lines plus hunk line hints, so small catch-block insertions can still become applyable proposals without re-opening the file-start insertion bug.
- UI-8: Code-edit prompts now tell the model that insertions must be represented as replacing the full located target block, not as insertion-only hunks. The chat UI also strips raw diff/action text even when no valid ActionProposal is created, so invalid diffs do not remain as plain assistant text or get persisted.
- UI-9: Fix-proposal rollback is now idempotent. If the user manually removes an applied fix before pressing rollback, `/api/action/rollback-patches` treats the file as already rolled back instead of returning `Failed to rollback <file>`.
- AiEdit-1: A first-pass CodeRuntime edit branch lives under `server/runtime/runtimes/code/edit/`. It currently supports explicit file-path extraction plus block/line targets for watch blocks, catch/error blocks, function-ish blocks, template lines, style lines, and generic anchor lines. This is an initial Runtime-owned replacement for the deleted `fileContext.ts`旁路, not a complete semantic edit engine yet.
- P2-1: ReasoningProtocol now defaults to a compact prompt path built around `MINIMAL EVIDENCE PROTOCOL`. Full evidence context is available with `ROVEN_FULL_REASONING_PROMPT=1`; full debug logging remains gated behind `ROVEN_DEBUG_PROMPT=1`.
- P2-3: Prompt hard-compact pass reduced the system prompt to short hard rules, removed redundant compact sections, and caps investigate generation with Ollama `num_predict=2048`.
- P2-2: Field paths in gap/question sections are wrapped as code literals, e.g. `report.tir.*_value`.
- Rename-1: Vue SFC rename references are now mapped from absolute `.vue` line numbers to `<script>`-relative line indexes before replacement. This fixes rename diffs that found DB references but only patched the definition file.
- Rename-2: Deterministic rename intent now captures only valid identifiers, including backtick-wrapped names and no-space Chinese phrasing, and ignores trailing punctuation such as `。`. Chat-route rename fallback now emits complete ActionProposal fields.

## Current Known Issues

### P1-4: Domain-Specific Prompt Leakage

Status: implemented first pass on 2026-07-21.

Observed issue:

Some `report-jingjie` / blood-sugar specific examples and heuristics were added directly into generic planner/evidence prompts while stabilizing the unit-mismatch case.

Original examples found in generic code paths included:

```text
convertBs
unit == 1 ? 18 : 1
report.tir.*_value
TIR
mg/dL / mmol/L
tir > 100
```

Why this is a problem:

- The generic AtA framework should not carry a specific app/domain's function names or field paths.
- These examples can bias unrelated projects toward unit-conversion explanations.
- `Canonical Symbol Rendering` and `Answer Seed` should be generic evidence-ownership mechanisms, not hardcoded blood-sugar case fixes.

Current diagnosis:

```text
AtA protocol direction: acceptable
Runtime / planner flow: acceptable
Problem boundary: domain-specific heuristics and generic evidence protocol are mixed together
```

Implemented cleanup:

- Generic prompts now use abstract principles only:
  - behavior known does not imply business correctness;
  - type/number does not imply contract;
  - heuristic expectation is not code evidence;
  - UI display text cannot prove data-layer truth.
- `ReasoningProtocol` no longer mentions `convertBs` or a hardcoded conversion coefficient in its global AtA system prompt.
- `EvidenceFormatter` no longer has a `report.tir.*_value` special case; it now groups sibling metric fields generically, e.g. multiple fields under the same object ending in `_value` become `prefix.*_value`.
- `EvidenceFormatter` no longer hardcodes `unit == 1`, `18`, or `convertBs` in typed facts. Transform behavior facts are generated from extracted core code snippets.
- `SemanticKernel` no longer gives a special score to `18`; it scores generic numeric coefficients / ratio factors.
- Domain-specific vocabulary such as `TIR`, `mg/dL`, and `mmol/L` now lives in `server/runtime/planner/domainHeuristics.ts` as weak routing hints, not as closure evidence.
- Follow-up adjustment: the DERIVED answer seed now composes the current field target and transform label from evidence objects, so the first answer paragraph stays directional without reintroducing case-specific prompt text.

Remaining boundary:

- `domainHeuristics.ts` still contains blood-glucose vocabulary because the current case needs it for question classification and semantic-entity typing.
- Those heuristics must remain non-authoritative: they may guide retrieval/extraction, but must not close semantic, contract, or causal layers.

### P0-1: Semantic Entity vs Code Symbol

Status: implemented first pass.

Observed issue:

```text
FOCUS ENTITIES:
isDefaultUnit, bloodSugarRanges, TIR

TIR trace failed
```

`TIR` is often a UI/business concept, not a code symbol. It should not always go through `findReferences()` as a symbol.

Desired model:

```text
TIR
  -> semantic entity
  -> related code symbols / fields:
     - report.tir
     - bloodSugarRanges
     - UI labels
```

Required change:

- Add entity kind separation: `symbol` vs `semantic-entity` vs `ui-label`.
- Route semantic entities through relation expansion instead of direct symbol trace.

Current implementation:

- `QuestionPlanner` classifies known domain abbreviations such as `TIR` as `semantic-entity`.
- Chat investigate keeps semantic entities as context and skips direct `traceVariable()`.
- Remaining future work: richer relation expansion from semantic entities to code fields beyond the current heuristic.

### P0-2: Runtime Index State Inconsistency

Status: implemented first pass.

Observed issue:

```text
[CodeRuntime] Indexed: 38 files, 0 symbols, 0 refs, 0 call edges, 0 deps, 0 assignments
```

but later:

```text
findReferences(...) -> refs found
traceVariable(...) -> VariableKnowledge found
```

This suggests the logging/index status may not reflect the query store actually used. There may be two state sources:

- runtime indexing status;
- persisted ProjectStore / SQLite cache.

Risk:

- stale cache may be treated as fresh index;
- failed reindex may still answer from old data;
- diagnostics become misleading.

Required change:

- Distinguish `fresh-index`, `restored-cache`, `stale-cache`, and `index-failed`.
- Log the source of query results.
- Do not report `0 symbols` and then silently query a populated cache without explaining the source.

Current implementation:

- CodeRuntime exposes `getIndexState()`.
- Index logs now separate `Indexed delta` from final `Query store ready`.
- Restored SQLite cache logs final query-store stats.
- Remaining future work: surface query source inline with every individual query result if needed.

### P0-3: GitRuntime Failure State

Status: implemented first pass.

Observed issue:

```text
fatal: not a git repository
[Runtime] Git indexing complete
```

This is unsafe state reporting. A failed git index should not be marked complete.

Required change:

- Introduce GitRuntime availability state: `unavailable | failed | ready`.
- Preserve the error reason.
- If git is unavailable, downstream planner must know it is unavailable, not empty.

Current implementation:

- GitRuntime exposes `getIndexState()` with `availability = ready | unavailable | failed`.
- Non-git projects set GitRuntime to unavailable/error and preserve the reason.
- `/runtime/index-sync` returns partial success when code indexing succeeds but git is unavailable.

### P1-1: ContextBuilder Chain Not Fully Trusted

Status: implemented first pass.

Observed issue:

```text
[ContextBuilder] build:
symbols=0
components=0
files=0
searchHits=0
git=0
```

while tracing and references were available before reasoning.

Risk:

- ReasoningProtocol may be receiving custom `VariableKnowledge` directly while `ContextBuilder` appears empty.
- Logs imply a broken or bypassed context path.

Required change:

- Clarify what `ContextBuilder` owns in the online investigate route.
- Either wire traced knowledge into ContextBuilder or stop logging empty ContextBuilder stats as if they represent the final reasoning context.

Current implementation:

- ContextBuilder now has `addVariableKnowledge()`.
- Online investigate uses ContextBuilder for traced VariableKnowledge instead of building an empty context and mutating it afterward.
- ContextBuilder logs include `variables=N`.

### P1-2: Information Layer Types Need Tightening

Status: implemented first pass.

Current layers include:

- core question
- user symptom
- code surface
- user expectation rule
- scope
- raw context

`user expectation rule` can be useful, but it is heuristic. It must not be treated as a fact.

Required change:

- Mark expectation as `hypothesis` or `heuristic`.
- Keep it below code facts and typed boundary facts.
- Prevent it from becoming a root-cause premise.

Current implementation:

- `user-expectation` was replaced by `heuristic`.
- The rendered layer title is now `启发式期望`.
- Reasoning constraints explicitly say heuristic expectations are not facts or interface contracts.

### P1-3: Evidence Graph Still Mostly List-Shaped

Status: implemented first pass.

Current output is improved but still largely list-based:

```text
D1, D2, ...
G1, G2, ...
T1, T2, ...
```

Desired structure:

```text
user symptom
  -> UI display
  -> bloodSugarRanges
  -> convertBs
  -> report.tir.*_value
  -> backend contract
```

Required change:

- Build a causal-path evidence graph.
- Use graph path membership to decide blocking vs irrelevant gaps.
- Let question reduction operate on graph frontier nodes.

Current implementation:

- EvidenceFormatter now renders `CAUSAL PATH FRONTIER`.
- The path highlights display, assignment/source, transform, and frontier contract gap.
- Remaining future work: replace heuristic path rendering with a real graph data structure used by GapResolver.

### P2-1: Token Budget

Status: compact prompt path implemented first pass.

Current prompt can reach about 16k estimated tokens:

```text
context: 2 variables, 2 symbols, 26 gaps, 11317 tokens
prompt total: ~16052 tokens
```

This is not the first blocker now, but it must be addressed after correctness.

Likely fixes:

- Reduce repeated code snippets.
- Render only current causal path.
- Collapse grouped gaps.
- Use typed facts as the primary reasoning substrate and keep source snippets as references.
- Move full prompt logging behind a debug flag.

Current implementation:

- Gap rendering is capped.
- Node snippets render only when they fit the node token budget.
- Full prompt logging requires `ROVEN_DEBUG_PROMPT=1`.
- Causal frontier and typed facts are now the compact primary reasoning substrate.
- `FormattedContext` now returns both `text` (full context) and `compactText`.
- `ReasoningProtocol` defaults to `compactText`, which now includes:
  - question plan / goal;
  - minimal evidence protocol;
  - compact closure status.
- Full context can be restored for debugging or comparison with `ROVEN_FULL_REASONING_PROMPT=1`.
- Logs now report both compact and full estimated token counts.
- In compact mode, extra `OPEN QUESTIONS FOR RETRIEVAL` / closed-gap sections are not appended.
- In compact mode, `TYPED BOUNDARY FACTS`, detailed `QUESTION REDUCTION`, and `ANSWER FORMAT WHEN OPEN` are omitted because `MINIMAL EVIDENCE PROTOCOL` already carries answer seed, minimum evidence, missing evidence, and next question.
- The streaming Ollama investigate call now passes `options.num_predict=2048` via `maxTokens`. A lower 768-token cap was rejected because thinking models can spend the whole budget before emitting final content.
- The global single-shot system prompt was reduced from about 1153 estimated tokens to about 364 estimated tokens.

### P2-2: Reference Formatting Drift

Status: implemented first pass.

Observed output issue:

```text
report.tir.*value
```

should remain:

```text
report.tir.*_value
```

This is a model rendering issue. It can be reduced by wrapping literal field names in backticks in prompt sections.

Current implementation:

- Gap targets, contract fields, and highest-value questions wrap field paths in backticks.
- Example: `report.tir.*_value`.

### P2-4: Dynamic Prompt / Prompt Skills Runtime

Status: proposed, not implemented.

Observed issue:

Prompt injection is currently too coarse:

- ordinary chat can receive the full Action Layer prompt even when no code edit is needed;
- investigate always receives the same single-shot reasoning prompt;
- diff output rules, evidence discipline, action capability, and project context rules are mixed together;
- some requests do not need most of these instructions, which increases prompt tokens and can bias model output.

Proposed direction:

Use a deterministic Prompt Runtime / Prompt Skill Registry before considering model-selected skills.

Desired flow:

```text
User Message
  -> IntentClassifier
  -> TaskProfile
  -> Prompt Skill Runtime
  -> selected prompt sections only
  -> LLM
```

Initial prompt skills:

- `core-grounding`: minimal always-on rules; answer in Chinese, use provided context only, state missing information when needed.
- `evidence-answer`: AtA / investigate rules; minimal proof set, blocking unknown, highest-value next question.
- `diff-output`: only for explicit non-rename code edits with target file context; unified diff rules and no internal JSON.
- `rename-action`: rename intent; should prefer tool/action pipeline and avoid large LLM prompt where possible.
- `lookup-symbol`: symbol explanation / lookup context.
- `project-context`: project metadata / targeted snippets / indexed evidence.

Important boundary:

The first implementation should not let the LLM choose skills. Skill selection should be rule-based from `TaskProfile` fields such as:

```ts
intent: chat | lookup | investigate | edit | rename
needsCodeChange: boolean
needsDiff: boolean
hasEvidenceGraph: boolean
hasExplicitFileContext: boolean
answerMode: minimal | diagnosis | patch
```

Expected benefit:

- reduce unnecessary system prompt tokens;
- keep diff rules out of non-edit answers;
- keep AtA evidence discipline only where relevant;
- make prompt behavior easier to audit and test.

### AiEdit Current Follow-ups

Status: first usable AiEdit / diff baseline plus follow-up guardrails.

Current baseline:

- Rename diff, single-line template replacement, catch-block insertion, rollback/cancel, unsafe patch rejection, and invalid raw diff cleanup are now mostly usable.
- CodeRuntime owns the first-pass edit target selection through `server/runtime/runtimes/code/edit/`.
- LLM should now generate block-replacement unified diffs from runtime-selected targets, not find arbitrary code itself.

Implemented items:

1. `AiEdit-Test-1`: add a minimal regression test set for the edit branch.
   - Status: implemented on 2026-07-21.
   - Command: `npm run test:ai-edit`.
   - Coverage: rename, deterministic rename intent with punctuation/backticks/no-space phrasing, single-line template replacement, multi-file duplicate `watch(() => { getPageSum(); })` target extraction, catch-block insertion target extraction, function expression target extraction, valid block-replacement diff parsing, context-backed insertion-only diff normalization, idempotent rollback after manual fix removal, context-free insertion-only diff rejection with diagnostics, oversized patch rejection, bare/fenced unified diff detection, SkillsRuntime diff-output gating, and diff-rejection-repair selection.
   - Fixture: `server/runtime/runtimes/code/edit/__fixtures__/report-jingjie-mini/`.
   - Follow-up from test results: template/style edit targets now use single-line target snippets to avoid leaking into `<script setup>`, and natural-language function/method names plus simple comparison expressions are extracted as anchors.

2. `AiEdit-Error-1`: surface concrete DiffEngine rejection reasons to the UI.
   - Status: implemented on 2026-07-21.
   - Backend: `DiffEngine.parseUnifiedDiffWithDiagnostics()` returns parse/apply errors; chat SSE emits `diffRejection` when a diff is present but cannot become an ActionProposal.
   - Frontend: `streamChat` and `chatStore` preserve `diffRejection`; invalid raw diffs are stripped and replaced with a message that includes rejection type and the first concrete errors.
   - Current examples: insertion-only hunk, empty `oldText`, oversized patch, old text not found, and no applicable patch.

3. `PromptRuntime-1`: implement deterministic dynamic prompt selection.
   - Status: superseded by `SkillsRuntime-1` on 2026-07-21.
   - Previous runtime: `server/runtime/planner/promptRuntime.ts`.
   - Result: the old function remains as a compatibility wrapper, but selection has moved to Runtime-controlled prompt skills.

4. `SkillsRuntime-1`: implement runtime-controlled prompt skill selection.
   - Status: implemented first pass on 2026-07-21.
   - Runtime: `server/runtime/skills/`.
   - Types: `TaskProfile`, `PromptSkillContext`, `PromptSkill`, `SelectedPromptSkill`, and `SkillsRuntimeResult`.
   - Skills: `core-grounding`, `project-context`, `edit-context`, `lookup-symbol`, `ata-evidence-answer`, `diff-rejection-repair`, and `diff-output`.
   - Selection rule: `SkillsRuntime` selects skills from `TaskProfile` and runtime context only; the LLM does not choose skills.
   - Current chat bridge: `server/runtime/planner/promptRuntime.ts` builds a `TaskProfile` and calls `SkillsRuntime`.
   - Boundary: SkillsRuntime only selects prompt/protocol sections. It must not fetch evidence, execute tools, decide root cause, or perform agentic action planning.

5. `DiffEngine-ContextualInsert-1`: support safe contextual insertion hunks.
   - Status: implemented on 2026-07-21.
   - Problem: local models may still emit unified diffs with only `+` additions even after prompt guidance says to replace the full target block; previously these were rejected and produced no ActionProposal.
   - Fix: if an insertion-only hunk has both leading and trailing context, `DiffEngine` converts it into a normal replacement edit by replacing the surrounding context block with context + added lines + context.
   - Safety boundary: insertion-only hunks without surrounding context remain rejected, and empty `oldText` edits remain invalid.
   - Regression: `npm run test:ai-edit` now covers contextual insertion normalization and context-free insertion rejection.

6. `AiEdit-Persist-1`: persist ActionProposal metadata with messages.
   - Status: implemented on 2026-07-21.
   - Symptom: valid generated diffs were stripped to the fallback text `已生成修改建议。`, but the diff card disappeared after message reload because `message.action` only lived in frontend memory.
   - Backend: `messages.action` JSON column is added through startup migration; conversation message add/update/get now round-trip parsed action metadata.
   - Frontend: `conversationApi` accepts message action data; `chatStore` saves streamed fix actions, rename/ambiguous actions, and later apply/rollback/cancel status changes.
   - Additional fix: chat-route runtime rename proposals now use UI-compatible `source: 'rename'` instead of `source: 'runtime'`.

7. `Lookup-ScopedSymbol-1`: prefer symbol lookup over file metadata when a query contains both a file path and a symbol.
   - Status: implemented on 2026-07-21.
   - Symptom: `解释一下 src/App.vue 里的 convertBs 是做什么的` was classified as lookup entity `src/App.vue(file)`, so Roven only injected file metadata and answered that it could not see `convertBs` code.
   - Fix: `IntentClassifier.extractEntity()` now detects file-path-plus-symbol phrasing and returns the scoped symbol, e.g. `convertBs(symbol)`, before the generic file-path rule.
   - Regression: `npm run test:ai-edit` includes the file-plus-symbol lookup case.

8. `Rename-Deterministic-1`: keep simple rename on the deterministic path.
   - Status: implemented on 2026-07-21.
   - Symptom: `把 getReportDate 改成 RequestReportDate`-style tasks should produce a rename diff card before LLM streaming, but identifier parsing could fall back to AiEdit when names were wrapped in backticks, written without spaces, or followed by punctuation.
   - Fix: deterministic rename patterns now capture identifier tokens instead of `\S+`, so target names remain valid symbols.
   - Additional guard: chat-route simple rename fallback now emits `oldName`, `newName`, `definitions`, `references`, and `edits` in the SSE ActionProposal.
   - Regression: `npm run test:ai-edit` covers plain, no-space, and backtick-plus-punctuation rename phrasing.

9. `FixRollback-Idempotent-1`: make fix rollback tolerate manual user cleanup.
   - Status: implemented on 2026-07-21.
   - Symptom: after applying a fix proposal, manually deleting the generated change and then pressing rollback returned `Failed to rollback src/App.vue` because the reversed edit could no longer find the already-removed `newText` block.
   - Fix: `DiffEngine.rollbackEditsToFile()` now first detects whether every edit is already back at its original `oldText` state; if so, it returns success without writing.
   - Regression: `npm run test:ai-edit` covers normal rollback followed by a no-op/manual-cleanup rollback.

## Near-Term Priority

Recommended order:

1. Keep running `npm run test:ai-edit` before changing CodeRuntime edit extraction, DiffEngine parsing, or PromptRuntime selection.
2. Next improvement candidate: make DiffEngine diagnostics structured error codes instead of display strings if UI needs richer styling/filtering.
3. Next architecture candidate: route more planner/investigate prompt sections through `SkillsRuntime` after the edit path remains stable.

## Archived Files

Historical state files are under:

```text
state/archive/2026-07-legacy/
```

They include older architecture notes, roadmap snapshots, long development logs, traversal progress, variable trace progress, and the previous Planner V3 diagnosis documents.

Use them only for historical context. For current work, start from this file.
