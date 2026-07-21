/**
 * Semantic Kernel — extract possible meanings and core code from transform nodes.
 *
 * Two modes:
 * 1. Blackbox (callee unknown): extract POSSIBLE meanings, not definitive labels
 * 2. Resolved (callee known): extract CORE CODE LINES weighted by relevance to question
 *
 * Principle: Extract POSSIBLE meanings, not definitive labels.
 * - roleCandidate: possible roles based on function name (weak evidence, keep ambiguous)
 * - signatureArgs: STRONG evidence from actual argument names in the call site
 * - Contract: describes UNKNOWN contracts, does NOT preset domain semantics
 *
 * Semantic Kernel output is NEVER used by Gap Resolver to close gaps.
 * Gap Resolver only uses definite facts.
 *
 * The contract field describes WHAT IS UNKNOWN, not what the function IS.
 * e.g. behavior.operations[0].type = 'unknown-transform' (not 'unit-conversion')
 *
 * Core Code Extraction: For resolved transforms, parse function body and rank
 * each line by relevance to the question (unit/convert/multiply/divide/if-else/return).
 * Returns top 3-5 lines ranked as "core" vs "secondary".
 */

import type { Contract, ContractParam, EvidenceFlowNode, FunctionSemantic, OperationType } from './types.js'

// ─── Core Code Line ───────────────────────────────────────

export interface CoreLine {
  /** 1-indexed relative line number in function body */
  line: number
  /** Raw code line */
  code: string
  /** Weight: core = directly addresses the bug; secondary = supports understanding */
  role: 'core' | 'secondary' | 'context'
  /** Why this line was ranked this way */
  reason: string
  /** Relevance score 0-100 */
  score: number
}

export interface CoreExtraction {
  functionName: string
  totalLines: number
  lines: CoreLine[]
}

// ─── Relevance keywords for core code extraction ──────────

/** Keywords that indicate a line is CORE to unit/scale/formatting bugs */
const CORE_KEYWORDS: Array<[RegExp, string, number]> = [
  [/unit\s*[==!]=|===\s*['"]|unit\s*\?|unit\s*\./, 'unit 判断逻辑', 95],
  [/\b[A-Za-z]+\/[A-Za-z]+\b|%|单位|量纲|unit/i, '单位/量纲常量', 95],
  [/(?:\*|\/)\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*(?:\*|\/)/, '数值系数/比例因子', 90],
  [/multipli|divide|convert|format|toFixed|round|ceil|floor/, '转换/格式化操作', 85],
  [/if\s*\(.*unit|unit\s*\?|switch.*unit/, 'unit 条件分支', 88],
  [/\?\s*.*:.*;/, '三元运算符（可能是单位选择）', 80],
  [/const\s+\w+\s*=\s*\(?\s*\w+\s*\*\s*\d+(?:\.\d+)?|\*\s*\d+(?:\.\d+)?\b/, '乘以系数的赋值', 85],
  [/const\s+\w+\s*=\s*\(\s*\(\s*\w+\s*\?\?\s*0\s*\)\s*\*\s*\w+/, '空值合并+乘法（核心计算）', 90],
  [/return\s+.*toFixed|return\s+.*\*\s*\w+|return\s+\w+\s*\?/, '返回转换结果', 75],
  [/console\.log|debugger/, '调试代码（可能残留）', 30],
]

/** Secondary/supporting lines — still relevant but not core */
const SECONDARY_KEYWORDS: Array<[RegExp, string, number]> = [
  [/const\s+\w+\s*=/, '变量赋值', 40],
  [/let\s+\w+\s*=/, '变量赋值', 35],
  [/\bif\s*\(/, '条件分支', 45],
  [/else|switch|case/, '分支结构', 35],
  [/for\s*\(|while\s*\(/, '循环结构', 20],
  [/return\b/, '返回语句', 50],
  [/\bfunction\s+|\basync\s+|\b=>\s*{/, '函数定义', 30],
  [/\bimport\b|\bexport\b/, '模块导入导出', 10],
]

function scoreLine(line: string, lineNo: number): { score: number; reason: string } {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) {
    return { score: 0, reason: '注释/空行' }
  }

  let bestScore = 0
  let bestReason = ''

  for (const [pattern, reason, baseScore] of CORE_KEYWORDS) {
    if (pattern.test(trimmed)) {
      const score = Math.max(bestScore, baseScore)
      if (score > bestScore) {
        bestScore = score
        bestReason = reason
      }
    }
  }

  if (bestScore === 0) {
    for (const [pattern, reason, baseScore] of SECONDARY_KEYWORDS) {
      if (pattern.test(trimmed)) {
        const score = Math.max(bestScore, baseScore)
        if (score > bestScore) {
          bestScore = score
          bestReason = reason
        }
      }
    }
  }

  return { score: bestScore, reason: bestReason || '一般代码' }
}

// ─── Role candidates from function name patterns ──────────

/** Heuristic role patterns — weak evidence, multi-candidate, never definitive */
const ROLE_PATTERNS: Array<[RegExp, string]> = [
  [/convert/i, 'format-transform'],
  [/transform/i, 'format-transform'],
  [/format/i, 'format-transform'],
  [/parse/i, 'format-transform'],
  [/calc/i, 'arithmetic'],
  [/compute/i, 'arithmetic'],
  [/sum/i, 'arithmetic'],
  [/count/i, 'arithmetic'],
  [/filter/i, 'data-filter'],
  [/find/i, 'data-filter'],
  [/search/i, 'data-lookup'],
  [/lookup/i, 'data-lookup'],
  [/get/i, 'data-lookup'],
  [/fetch/i, 'data-lookup'],
  [/load/i, 'data-lookup'],
  [/validate/i, 'validation'],
  [/check/i, 'validation'],
  [/is/i, 'boolean-check'],
  [/has/i, 'boolean-check'],
  [/can/i, 'boolean-check'],
  [/should/i, 'boolean-check'],
  [/encode/i, 'encoding'],
  [/decode/i, 'encoding'],
  [/serialize/i, 'encoding'],
  [/deserialize/i, 'encoding'],
  [/round/i, 'numeric-adjust'],
  [/floor/i, 'numeric-adjust'],
  [/ceil/i, 'numeric-adjust'],
  [/tofixed/i, 'numeric-adjust'],
  [/join/i, 'string-concat'],
  [/split/i, 'string-split'],
  [/replace/i, 'string-transform'],
  [/map/i, 'collection-transform'],
  [/reduce/i, 'collection-transform'],
]

function detectRoleCandidates(name: string): string[] {
  const candidates = new Set<string>()
  for (const [pattern, role] of ROLE_PATTERNS) {
    if (pattern.test(name)) candidates.add(role)
  }
  if (candidates.size === 0) candidates.add('unknown')
  return Array.from(candidates)
}

// ─── Signature extraction ─────────────────────────────────

function extractSignatureArgs(callCode: string): string[] {
  const args: string[] = []
  const callMatch = callCode.match(/\w+\s*\(([\s\S]*)\)\s*;?\s*$/)
  if (!callMatch) return args

  const argsText = callMatch[1]
  let depth = 0
  let current = ''
  for (const ch of argsText) {
    if (ch === '(' || ch === '[' || ch === '{') depth++
    else if (ch === ')' || ch === ']' || ch === '}') depth--
    else if (ch === ',' && depth === 0) {
      const trimmed = current.trim()
      if (trimmed) args.push(trimmed)
      current = ''
      continue
    }
    current += ch
  }
  const last = current.trim()
  if (last) args.push(last)

  return args.map(arg => arg.replace(/\.[\w$]+$/, '').trim())
}

// ─── Operation type detection ─────────────────────────────

/**
 * Detect operation type from function name — WITHOUT domain preset.
 * Always returns 'unknown' if the function name doesn't clearly indicate an operation.
 * This avoids the "function name guesses domain" problem.
 */
function detectOperationType(name: string): OperationType {
  // Only mark as unknown-transform if the name strongly suggests transformation
  if (/convert|transform|format|parse/i.test(name)) {
    return 'unknown-transform'
  }
  // Only mark as unknown-mapping if the name strongly suggests mapping
  if (/map|lookup|get|find/i.test(name)) {
    return 'unknown-mapping'
  }
  // Default: we don't know what this function does
  return 'unknown'
}

// ─── Contract builder ────────────────────────────────────

/**
 * Build a structured contract from a blackbox function call.
 *
 * The contract describes WHAT IS UNKNOWN, not what the function IS.
 * e.g. operations[0].type = 'unknown-transform' (NOT 'unit-conversion')
 *
 * All fields start as 'unresolved' until Retrieval fetches the function body.
 */
function buildContract(
  name: string,
  signatureArgs: string[],
  callCode: string,
): FunctionSemantic['contract'] {
  // Build params from call site (strong evidence: actual variable names)
  const params: ContractParam[] = signatureArgs.map(arg => ({
    name: arg,
    status: 'unresolved' as const,
  }))

  // Detect operation candidates — WEAK evidence, not definitive
  const primaryOp = detectOperationType(name)

  const contract: FunctionSemantic['contract'] = {
    input: {
      params,
      paramCount: { status: 'unresolved' },
      paramOrder: { status: 'unresolved' },
      paramTypes: { status: 'unresolved' },
    },
    output: {
      returnType: { status: 'unresolved' },
      returnRange: { status: 'unresolved' },
    },
    behavior: {
      // Operations are always 'unresolved' — we only have a type CANDIDATE
      operations: [
        {
          type: primaryOp,
          status: 'unresolved',
        },
      ],
      branches: { status: 'unresolved' },
      mappings: { status: 'unresolved' },
    },
    // needVerify filled by contractExtractor, not here
    needVerify: [],
  }

  return contract
}

// ─── Unresolved summaries ────────────────────────────────

/**
 * Build human-readable summaries of what is unknown.
 * These are used for retrieval hints, not for gap resolution.
 */
function buildUnresolvedSummaries(
  name: string,
  signatureArgs: string[],
  contract: FunctionSemantic['contract'],
): string[] {
  const summaries: string[] = []

  summaries.push(`函数 ${name} 的参数数量和顺序未知（调用传入了 ${signatureArgs.length} 个参数）`)
  summaries.push(`函数 ${name} 的返回值类型未知`)
  summaries.push(`函数 ${name} 内部是否有条件分支未知`)

  const op = contract.behavior.operations[0]
  if (op.type === 'unknown-transform') {
    summaries.push(`函数 ${name} 是否执行转换操作未知`)
    summaries.push(`函数 ${name} 的转换方向和比例未知`)
  } else if (op.type === 'unknown-mapping') {
    summaries.push(`函数 ${name} 是否执行映射操作未知`)
  }

  if (signatureArgs.some(a => /unit|enum/i.test(a))) {
    summaries.push(`函数 ${name} 的单位/枚举参数映射关系未知`)
  }

  return summaries
}

// ─── Main entry ───────────────────────────────────────────

/**
 * Extract semantic from a transform node that is a blackbox (callee unknown).
 *
 * Input: EvidenceFlowNode with role='transform' and resolution='UNRESOLVED'
 * Output: FunctionSemantic with structured contract describing UNKNOWN aspects
 *
 * Principle: Semantic Kernel extracts POSSIBLE meanings.
 * It NEVER provides definitive role assignment.
 * Gap Resolver must not use roleCandidate for closing decisions.
 */
export function extractSemanticFromBlackBox(
  node: EvidenceFlowNode,
  file: string,
  line: number,
): FunctionSemantic | null {
  if (node.role !== 'transform') return null
  if (node.resolution !== 'UNRESOLVED') return null
  if (!node.code && !node.expr) return null

  const callCode = (node.code?.trim() ?? node.expr ?? '').replace(/[\s\n]+/g, ' ')
  const nameMatch = callCode.match(/(\w+)\s*\(/)
  if (!nameMatch) return null

  const name = nameMatch[1]
  const signatureArgs = extractSignatureArgs(callCode)
  const roleCandidate = detectRoleCandidates(name)
  const contract = buildContract(name, signatureArgs, callCode)
  const unresolvedSummaries = buildUnresolvedSummaries(name, signatureArgs, contract)

  return {
    name,
    callSite: { file: node.file ?? file, line: node.line ?? line },
    callCode,
    roleCandidate,
    signatureArgs,
    calleeBlackBox: true,
    contract,
    unresolvedSummaries,
  }
}

/**
 * Scan a list of transform nodes and extract semantics for all blackboxes.
 */
export function extractBlackboxSemantics(
  nodes: EvidenceFlowNode[],
  defaultFile = '',
): FunctionSemantic[] {
  const semantics: FunctionSemantic[] = []
  for (const node of nodes) {
    const semantic = extractSemanticFromBlackBox(node, node.file ?? defaultFile, node.line ?? 0)
    if (semantic) semantics.push(semantic)
  }
  return semantics
}

// ─── Core Code Extraction (resolved transforms) ─────────────

/**
 * Extract the most relevant code lines from a resolved function body.
 *
 * Given a function name + full body, parse and rank each line by relevance
 * to unit/convert/multiply/scale bugs. Returns top 3-5 lines tagged with
 * role = 'core' (directly addresses bug) or 'secondary' (supports understanding).
 *
 * Used when we CAN read the function body but still need to highlight
 * which lines are most relevant to the question.
 */
export function extractCoreFromFunctionBody(
  funcName: string,
  body: string,
  options?: { maxCore?: number; maxSecondary?: number },
): CoreExtraction {
  const { maxCore = 3, maxSecondary = 3 } = options ?? {}

  const rawLines = body.split('\n')
  const scoredLines: CoreLine[] = []

  for (let i = 0; i < rawLines.length; i++) {
    const { score, reason } = scoreLine(rawLines[i], i + 1)
    if (score > 0) {
      scoredLines.push({
        line: i + 1,
        code: rawLines[i].trim(),
        role: score >= 70 ? 'core' : score >= 35 ? 'secondary' : 'context',
        reason,
        score,
      })
    }
  }

  // Sort by score descending
  scoredLines.sort((a, b) => b.score - a.score)

  // Pick top N core + top N secondary
  const coreLines = scoredLines.filter(l => l.role === 'core').slice(0, maxCore)
  const secondaryLines = scoredLines.filter(l => l.role === 'secondary').slice(0, maxSecondary)

  // Merge, keeping line order
  const allLines = [...coreLines, ...secondaryLines]
  allLines.sort((a, b) => a.line - b.line)

  return {
    functionName: funcName,
    totalLines: rawLines.length,
    lines: allLines,
  }
}

/**
 * Scan transform nodes (RESOLVED or UNRESOLVED) and extract core code
 * for any that have a function body available.
 */
export function extractCoreCodeFromTransforms(
  nodes: EvidenceFlowNode[],
  defaultFile = '',
): CoreExtraction[] {
  const extractions: CoreExtraction[] = []
  const seenFunctions = new Set<string>()

  for (const node of nodes) {
    if (node.role !== 'transform') continue
    // functionBody 是 Runtime 提供给语义核的内部材料，不由 EvidenceFormatter 直接渲染。
    // 兼容旧节点：没有 functionBody 时才回退到 code。
    const body = node.functionBody ?? node.code
    if (!body) continue

    const callCode = (node.expr ?? '').replace(/[\s\n]+/g, ' ')
    const nameMatch = callCode.match(/(\w+)\s*\(/)
    // 已解析节点必须优先使用 Runtime 确认的根函数名。
    // 从 body 反推会错误抽到内层调用（例如 toFixed）。
    const name = node.transformName ?? nameMatch?.[1] ?? node.context ?? 'anonymous'
    const identity = `${defaultFile}:${name}`
    if (seenFunctions.has(identity)) continue
    seenFunctions.add(identity)

    const extraction = extractCoreFromFunctionBody(name, body)
    if (extraction.lines.length > 0) {
      extractions.push(extraction)
    }
  }

  return extractions
}
