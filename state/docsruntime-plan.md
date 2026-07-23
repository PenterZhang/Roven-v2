# DocsRuntime Plan

Updated: 2026-07-22

This is the active planning document after freezing the AtA / AiEdit Phase 1 state.

## Positioning

DocsRuntime is a local document static analysis runtime.

It should not be implemented as ordinary document RAG.

Core principle:

```text
Runtime reads, structures, searches, calculates, and writes.
LLM only explains, summarizes, or polishes the final human-facing content.
```

Target pipeline:

```text
Local files
  -> DocsRuntime index
  -> DocumentKnowledge DB
  -> Evidence / reference / quantity / table / relation query
  -> Safe write / generate actions
  -> Human-facing answer
```

## Scope

No online document integrations in v1.

Supported first-pass formats:

```text
docx
xlsx
csv
txt
md
text-extractable pdf
```

Unsupported in v1:

```text
OCR
scanned PDF
image-only PDF
online Google Docs / Office docs
complex financial audit
full embedding-first RAG
```

For scanned/image-only PDFs, return a clear refusal:

```text
该 PDF 主要是图片/扫描内容，当前版本不支持 OCR，无法可靠分析。
```

## Core Capabilities

### Read

Parse local documents into a structured knowledge system:

```text
Document
DocNode
DocSection
DocParagraph
DocTable
DocRow
DocCell
DocEvidence
DocEntity
DocEntityMention
DocQuantity
DocClaim
DocRelation
DocReference
```

Every node must preserve location metadata:

```text
filePath
docType
page
sectionIndex
paragraphIndex
tableIndex
rowIndex
columnIndex
sheetName
cellAddress
text
```

### Evidence Boundary

Evidence is a first-class object.

Every extracted entity, quantity, claim, relation, and reference must be traceable to evidence:

```text
DocEvidence
  documentId
  nodeId
  sourceLocation
  originalText
  extractionMethod
  confidence
```

This is the AtA boundary for DocsRuntime: if the runtime cannot point to where a fact came from, the fact must not be treated as proven.

### Reference

`DocReference` must be available before complex claims/relations.

Without references, entity mentions are only scattered labels. With references, DocsRuntime can track the same object across pages, tables, and sections:

```text
Entity: 水泥
  -> page20: 型号
  -> page80: 数量
  -> page120: 金额
```

P0 reference relation types can stay simple:

```text
same_entity
nearby_quantity
same_table_row
same_section
```

### Quantity

`DocQuantity` must preserve both physical dimension and business meaning:

```text
rawText
value
unit
normalizedValue
normalizedUnit
dimension
quantityType
status
confidence
```

Examples:

```text
500 吨
dimension = weight
quantityType = material_amount

100 万元
dimension = currency
quantityType = project_cost
```

Uncertain language must not become a hard fact. For example:

```text
预计采购水泥约 500 吨
```

should be extracted with:

```text
status = estimated
confidence = medium
```

### Summarize / Query

Example:

```text
来看看水泥有多少吨？
```

Expected runtime behavior:

```text
match entity/material name
find nearby or same-row quantities
normalize units
deduplicate
sum
return evidence list
```

Expected answer style:

```text
结论：水泥合计 128.5 吨。

依据：
- xxx.docx，第 12 页，表 3，第 4 行：水泥 50 吨
- xxx.xlsx，Sheet1!B12:D12：普通硅酸盐水泥 78.5 吨

未计入：
- “水泥砂浆”出现 3 处，但不是水泥重量，未计入。
```

Evidence location is required for quantity/summary answers.

### Write

Writing directly modifies the original file.

Backup is mandatory before every write.

Backup location:

```text
.roven/backups/
```

Write flow:

```text
1. create backup
2. write temporary file
3. validate temporary file can be opened/read
4. replace original file
5. return backup path and edit summary
```

P0 write actions:

```text
xlsx: detect amount/quantity/subtotal/total columns and insert SUM formulas
docx: polish selected paragraphs or sections while preserving basic structure
```

### Generate / Merge

P0 generate actions:

```text
merge multiple docx files into a new docx
merge or summarize multiple xlsx/csv files into a new xlsx
generate a new docx from runtime-backed summaries
```

Generation creates new files; it does not overwrite source files.

## Storage

Use a local SQLite database first:

```text
.roven/docs.db
```

Suggested tables:

```text
documents
doc_nodes
doc_evidence
doc_tables
doc_cells
doc_entities
doc_entity_mentions
doc_quantities
doc_claims
doc_relations
doc_references
doc_index_state
```

Do not load all parsed document objects into memory during query time.

Avoid full paragraph embedding in P0. Use deterministic indexes first:

```text
keyword index
entity index
quantity index
table/cell index
relation/reference index
```

## Implementation Order

Recommended P0 sequence:

1. Parser + Document AST.
2. SQLite schema + Evidence boundary.
3. Entity / Quantity / Reference extraction.
4. Query path for material + quantity aggregation.
5. Claim / Relation extraction.
6. Backup system.
7. `xlsx` SUM formula write action.
8. `docx` paragraph/section polish write action.
9. Merge/generate actions.
10. Chat/UI route integration.

## Implementation Plan Options

Choose one route before implementation starts.

### Plan A: Foundation First

Goal: build the durable DocsRuntime base before user-facing actions.

```text
1. DocsRuntime skeleton
2. file scanner
3. SQLite schema
4. Document AST types
5. docx/xlsx/csv/txt/md/pdf-text parsers
6. DocEvidence persistence
7. basic index state
```

Best when: correctness and future extensibility matter more than immediate visible features.

### Plan B: Quantity Query First

Goal: quickly validate the core “水泥有多少吨” value path.

```text
1. DocsRuntime skeleton
2. minimal docx/xlsx parser
3. DocEvidence + DocEntity + DocQuantity + DocReference schema
4. material/quantity extractor
5. unit normalization
6. evidence-backed quantity aggregation
7. regression: “水泥有多少吨？”
```

Best when: we want the first user-visible DocsRuntime capability quickly.

### Plan C: Excel Write First

Goal: prioritize practical write action for accounting-style spreadsheets.

```text
1. DocsRuntime skeleton
2. xlsx parser
3. backup system
4. table/header detector
5. amount/quantity/subtotal/total detector
6. SUM formula writer
7. original-file overwrite with backup
8. regression: “给金额列加合计公式”
```

Best when: write/edit value is more urgent than document analysis depth.

### Plan D: Full P0 Slice

Goal: implement a thin vertical slice across read, query, write, and generate.

```text
1. DocsRuntime skeleton
2. schema
3. docx/xlsx parsers
4. evidence/entity/quantity extraction
5. material quantity query
6. backup
7. xlsx SUM write
8. docx merge
9. chat route integration
```

Best when: we want to validate end-to-end UX, but it carries the highest implementation risk.

## First Regression Cases

Use these as the initial test set:

```text
1. docx: “水泥有多少吨？”
2. xlsx: “金额合计是多少？”
3. xlsx: “给金额列加合计公式。”
4. docx: “润色这份文档。”
5. multiple docx: “合并成一个文件。”
6. scanned PDF: reject with no-OCR message.
```

## Boundary Rules

Do not:

- let the LLM scan full documents directly;
- overwrite files without backup;
- silently process scanned PDFs as if text were available;
- add online document integrations in v1;
- start with embedding-first RAG;
- do complex financial audit in P0.

Do:

- preserve evidence locations;
- keep document writes runtime-owned;
- return backup paths after writes;
- keep LLM output grounded in runtime evidence;
- extract only verifiable knowledge, not every possible interpretation;
- add regression tests for every supported action.
