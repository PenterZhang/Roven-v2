/**
 * Gap Resolver — deterministic closure of evidence gaps.
 *
 * CLOSED condition (strict):
 *   All priority=critical needVerify resolved
 *   AND no unresolved blocking gaps on the causal path
 *
 * IRRELEVANT condition:
 *   Gap is not on the causal path from core entities to symptom
 *   AND gap kind is not blocking (e.g. missing-evidence generic)
 *
 * OPEN condition:
 *   Gap is on causal path AND has unresolved critical needVerify
 *
 * Gap Resolver ONLY uses definite facts — never roleCandidate or speculative semantics.
 * LLM does NOT participate in gap closure decisions.
 */

import type { Contract, ContractNeedVerify, EvidenceGap, GapResolution, GapResolutionResult } from './types.js'
import { gapId, type EvidenceGraph } from './evidenceGraph.js'

// ─── Types ───────────────────────────────────────────────

export interface ResolvedFacts {
  [key: string]: string
}

/** Kinds that represent blocking steps on the causal path */
const BLOCKING_KINDS = new Set([
  'missing-data-source',
  'missing-transform',
  'missing-semantic',
])

// ─── Priority helpers ────────────────────────────────────

/** Extract critical needVerify items from a contract */
function extractCriticalNeeds(contract?: Contract): ContractNeedVerify[] {
  return contract?.needVerify.filter(nv => nv.priority === 'critical') ?? []
}

/** Extract optional needVerify items from a contract */
function extractOptionalNeeds(contract?: Contract): ContractNeedVerify[] {
  return contract?.needVerify.filter(nv => nv.priority === 'optional') ?? []
}

// ─── Relevance filter ────────────────────────────────────

function extractEntitiesFromQuestion(question: string): Set<string> {
  const entities = new Set<string>()
  const matches = question.matchAll(/[a-z][a-zA-Z0-9]*/g)
  for (const m of matches) {
    const word = m[0].toLowerCase()
    if (word.length >= 3) entities.add(word)
  }
  return entities
}

/**
 * Determine if a gap is on the causal path (blocking).
 * A gap is blocking if removing it would break the chain from data source to display.
 */
function isBlockingGap(gap: EvidenceGap, coreQuestion: string, graph?: EvidenceGraph): boolean {
  if (!BLOCKING_KINDS.has(gap.kind)) return false

  const id = gapId(gap)
  if (graph?.frontierGapIds.includes(id) || graph?.pathGapIds.includes(id)) return true
  if (graph?.irrelevantGapIds.includes(id)) return false
  if (graph && graph.gapIds.includes(id)) return false

  const target = gap.target.toLowerCase()
  const question = coreQuestion.toLowerCase()
  const questionEntities = extractEntitiesFromQuestion(coreQuestion)

  // Gap target is mentioned in the core question → on causal path
  if (question.includes(target)) return true

  // Gap target is an entity we identified in the question
  if (questionEntities.has(target)) return true

  // missing-transform and missing-data-source are generally blocking
  if (gap.kind === 'missing-data-source' || gap.kind === 'missing-transform') {
    return true
  }

  // missing-semantic (display binding / business contract) is blocking if question
  // depends on UI semantics or unit/value meaning.
  if (gap.kind === 'missing-semantic') {
    return /展示|显示|UI|界面|单位|量级|数值|转换|契约/.test(coreQuestion)
      || /物理单位|单位契约|业务语义|预处理/.test(gap.reason)
  }

  return false
}

/**
 * Determine if a gap is critical to the current question.
 * Critical = must be resolved for the question to be answered.
 * Irrelevant gaps don't affect the conclusion.
 */
function isCriticalGap(gap: EvidenceGap, coreQuestion: string, graph?: EvidenceGraph): boolean {
  const id = gapId(gap)
  if (graph?.frontierGapIds.includes(id)) return true
  if (graph?.pathGapIds.includes(id)) return true
  if (graph?.irrelevantGapIds.includes(id)) return false

  // Blocking gaps are always critical
  if (isBlockingGap(gap, coreQuestion, graph)) return true

  // missing-evidence (generic) is low priority
  if (gap.kind === 'missing-evidence') return false

  return false
}

// ─── Resolution check ────────────────────────────────────

/**
 * Check if a gap's critical needVerify items are all resolved.
 * Returns true if ALL critical needs are resolved, false otherwise.
 *
 * This is DETERMINISTIC — resolvedFacts comes from Retrieval/Runtime,
 * Gap Resolver does NOT infer or guess.
 */
function areCriticalNeedsResolved(
  gap: EvidenceGap,
  resolvedFacts: ResolvedFacts,
): boolean {
  const criticalNeeds = extractCriticalNeeds(gap.contract)

  // If no critical needs, check if gap itself is resolved
  if (criticalNeeds.length === 0) {
    // No contract or no critical needs — check direct resolution
    const direct = resolvedFacts[gap.target]
    return !!(direct && direct !== 'UNKNOWN' && direct !== 'UNRESOLVED')
  }

  // All critical needVerify must be resolved
  for (const need of criticalNeeds) {
    const key = `${gap.target}.${need.kind}`
    const resolved = resolvedFacts[key]
    if (!resolved || resolved === 'UNKNOWN' || resolved === 'UNRESOLVED') {
      return false
    }
  }

  return true
}

/**
 * Check if the causal path through this gap is complete.
 * The causal path is complete if:
 *   - This gap is CLOSED
 *   - AND there is no OPEN gap that depends on it
 *
 * For a chain: A → B → C
 *   - If A is OPEN, B and C cannot be CLOSED (they depend on A)
 *   - If A is CLOSED but B is OPEN, C cannot be CLOSED
 *
 * For simplicity, we check: a gap is CLOSED only if
 *   all blocking gaps with kind <= its kind in the chain are resolved.
 *
 * This simplified version: causal path is complete when ALL blocking gaps
 * in the gap list are either CLOSED or IRRELEVANT.
 */
function isCausalPathComplete(gaps: EvidenceGap[], resolutions: GapResolution[], graph?: EvidenceGraph): boolean {
  const resolutionMap = new Map(resolutions.map(r => [r.gapId, r]))

  for (const gap of gaps) {
    if (!BLOCKING_KINDS.has(gap.kind)) continue

    const id = gapId(gap)
    if (graph && !graph.pathGapIds.includes(id) && !graph.frontierGapIds.includes(id)) continue

    const res = resolutionMap.get(id)
    if (!res) continue

    // If any blocking gap is OPEN, causal path is incomplete
    if (res.status === 'OPEN') return false
  }

  return true
}

// ─── Main resolver ───────────────────────────────────────

/**
 * Resolve evidence gaps against current code facts.
 *
 * @param gaps - all evidence gaps
 * @param resolvedFacts - facts confirmed by code evidence (from Runtime/Retrieval)
 * @param coreQuestion - the CORE QUESTION (to determine critical gaps)
 * @returns GapResolutionResult with OPEN / CLOSED / IRRELEVANT per gap
 *
 * CLOSED = all critical needVerify resolved AND causal path complete
 * IRRELEVANT = not on causal path AND not blocking
 * OPEN = on causal path but has unresolved critical needs
 */
export function resolveGaps(
  gaps: EvidenceGap[],
  resolvedFacts: ResolvedFacts,
  coreQuestion: string,
  graph?: EvidenceGraph,
): GapResolutionResult {
  const resolutions: GapResolution[] = []
  const blockingGaps: GapResolution[] = []
  const closedGaps: GapResolution[] = []

  // First pass: classify each gap
  for (const gap of gaps) {
    const id = gapId(gap)
    const critical = isCriticalGap(gap, coreQuestion, graph)
    const blocking = isBlockingGap(gap, coreQuestion, graph)

    if (!critical && !blocking) {
      resolutions.push({
        gapId: id,
        status: 'IRRELEVANT',
        reasonIrrelevant: graph?.irrelevantGapIds.includes(id)
          ? `缺口（${gap.target}）不在 EvidenceGraph 当前路径上，不影响当前问题结论。`
          : `缺口（${gap.target}）不在因果路径上，不影响当前问题结论。`,
      })
      continue
    }

    const criticalNeedsResolved = areCriticalNeedsResolved(gap, resolvedFacts)

    if (criticalNeedsResolved) {
      resolutions.push({
        gapId: id,
        status: 'CLOSED',
        resolvedFacts: { [gap.target]: 'critical-needs-resolved' },
      })
      closedGaps.push(resolutions[resolutions.length - 1])
    } else {
      resolutions.push({
        gapId: id,
        status: 'OPEN',
        resolvedFacts: extractCriticalNeeds(gap.contract).length > 0
          ? undefined
          : { [gap.target]: resolvedFacts[gap.target] ?? 'UNRESOLVED' },
      })
      blockingGaps.push(resolutions[resolutions.length - 1])
    }
  }

  // Second pass: check causal path completeness
  // If causal path is incomplete, some "CLOSED" gaps might still allow OPEN to propagate
  // For simplicity: if any OPEN gaps exist on causal path, they block overall closure
  const causalPathComplete = isCausalPathComplete(gaps, resolutions, graph)

  // Final classification: OPEN if any critical blocking gap is unresolved
  // or if causal path has unresolved gaps
  const hasOpenCritical = blockingGaps.length > 0

  return {
    resolutions,
    blockingGaps: hasOpenCritical ? blockingGaps : [],
    closedGaps: causalPathComplete ? closedGaps : [],
  }
}

/**
 * Format blocking (OPEN) gaps as a prompt section for Retrieval Engine.
 * Only shows priority=critical needVerify items.
 */
export function formatOpenGapsForRetrieval(
  blockingGaps: GapResolution[],
  allGaps: EvidenceGap[],
): string {
  if (blockingGaps.length === 0) return ''

  const parts: string[] = []
  parts.push('=====================\nOPEN QUESTIONS FOR RETRIEVAL\n=====================')

  for (const br of blockingGaps) {
    const gap = allGaps.find(g => `${g.target}-${g.kind}` === br.gapId)
    if (!gap) continue

    parts.push(`[${br.gapId}] ${gap.reason}`)
    if (gap.contract?.needVerify) {
      const criticalNeeds = gap.contract.needVerify.filter(nv => nv.priority === 'critical')
      for (const nv of criticalNeeds) {
        parts.push(`  [critical] ${nv.question}`)
      }
      const optionalNeeds = gap.contract.needVerify.filter(nv => nv.priority === 'optional')
      if (optionalNeeds.length > 0) {
        parts.push(`  [optional] ${optionalNeeds.map(nv => nv.question).join('; ')}`)
      }
    }
    parts.push(`  Retrieval: ${gap.retrievalHint}`)
  }

  return parts.join('\n')
}

/**
 * Format closed gaps as a prompt section for LLM Reasoning.
 */
export function formatClosedGapsForLLM(
  closedGaps: GapResolution[],
  allGaps: EvidenceGap[],
): string {
  if (closedGaps.length === 0) return ''

  const parts: string[] = []
  parts.push('=====================\nRESOLVED CONTRACTS\n=====================')

  for (const cr of closedGaps) {
    const gap = allGaps.find(g => `${g.target}-${g.kind}` === cr.gapId)
    if (!gap) continue

    parts.push(`[${cr.gapId}] ✓ 已关闭`)
    if (cr.resolvedFacts) {
      for (const [key, val] of Object.entries(cr.resolvedFacts)) {
        parts.push(`  ${key}: ${val}`)
      }
    }
  }

  return parts.join('\n')
}
