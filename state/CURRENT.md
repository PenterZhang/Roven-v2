# Roven Current State

Updated: 2026-07-23

The previous AtA / AiEdit Phase 1 state has been frozen.

Frozen snapshot:

```text
state/archive/2026-07-phase1-freeze/
```

Historical legacy snapshot:

```text
state/archive/2026-07-legacy/
```

Treat all files under `state/archive/` as read-only historical context unless explicitly asked to audit or recover old decisions.

## Current Focus

The active module is now:

```text
iMessage Runtime P1
```

DocsRuntime planning is paused. The current short-term work moved to local macOS iMessage integration.

iMessage P0 completed scope:

```text
read-only detection
Messages database access check
recent text message preview
settings persistence under ~/.roven/config.json
no automatic send/reply by default
```

iMessage P1 current scope:

```text
read-only polling listener
ROWID cursor dedupe
incoming-message-only filtering
contact whitelist filtering
settings panel preview of newly captured messages
still no automatic send/reply
```

iMessage P2 draft scope:

```text
optional reply draft generation for newly captured messages
uses the currently selected Roven model
drafts are displayed under the captured iMessage
no automatic send/reply
```

Latest iMessage flow adjustment:

```text
whitelist-first flow
each whitelisted sender maps to a fixed imessage-* conversation
iMessage conversations are visually distinct in the sidebar
iMessage conversations are protected from deletion in UI and API
incoming iMessages are appended into the sender-specific conversation
generated drafts are pushed into that conversation input draft
normal AI send is disabled inside imessage-* conversations until real iMessage sending is implemented
user must still explicitly send later when the iMessage sender is added
```

MessageRuntime refactor:

```text
iMessage is now routed through MessageRuntime
system Messages chat.db is only a read-only source
Roven mirrors scanned messages into ~/.roven/data/message-runtime.db
MessageRuntime owns cursor, inbound/outbound direction, status, draft status
/api/imessage remains as a compatibility route but no longer uses direct chat.db polling as state
outbound/self messages are stored as outbound_echo and do not trigger processing
poll returns only inbound new messages after store filtering
```

Message listener self-message policy:

```text
self-sent iMessages can be recorded as is_from_me=1 in Messages DB
MessageRuntime stores those as outbound_echo at source-ingest time
outbound_echo is still allowed to match contact profiles and enter the normal contact conversation flow
this supports sending iMessage to yourself as if the sender were another contact
infinite loop prevention must be based on a future Roven-sent registry, not by rejecting all is_from_me=1 rows
contact whitelist matching normalizes phone/email-like strings to reduce +86 / punctuation mismatch
settings panel reports when new messages were scanned but filtered by whitelist
```

MessageRuntime contact binding:

```text
iMessage whitelist is no longer a raw string list in the UI
settings now uses contact profiles: display name, phone, email
MessageRuntime matches incoming handles against phone/email aliases
Roven conversations are created by display name, not by raw phone/email handle
adding a profile can merge old imessage-* conversations for phone/email aliases into the display-name conversation
this fixes the one person / two accounts / two conversation windows bug
```

MessageRuntime text extraction:

```text
macOS Messages rows may store body in attributedBody while message.text is empty
IMessageScanner now reads both message.text and attributedBody
debug output includes textSource so failures can be separated into source DB, mirror DB, and contact matching issues
Foundation class-name extraction artifacts such as NSAttributedString are filtered from scanner, mirror DB, and persisted imessage conversation messages
iMessage conversation bubbles render with a dedicated header/body layout to avoid display-name line breaks like "自\n己"
```

MessageRuntime sent registry:

```text
message_sent_registry is now the boundary for preventing iMessage reply echo loops
when Roven sends an iMessage, the send path should first record source+handle+text in the sent registry
later, if Messages DB exposes the same is_from_me=1 row, MessageRuntime marks it as status=sent instead of outbound_echo
normal self-sent messages are still allowed: is_from_me=1 rows that do not match sent registry remain outbound_echo and can enter contact-profile matching
matching is intentionally conservative: same source, normalized handle, normalized text, and non-expired pending registry entry
debug output includes recent sent registry entries
```

MessageRuntime manual send:

```text
iMessage conversations now allow manual send from the normal input box
frontend sends POST /api/imessage/send with contactName and text instead of entering the normal chat/model route
backend resolves contactName through imessage.contactProfiles, preferring phone then email, and falls back to the contactName as handle
backend sends through macOS Messages via osascript and then records the sent message in message_sent_registry
after successful send, frontend appends a local user message to the iMessage conversation and clears the draft
auto-reply is still not enabled; all sending is user-confirmed/manual
send route now records sent registry before osascript to avoid a race where Messages writes the outgoing row before registry exists
MessageRuntime also reconciles existing outbound_echo rows against pending sent registry entries, so already-scanned echoes can be corrected to sent
current pause point: real phone receives sent iMessage, but sent registry can remain pending; debug was expanded with sentRegistryDebug candidates to determine whether the Mac Messages DB/mirror DB contains a matching outbound row, whether text/handle mismatches, or whether cursor scanning missed it
```

DocsRuntime plan remains available at:

```text
state/docsruntime-plan.md
```

## Baseline Before Switch

AtA + AiEdit Phase 1 is considered usable and paused.

Last confirmed development commit:

```text
Roven-v2: 544f1af Stabilize AtA evidence graph and runtime prompts
```

Last confirmed conservative repo / remote commit:

```text
Roven: 55c4b4a Stabilize AtA evidence graph and runtime prompts
GitHub upstream/main: 55c4b4a
Gitee origin/master: 55c4b4a
```

Do not continue micro-tuning the AtA/Search citation output path without a concrete failing case and formatter/DOM regression test.

## Known Non-Blocking Issue

The full TypeScript build still has pre-existing errors in `src/stores/chatStore.ts`:

```text
saveVideoToServer is declared but its value is never read.
numFrames does not exist in the current image/video request type.
```

These are unrelated to the DocsRuntime planning handoff.

## Pending Runtime Bug Log

Active and newly discovered runtime issues are tracked in:

```text
state/pending-runtime-bugs.md
```

The current important pending issue is project overview context loss: after a project is selected, a plain request like "看看这个项目" can still produce "I cannot see the project files" because the chat path does not inject a project overview when no symbol/entity is detected.

Search citation inconsistency is also recorded there as accepted-for-now.
