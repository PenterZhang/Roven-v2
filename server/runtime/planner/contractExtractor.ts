/**
 * Contract Extractor — generate precise EvidenceGap[] with structured contract.
 *
 * Input: FunctionSemantic[] from Semantic Kernel (structured contract describing unknown)
 * Output: EvidenceGap[] with contract field and priority-marked needVerify
 *
 * Principle:
 * - Generate "is there" questions, never "what is" answers
 * - Contract carries semantic intent but does NOT determine gap closure
 * - Gap Resolver closes gaps based on resolved facts + priority, not contract content
 *
 * Priority rules:
 * - critical: behavior.branches?, behavior.mappings?, behavior.operations? (blocking)
 * - optional: param-naming, paramTypes, returnType detail (non-blocking)
 */

import type { Contract, ContractNeedVerify, EvidenceGap, FunctionSemantic } from './types.js'

// ─── needVerify builder ──────────────────────────────────

/**
 * Build priority-marked needVerify from a structured contract.
 *
 * Priority rules:
 * - branches, mappings: always critical (blocking the causal path)
 * - operations: critical if unknown-transform/unknown-mapping
 * - param-naming, paramTypes, returnType-detail: optional (don't block)
 */
function buildNeedVerify(semantic: FunctionSemantic): ContractNeedVerify[] {
  const needs: ContractNeedVerify[] = []
  const { contract } = semantic

  // branches — always critical
  needs.push({
    kind: 'branches',
    question: `函数 ${semantic.name} 内部是否有条件分支（if/switch）？`,
    priority: 'critical',
  })

  // param count — critical if function is blackbox
  if (contract.input.paramCount?.status === 'unresolved') {
    needs.push({
      kind: 'param-count',
      question: `函数 ${semantic.name} 有多少个参数？`,
      priority: 'critical',
    })
  }

  // param order — critical if multiple params
  if (contract.input.params.length >= 2 && contract.input.paramOrder?.status === 'unresolved') {
    needs.push({
      kind: 'param-order',
      question: `函数 ${semantic.name}(${contract.input.params.map(p => p.name).join(', ')}) 的参数顺序是什么？`,
      priority: 'critical',
    })
  }

  // operations — critical
  const op = contract.behavior.operations[0]
  if (op.type === 'unknown-transform') {
    needs.push({
      kind: 'has-transform',
      question: `函数 ${semantic.name} 是否执行转换操作？`,
      priority: 'critical',
    })
    needs.push({
      kind: 'transform-direction',
      question: `函数 ${semantic.name} 的转换方向是什么（哪个单位转哪个单位）？`,
      priority: 'critical',
    })
    needs.push({
      kind: 'transform-scale',
      question: `函数 ${semantic.name} 是否使用固定转换比例？`,
      priority: 'critical',
    })
  } else if (op.type === 'unknown-mapping') {
    needs.push({
      kind: 'has-mapping',
      question: `函数 ${semantic.name} 是否执行映射操作？`,
      priority: 'critical',
    })
    needs.push({
      kind: 'mapping-definition',
      question: `函数 ${semantic.name} 的输入输出映射关系是什么？`,
      priority: 'critical',
    })
  } else {
    needs.push({
      kind: 'operation-type',
      question: `函数 ${semantic.name} 执行的是什么操作？`,
      priority: 'critical',
    })
  }

  // param types — optional
  needs.push({
    kind: 'param-types',
    question: `函数 ${semantic.name} 各参数的类型是什么？`,
    priority: 'optional',
  })

  // return type — optional
  if (contract.output.returnType?.status === 'unresolved') {
    needs.push({
      kind: 'return-type',
      question: `函数 ${semantic.name} 的返回值类型是什么？`,
      priority: 'optional',
    })
  }

  return needs
}

// ─── Contract builder ────────────────────────────────────

function buildContractInfo(semantic: FunctionSemantic): Contract {
  const needVerify = buildNeedVerify(semantic)

  return {
    function: semantic.name,
    roleCandidate: semantic.roleCandidate,
    input: semantic.contract.input,
    output: semantic.contract.output,
    behavior: semantic.contract.behavior,
    needVerify,
  }
}

// ─── Retrieval hint builder ──────────────────────────────

function buildRetrievalHint(semantic: FunctionSemantic): string {
  const parts: string[] = []
  parts.push(`获取 ${semantic.name} 函数体定义`)
  parts.push(`，验证参数数量（调用传入了 ${semantic.signatureArgs.length} 个）`)
  parts.push(`，检查是否有条件分支`)

  const op = semantic.contract.behavior.operations[0]
  if (op.type === 'unknown-transform') {
    parts.push(`，确认是否执行转换操作`)
    parts.push(`，确认转换方向和比例`)
  } else if (op.type === 'unknown-mapping') {
    parts.push(`，确认映射关系定义`)
  }

  return parts.join('')
}

// ─── Main entry ───────────────────────────────────────────

/**
 * Convert a FunctionSemantic (blackbox) into a precise EvidenceGap.
 *
 * Returns a gap with:
 * - kind: 'missing-transform'
 * - reason: why this gap matters (based on call site context)
 * - retrievalHint: what Retrieval Engine should fetch
 * - contract: structured contract with priority-marked needVerify
 */
export function extractContractGap(semantic: FunctionSemantic): EvidenceGap {
  const contract = buildContractInfo(semantic)

  const reasons: string[] = []
  reasons.push(`发现 ${semantic.name} 调用（${semantic.callSite.file}:${semantic.callSite.line}），缺少函数实现。`)

  if (semantic.signatureArgs.length > 0) {
    reasons.push(`调用参数：${semantic.signatureArgs.join(', ')}。`)
  }

  const op = semantic.contract.behavior.operations[0]
  if (op.type === 'unknown-transform') {
    reasons.push(`函数名暗示可能执行转换操作，但无法确认转换方向、比例和条件分支。`)
  } else if (op.type === 'unknown-mapping') {
    reasons.push(`函数名暗示可能执行映射操作，但无法确认映射定义和条件分支。`)
  } else {
    reasons.push(`函数功能未知，无法确认参数含义、返回值和行为。`)
  }

  return {
    target: semantic.name,
    kind: 'missing-transform',
    reason: reasons.join(' '),
    retrievalHint: buildRetrievalHint(semantic),
    contract,
  }
}

export function extractContractGaps(semantics: FunctionSemantic[]): EvidenceGap[] {
  return semantics.map(extractContractGap)
}

/**
 * Merge contract gaps into existing gap list.
 * Contract gaps override generic 'missing-transform' gaps for the same target.
 */
export function mergeContractGaps(
  existingGaps: EvidenceGap[],
  contractGaps: EvidenceGap[],
): EvidenceGap[] {
  const byTarget = new Map<string, EvidenceGap>()

  for (const gap of existingGaps) {
    if (gap.kind !== 'missing-transform') {
      byTarget.set(gap.target, gap)
    }
  }

  for (const gap of contractGaps) {
    const existing = byTarget.get(gap.target)
    if (existing && existing.kind === 'missing-transform') {
      byTarget.set(gap.target, {
        ...existing,
        contract: gap.contract,
        retrievalHint: gap.retrievalHint || existing.retrievalHint,
      })
    } else if (!existing) {
      byTarget.set(gap.target, gap)
    }
  }

  return Array.from(byTarget.values())
}
