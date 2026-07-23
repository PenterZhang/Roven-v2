# Pending Runtime Bugs

Updated: 2026-07-23

This file tracks active bugs discovered after the AtA / AiEdit Phase 1 freeze.

The frozen Phase 1 state remains read-only historical context:

```text
state/archive/2026-07-phase1-freeze/
```

Do not unfreeze or edit archived state unless explicitly requested.

## P1-1 Project Overview Context Loss

Status: open

Scope: Chat path / CodeRuntime context injection / PromptRuntime project context

Discovered case:

```text
User selected a project, then asked:
"看看这个项目？"
```

Observed answer:

```text
Roven says it has not received the project file list or code content,
and asks the user to provide tree output or core files manually.
```

Expected behavior:

When a project is already selected and indexed, Roven should not claim it cannot see the project.

For a project-level overview request, the runtime should provide a bounded project overview context, such as:

```text
project path
project metadata
index status / stats
source roots
representative files
major symbols/components/modules
entrypoint candidates
package/build framework summary
```

Probable cause:

The current chat path only injects strong project context when one of these exists:

```text
edit target context
lookup symbol planner context
investigate evidence context
explicit web search context
```

For a plain project-level request like "看看这个项目", no concrete symbol/entity may be detected.

In that case PromptRuntime may only provide weak project context:

```text
project name
project path
```

That is not enough for the model to answer a project overview, so the model falls back to asking the user to provide files manually.

Architectural interpretation:

This is not a model reasoning issue.

It is a Runtime evidence/context selection issue:

```text
selected project exists
  -> CodeRuntime index exists
  -> user asks project-level overview
  -> no project overview evidence bundle is injected
  -> model correctly reports insufficient visible context
```

Proposed future fix:

Add a bounded ProjectOverview branch in CodeRuntime / PromptRuntime.

Possible minimal implementation:

```text
1. Detect project-level overview intent:
   - "看看这个项目"
   - "分析一下这个项目"
   - "项目结构"
   - "这个项目是做什么的"

2. Build project overview context from runtime/store:
   - metadata detector
   - index stats
   - source roots / scanned file list sample
   - top-level directories
   - representative symbols/components
   - likely entry files

3. Inject this as a dedicated prompt skill:
   - project-overview

4. Make the answer evidence-bounded:
   - say what is known from runtime index
   - say what was not inspected
   - do not ask user for tree when runtime already has indexed project data
```

Test case to add when fixing:

```text
Given selected/indexed project:
User: 看看这个项目？
Expected:
Roven returns a bounded project overview and does not say it cannot see project files.
```

Notes:

This issue may require consulting archived Phase 1 state for prior project-overview behavior, but the archive should remain frozen unless the user explicitly asks to recover old implementation details.

## SearchRuntime Direction

Status: first pass implemented

Scope: Tavily / automatic web-search decision / PromptRuntime evidence injection

Context:

The initial Tavily integration supported explicit prefix triggers such as:

```text
/search ...
联网搜索：...
搜一下 ...
```

This is acceptable as a command entrypoint, but it is not a real automatic web-search capability.

Architecture direction:

```text
User Message
  -> SearchDecisionLayer
  -> SearchRuntime when external evidence is required
  -> PromptRuntime web-search evidence injection
  -> LLM answer
```

Boundary:

`SearchDecisionLayer` decides whether external web evidence is needed.

`SearchRuntime` only executes the search.

Prompt skills should only render/inject search evidence; they should not decide whether to search.

This preserves the AtA principle:

```text
Use the minimum evidence needed for the correct answer.
If external-world evidence is required, search.
If local project evidence is enough, do not search.
```

Current first-pass behavior:

```text
off   -> explicit search prefixes only
force -> search this turn because the user enabled the input search button
auto  -> EvidenceNeedRouter structured model route decides whether external evidence is required
```

Auto mode intentionally does not use expanding keyword/domain word lists.

The current route is:

```text
static command/button gate
  -> EvidenceNeedRouter
  -> TavilySearchRuntime
  -> WebEvidenceFilter
  -> WebCitationOutputFormatter
  -> final model answer
```

`WebEvidenceFilter` splits Tavily results into:

```text
primary
related
rejected
```

Only `primary` results are injected into the final model prompt.

Auto mode skips local project/code-edit questions, including:

```text
看看这个项目
解释 src/App.vue
把 x 改成 y
diff / rollback / terminal log questions
```

Future work:

```text
1. Add a third UI state for auto mode if needed.
2. Add a dedicated web-search-evidence prompt skill instead of injecting raw system context directly in chat route.
3. Add search result cards or citations in UI if source rendering becomes important.
4. Consider moving EvidenceNeedRouter / WebEvidenceFilter prompts into a dedicated runtime skill package.
```

## P2-1 Web Citation Link Inconsistency

Status: known / accepted for now

Scope: SearchRuntime / streaming output citation formatter / Markdown rendering

Observed case:

```text
For web-search answers, some `[Wn]` citation markers become clickable links,
but not all markers reliably become clickable.
```

Current expected direction:

```text
Model should write lightweight source markers such as [W1].
WebCitationOutputFormatter should own URL attachment and remove any trailing source section.
MarkdownRenderer / Electron should open external links in the system browser.
```

What was tried:

```text
1. Prompt-only citation formatting, asking the model to output [W1](url).
2. Citation token injection in the search evidence prompt.
3. Output formatter conversion from [W1] to [W1](<url>).
```

Current conclusion:

The feature is usable enough for Phase 1, but the citation conversion path is not fully reliable.

Do not keep micro-tuning prompt text for this. If revisited, debug from the actual SSE output:

```text
LLM raw token stream
  -> WebCitationOutputFormatter output
  -> persisted assistant content
  -> MarkdownRenderer rendered HTML
```

Likely next useful diagnostic:

```text
Log final accumulated assistant text after citation formatting for web-search turns,
then compare it with the DOM-rendered Markdown output.
```
