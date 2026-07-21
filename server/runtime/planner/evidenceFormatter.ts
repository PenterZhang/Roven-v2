/**
 * Evidence Formatter — anchored context for investigate.
 *
 * Question Plan: the stable core question and information layers.
 * Code Facts: the code/variable execution path Runtime can prove.
 * Observed Context: the UI/user-observed symptom path.
 * Gaps: missing links that Retrieval should fetch next.
 *
 * The formatter does not infer root cause. It only shapes attention:
 * concrete evidence first, then the exact gaps that prevent closure.
 */

import type { EvidenceFlowNode, EvidenceGap, QuestionPlan, VariableKnowledge, ConvergenceResult } from './types.js'
import type { CoreExtraction } from './semanticKernel.js'
import { renderQuestionPlan } from './questionPlanner.js'
import { extractBlackboxSemantics, extractCoreCodeFromTransforms } from './semanticKernel.js'
import { extractContractGaps, mergeContractGaps } from './contractExtractor.js'
import { looksLikeUnitExpression, looksLikeUnitValueMismatchHint } from './domainHeuristics.js'

export interface CompiledEvidenceBlock {
  id: string
  content: string
  score: number
}

export interface SymbolEntry {
  name: string
  file: string
  line: number
  kind: string
}

export interface FormattedContext {
  goal: string
  evidenceBlocks: CompiledEvidenceBlock[]
  symbolMap: SymbolEntry[]
  gaps: EvidenceGap[]
  closureState: ClosureDimension[]
  nextQuestions: QuestionCandidate[]
  /** 核心代码提取（resolved transforms 的关键行，按相关度加权） */
  coreExtractions: CoreExtraction[]
  /** 竞争因果空间（ConvergenceEngine 输出） */
  convergence?: ConvergenceResult
  totalTokens: number
  compactTokens: number
  text: string
  compactText: string
}

type ChainKind = 'data' | 'semantic'

interface NumberedNode extends EvidenceFlowNode {
  evidenceId: string
}

export type ClosureLayer = 'structural' | 'behavior' | 'semantic' | 'contract' | 'causal'
export type ClosureStatus = 'CLOSED' | 'PARTIAL' | 'OPEN'

export interface ClosureDimension {
  layer: ClosureLayer
  status: ClosureStatus
  evidence: string
  openQuestion?: string
}

export interface QuestionCandidate {
  id: string
  question: string
  target: string
  utility: number
  reason: string
  retrievalHint: string
}

interface TypedBoundaryFact {
  id: string
  fact: string
  canonicalText: string
  boundaryText?: string
  status: 'KNOWN' | 'UNKNOWN' | 'DERIVED'
  evidence?: string
}

interface CausalPathStep {
  ref: string
  label: string
}

/** Rough token estimate. */
function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[一-鿿]/g) || []).length
  const otherChars = text.length - chineseChars
  return Math.ceil(chineseChars * 1.5 + otherChars * 0.35)
}

function getCodeFocusLine(code: string): number {
  const lines = code.split('\n')
  const marked = lines.findIndex(line => line.trim().startsWith('>'))
  if (marked >= 0) return marked

  const assignment = lines.findIndex(line => line.includes('=') && !line.trim().startsWith('//'))
  if (assignment >= 0) return assignment

  const call = lines.findIndex(line => /\w+\s*\(/.test(line) && !line.trim().startsWith('//'))
  if (call >= 0) return call

  return Math.min(2, Math.max(0, lines.length - 1))
}

/** Keep snippets centered on the marked/focused line instead of the first "=" in the whole block. */
function extractKeyLines(code: string, radius = 3): string {
  const lines = code.split('\n')
  if (lines.length <= radius * 2 + 1) return code

  const focusIdx = getCodeFocusLine(code)
  const start = Math.max(0, focusIdx - radius)
  const end = Math.min(lines.length, focusIdx + radius + 1)
  return lines.slice(start, end).join('\n')
}

function literal(value: string): string {
  return `\`${value}\``
}

export function extractGoal(userMessage: string, entities: string[], questionPlan?: QuestionPlan): string {
  if (questionPlan) {
    const entityText = entities.length > 0 ? `涉及实体：${entities.join('、')}` : '未识别到实体'
    return `${questionPlan.coreQuestion}（${entityText}）`
  }

  const suffix = '先看代码事实，判断核心问题是否能被当前证据解释'
  if (entities.length === 1) {
    return `追踪 ${entities[0]}：${suffix}`
  }
  if (entities.length > 1) {
    return `追踪 ${entities.join('、')}：${suffix}`
  }

  const clean = userMessage.replace(/[？?！!。，,\s]+/g, ' ').trim()
  const question = clean.length > 80 ? clean.slice(0, 80) + '...' : clean
  return `${question || '分析当前问题'}：${suffix}`
}

function scoreEvidence(k: VariableKnowledge, isTemplateEntity: boolean): number {
  let score = 0
  if (isTemplateEntity) score += 4
  if (k.dataFlow && k.dataFlow.length > 0) score += 3
  if (k.semanticFlow && k.semanticFlow.length > 0) score += 3
  if (k.primaryAssignment) score += 2
  if (k.origin) score += 1
  return score
}

function roleLabel(node: EvidenceFlowNode): string {
  const labels: Record<EvidenceFlowNode['role'], string> = {
    definition: '定义',
    source: '数据来源',
    assignment: '赋值',
    transform: '转换/计算',
    consumer: '消费',
    display: '展示/读取',
    symptom: '用户症状',
  }
  return labels[node.role]
}

function nodeLocation(node: EvidenceFlowNode): string {
  if (!node.file) return '用户输入'
  return `${node.file}:${node.line ?? '?'}`
}

function renderNode(node: NumberedNode, tokenBudget: number): string {
  const parts: string[] = []
  const location = nodeLocation(node)
  const context = node.context ? ` (${node.context})` : ''
  const expr = node.expr ? ` -> ${literal(node.expr)}` : ''

  parts.push(`[${node.evidenceId}] ${roleLabel(node)}: ${location}${context}${expr}`)
  if (node.note) {
    parts.push(`说明: ${node.note}`)
  }

  if (node.code) {
    const remaining = tokenBudget - estimateTokens(parts.join('\n'))
    const radius = remaining < 140 ? 1 : 2
    const code = extractKeyLines(node.code, radius)
    const candidate = [...parts, '```', code, '```'].join('\n')
    if (estimateTokens(candidate) <= tokenBudget) {
      parts.push('```')
      parts.push(code)
      parts.push('```')
    }
  }

  return parts.join('\n')
}

function numberChain(nodes: EvidenceFlowNode[], prefix: 'D' | 'S' | 'I', startAt = 1): NumberedNode[] {
  return nodes.map((node, index) => ({
    ...node,
    evidenceId: `${prefix}${startAt + index}`,
  }))
}

function sortChain(nodes: EvidenceFlowNode[], kind: ChainKind): EvidenceFlowNode[] {
  const roleOrder: Record<EvidenceFlowNode['role'], number> = {
    definition: 0,
    source: 1,
    assignment: 2,
    transform: 3,
    consumer: 4,
    symptom: kind === 'semantic' ? 0 : 5,
    display: kind === 'semantic' ? 1 : 4,
  }

  return [...nodes].sort((a, b) => {
    const roleDelta = roleOrder[a.role] - roleOrder[b.role]
    if (roleDelta !== 0) return roleDelta
    if (a.file && b.file && a.file !== b.file) return a.file.localeCompare(b.file)
    return (a.line ?? 0) - (b.line ?? 0)
  })
}

function buildFallbackDataFlow(k: VariableKnowledge): EvidenceFlowNode[] {
  const nodes: EvidenceFlowNode[] = [
    {
      role: 'definition',
      file: k.definition.file,
      line: k.definition.line,
      note: `${k.name} (${k.kind})`,
      confidence: 'confirmed',
    },
  ]

  if (k.origin) {
    nodes.push({
      role: 'source',
      file: k.origin.file,
      line: k.origin.line,
      expr: k.origin.expr,
      context: k.origin.enclosingSymbol,
      code: k.origin.code,
    })
  }

  if (k.primaryAssignment) {
    nodes.push({
      role: 'assignment',
      file: k.primaryAssignment.file,
      line: k.primaryAssignment.line,
      expr: k.primaryAssignment.expr,
      context: k.primaryAssignment.enclosingSymbol,
      code: k.primaryAssignment.code,
    })
  }

  for (const read of k.primaryReads ?? []) {
    // context === 'call': 直接的函数调用（func(...)）
    // containsCall: 变量作为参数传入函数，context 是属性访问但代码里有函数调用
    const containsCall = /[A-Za-z_$][\w$.]*\s*\(/.test(read.code ?? '')
    if (read.context === 'call' || containsCall) {
      nodes.push({
        role: 'transform',
        file: read.file,
        line: read.line,
        context: read.context,
        code: read.code,
      })
    }
  }

  return nodes
}

function buildFallbackSemanticFlow(
  k: VariableKnowledge,
  userMessage: string,
  isTemplateEntity: boolean,
): EvidenceFlowNode[] {
  const nodes: EvidenceFlowNode[] = []

  nodes.push(...buildSymptomFlow(k, userMessage, isTemplateEntity))

  for (const read of k.primaryReads ?? []) {
    if (read.context !== 'call') {
      nodes.push({
        role: read.file.endsWith('.vue') ? 'display' : 'consumer',
        file: read.file,
        line: read.line,
        context: read.context,
        code: read.code,
      })
    }
  }

  return nodes
}

function buildSymptomFlow(k: VariableKnowledge, userMessage: string, isTemplateEntity: boolean): EvidenceFlowNode[] {
  if (!userMessage) return []
  if (!isTemplateEntity && !userMessage.includes(k.name)) return []

  return [{
    role: 'symptom',
    note: userMessage,
    confidence: 'strong-inference',  // from user message, not from code
  }]
}

function isUnitMismatchQuestion(userMessage: string, questionPlan?: QuestionPlan): boolean {
  if (questionPlan?.focus === 'unit-value-mismatch') return true
  return looksLikeUnitValueMismatchHint(userMessage)
    || (/单位/.test(userMessage) && /(数值|量级|转换)/.test(userMessage))
    || (/单位/.test(userMessage) && looksLikeUnitExpression(userMessage))
}

function extractPropertyPaths(text: string): string[] {
  const matches = text.match(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+\b/g) || []
  return [...new Set(matches)]
}

function isExternalValuePath(path: string, variableName: string): boolean {
  const parts = path.split('.')
  if (parts.length < 2) return false

  const root = parts[0]
  const leaf = parts[parts.length - 1]
  const lower = path.toLowerCase()
  const variableLower = variableName.toLowerCase()

  if (root === variableName) return false
  if (lower === `${variableLower}.value`) return false
  if (parts.length === 2 && leaf === 'value') return false
  if (/unit|label|display|format|style|class|color|text/.test(lower)) return false

  // Prefer values that look like data objects crossing a boundary, not local Vue refs.
  if (/^(report|props|params|response|result|res|data|payload|record|row|item|state|store|user|api)/i.test(root)) {
    return true
  }

  return /_value$|value$|rate$|count$|amount$|total$|score$|range$|ratio$|percent$/.test(leaf)
}

function getNodeExpressionText(node: EvidenceFlowNode): string {
  if (node.expr) return node.expr
  if (node.context && /[A-Za-z_$][\w$.]*\s*\(/.test(node.context)) return node.context
  if (node.code) return extractKeyLines(node.code, 0)
  return ''
}

function extractExternalValuePaths(k: VariableKnowledge, dataFlow: EvidenceFlowNode[]): string[] {
  const paths = new Set<string>()
  for (const node of dataFlow) {
    if (node.role === 'definition' || node.role === 'display' || node.role === 'symptom') continue
    const text = getNodeExpressionText(node)
    for (const path of extractPropertyPaths(text)) {
      if (isExternalValuePath(path, k.name)) paths.add(path)
    }
  }
  return [...paths]
}

function getGroupableMetricSuffix(leaf: string): string | undefined {
  const match = leaf.match(/(_?(?:value|amount|count|rate|ratio|percent|score|total|range))$/i)
  return match?.[1]
}

function groupContractPaths(paths: string[]): Array<{ target: string; paths: string[] }> {
  const byPrefix = new Map<string, string[]>()
  const consumed = new Set<string>()
  const groups: Array<{ target: string; paths: string[] }> = []

  for (const path of paths.sort()) {
    const parts = path.split('.')
    if (parts.length < 3) continue
    const leaf = parts[parts.length - 1]
    const suffix = getGroupableMetricSuffix(leaf)
    if (!suffix) continue
    const prefix = parts.slice(0, -1).join('.')
    const key = `${prefix}:${suffix.toLowerCase()}`
    const items = byPrefix.get(key) ?? []
    items.push(path)
    byPrefix.set(key, items)
  }

  for (const [key, groupedPaths] of byPrefix) {
    if (groupedPaths.length < 2) continue
    const [prefix, suffix] = key.split(':')
    const wildcard = suffix.startsWith('_') ? `*${suffix}` : `*${suffix}`
    groups.push({
      target: `${prefix}.${wildcard}`,
      paths: [...groupedPaths].sort(),
    })
    groupedPaths.forEach(path => consumed.add(path))
  }

  for (const path of paths.sort()) {
    if (consumed.has(path)) continue
    groups.push({ target: path, paths: [path] })
  }

  return groups
}

function buildSemanticContractGaps(
  k: VariableKnowledge,
  dataFlow: EvidenceFlowNode[],
  userMessage: string,
  questionPlan?: QuestionPlan,
): EvidenceGap[] {
  if (!isUnitMismatchQuestion(userMessage, questionPlan)) return []
  if (/unit/i.test(k.name)) return []

  const externalPaths = extractExternalValuePaths(k, dataFlow)
  return groupContractPaths(externalPaths).map(group => ({
    target: group.target,
    kind: 'missing-semantic' as const,
    reason: `已找到 ${group.paths.map(literal).join('、')} 进入当前因果路径，但当前代码证据只能证明它是传入数值，不能证明该数值的业务单位、量纲或是否已按当前上下文预处理。`,
    retrievalHint: `读取接口定义、后端响应样本或生成 ${literal(group.target)} 的后端代码，确认这些 number 的业务契约`,
  }))
}

function mergeGaps(existing: EvidenceGap[], incoming: EvidenceGap[]): EvidenceGap[] {
  const seen = new Set(existing.map(gap => `${gap.target}:${gap.kind}:${gap.reason}`))
  const merged = [...existing]
  for (const gap of incoming) {
    const key = `${gap.target}:${gap.kind}:${gap.reason}`
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(gap)
  }
  return merged
}

function buildGaps(
  k: VariableKnowledge,
  dataFlow: EvidenceFlowNode[],
  semanticFlow: EvidenceFlowNode[],
  userMessage: string,
  questionPlan?: QuestionPlan,
): EvidenceGap[] {
  const gaps: EvidenceGap[] = []
  const hasSource = dataFlow.some(node => node.role === 'source' || node.role === 'assignment')
  const hasResolvedTransform = dataFlow.some(n => n.role === 'transform' && n.resolution === 'RESOLVED')
  const hasPartialTransform = dataFlow.some(n => n.role === 'transform' && n.resolution === 'PARTIAL')
  const hasSemantic = semanticFlow.some(node => node.role === 'symptom' || node.role === 'display')
  const transformIsRelevant = [...dataFlow, ...semanticFlow].some(node => {
    const text = `${node.expr ?? ''}\n${node.code ?? ''}`
    return /[A-Za-z_$][\w$.]*\s*\(/.test(text)
  })

  if (!hasSource) {
    gaps.push({
      target: k.name,
      kind: 'missing-data-source',
      reason: '没有找到能证明真实取值来源的赋值/API/配置证据。',
      retrievalHint: `继续查找 ${k.name} 的赋值来源、接口返回字段或 props/store 写入点`,
    })
  }

  if (transformIsRelevant && !hasResolvedTransform) {
    // Collect transform nodes for Semantic Kernel
    const transformNodes = [...dataFlow, ...semanticFlow].filter(
      n => n.role === 'transform' && /[A-Za-z_$][\w$.]*\s*\(/.test(n.expr ?? n.code ?? '')
    )

    if (hasPartialTransform) {
      gaps.push({
        target: k.name,
        kind: 'missing-transform',
        reason: '找到转换函数调用点，函数在索引中存在但无法获取函数体（PARTIAL）。',
        retrievalHint: `通过 TraversalEngine 读取转换函数的完整实现`,
      })
    } else if (transformNodes.length > 0) {
      // Use Semantic Kernel + Contract Extractor for blackbox transforms
      const semantics = extractBlackboxSemantics(transformNodes, k.definition.file)
      const contractGaps = extractContractGaps(semantics)
      const merged = mergeContractGaps(gaps, contractGaps)
      // Return early for transform contracts, but still preserve source semantic gaps below.
      return mergeGaps(
        merged.length > gaps.length ? merged : gaps,
        buildSemanticContractGaps(k, dataFlow, userMessage, questionPlan),
      )
    } else {
      gaps.push({
        target: k.name,
        kind: 'missing-transform',
        reason: '没有看到该值进入转换/计算函数的实现或调用点。',
        retrievalHint: `继续查找 ${k.name} 的调用点、格式化函数和 computed 依赖`,
      })
    }
  }

  if (!hasSemantic) {
    gaps.push({
      target: k.name,
      kind: 'missing-semantic',
      reason: '没有找到用户症状对应的 UI 展示或消费位置。',
      retrievalHint: `继续查找模板中展示 ${k.name} 的位置，或用户描述里的 UI 字段`,
    })
  }

  return mergeGaps(gaps, buildSemanticContractGaps(k, dataFlow, userMessage, questionPlan))
}

function renderChain(title: string, nodes: NumberedNode[], emptyText: string, budget: number): string {
  const parts = [`=====================\n${title}\n=====================`]
  if (nodes.length === 0) {
    parts.push(emptyText)
    return parts.join('\n')
  }

  const perNodeBudget = Math.max(80, Math.floor(budget / nodes.length))
  for (const node of nodes) {
    parts.push(renderNode(node, perNodeBudget))
  }
  return parts.join('\n')
}

function renderGaps(gaps: EvidenceGap[]): string {
  const parts = ['=====================\nFEEDBACK / GAPS\n=====================']
  if (gaps.length === 0) {
    parts.push('当前没有显式 G* 缺口。仍需以 KNOWLEDGE CLOSURE STATE 为准，不能把某一层闭环当作全部闭环。')
    return parts.join('\n')
  }

  gaps.slice(0, 8).forEach((gap, index) => {
    parts.push(`[G${index + 1}] ${literal(gap.target)} — ${gap.kind}`)
    parts.push(`缺口: ${gap.reason}`)
    parts.push(`Retrieval Hint: ${gap.retrievalHint}`)
  })
  if (gaps.length > 8) {
    parts.push(`... ${gaps.length - 8} additional gaps omitted from prompt rendering.`)
  }
  return parts.join('\n')
}

function buildClosureState(gaps: EvidenceGap[], coreExtractions: CoreExtraction[]): ClosureDimension[] {
  const hasDataGap = gaps.some(g => g.kind === 'missing-data-source')
  const hasTransformGap = gaps.some(g => g.kind === 'missing-transform')
  const hasDisplayGap = gaps.some(g => g.kind === 'missing-semantic' && /展示|UI|消费位置/.test(g.reason))
  const hasSourceSemanticGap = gaps.some(g =>
    g.kind === 'missing-semantic' && /业务单位|量纲|单位契约|业务语义|业务契约|预处理/.test(g.reason),
  )
  const hasAnyBlockingGap = gaps.some(g =>
    g.kind === 'missing-data-source' || g.kind === 'missing-transform' || g.kind === 'missing-semantic',
  )

  return [
    {
      layer: 'structural',
      status: hasDataGap || hasDisplayGap ? 'OPEN' : 'CLOSED',
      evidence: hasDataGap || hasDisplayGap
        ? '数据来源或展示绑定仍有缺口。'
        : '数据路径和展示/消费路径均有可引用证据节点。',
      openQuestion: hasDataGap ? '真实取值最早从哪里进入前端？' : hasDisplayGap ? '用户症状对应哪个展示绑定？' : undefined,
    },
    {
      layer: 'behavior',
      status: hasTransformGap ? 'OPEN' : 'CLOSED',
      evidence: hasTransformGap
        ? '存在未解析的转换/计算函数。'
        : coreExtractions.length > 0
          ? `已压缩 ${coreExtractions.length} 个转换/计算函数的关键行为。`
          : '当前证据未显示必须验证的转换黑盒。',
      openQuestion: hasTransformGap ? '转换/计算函数真实执行了什么行为？' : undefined,
    },
    {
      layer: 'semantic',
      status: hasSourceSemanticGap ? 'OPEN' : hasDisplayGap ? 'PARTIAL' : 'CLOSED',
      evidence: hasSourceSemanticGap
        ? '已找到字段链路，但字段的业务单位语义仍未知。'
        : hasDisplayGap
          ? '展示语义缺少直接绑定证据。'
          : '当前没有检测到未闭合的展示语义缺口。',
      openQuestion: hasSourceSemanticGap ? '传入数值字段的业务单位或量纲是什么？' : undefined,
    },
    {
      layer: 'contract',
      status: hasSourceSemanticGap || hasDataGap ? 'OPEN' : 'CLOSED',
      evidence: hasSourceSemanticGap || hasDataGap
        ? '前后端/外部输入契约尚未由代码证据确认。'
        : '当前证据没有发现未验证的外部契约缺口。',
      openQuestion: hasSourceSemanticGap ? '接口或后端是否保证该字段已经按当前上下文预处理？' : undefined,
    },
    {
      layer: 'causal',
      status: hasAnyBlockingGap ? 'OPEN' : 'CLOSED',
      evidence: hasAnyBlockingGap
        ? '仍存在会改变结论分支的关键问题，不能输出确定根因或修复 diff。'
        : '没有检测到阻断核心问题回答的缺口。',
      openQuestion: hasAnyBlockingGap ? '先回答最高价值 open question，再判断是否可收敛。' : undefined,
    },
  ]
}

function renderClosureState(state: ClosureDimension[]): string {
  const parts = ['=====================\nKNOWLEDGE CLOSURE STATE\n=====================']
  for (const item of state) {
    parts.push(`${item.layer}: ${item.status} — ${item.evidence}`)
    if (item.openQuestion) parts.push(`  Open Question: ${item.openQuestion}`)
  }
  return parts.join('\n')
}

function renderCompactClosureState(state: ClosureDimension[]): string {
  return `CLOSURE: ${state.map(item => `${item.layer}=${item.status}`).join(', ')}`
}

function questionUtility(gap: EvidenceGap): number {
  if (/业务单位|量纲|单位契约|业务契约|预处理/.test(gap.reason)) return 5
  if (gap.kind === 'missing-data-source') return 5
  if (gap.kind === 'missing-transform') return 4
  if (gap.kind === 'missing-semantic') return 3
  return 1
}

function questionForGap(gap: EvidenceGap): string {
  if (/业务单位|量纲|单位契约|业务契约|预处理/.test(gap.reason)) {
    if (gap.target.includes('*')) {
      return `${literal(gap.target)} 这些输入数值字段的业务单位/量纲是什么，是否已经按相关上下文预处理？`
    }
    return `${literal(gap.target)} 这个传入 number 的业务单位/量纲是什么，是否已经按相关上下文预处理？`
  }
  if (gap.kind === 'missing-data-source') return `${literal(gap.target)} 的真实取值最早从哪里进入前端？`
  if (gap.kind === 'missing-transform') return `${literal(gap.target)} 的转换/计算函数真实实现是什么？`
  if (gap.kind === 'missing-semantic') return `${literal(gap.target)} 对应的 UI 展示或业务语义是什么？`
  return `${literal(gap.target)} 缺少哪条关键证据？`
}

function buildNextQuestions(gaps: EvidenceGap[]): QuestionCandidate[] {
  const seen = new Set<string>()
  const questions: QuestionCandidate[] = []
  for (const gap of gaps) {
    const question = questionForGap(gap)
    if (seen.has(question)) continue
    seen.add(question)
    questions.push({
      id: `Q${questions.length + 1}`,
      question,
      target: gap.target,
      utility: questionUtility(gap),
      reason: gap.reason,
      retrievalHint: gap.retrievalHint,
    })
  }
  return questions.sort((a, b) => b.utility - a.utility)
}

function buildCausalPath(
  dataNodes: NumberedNode[],
  semanticNodes: NumberedNode[],
  gaps: EvidenceGap[],
): CausalPathStep[] {
  const steps: CausalPathStep[] = []
  const pushNode = (node: NumberedNode | undefined, label: string) => {
    if (!node) return
    if (steps.some(step => step.ref === node.evidenceId)) return
    steps.push({ ref: node.evidenceId, label })
  }

  pushNode(semanticNodes.find(node => node.role === 'display'), 'UI display / observed surface')
  pushNode(dataNodes.find(node => node.role === 'definition'), 'tracked value definition')
  pushNode(dataNodes.find(node => node.role === 'source'), 'external value enters frontend')
  pushNode(dataNodes.find(node => node.role === 'assignment'), 'value assignment')
  pushNode(dataNodes.find(node => node.role === 'transform'), 'transform behavior')

  const frontierGap = gaps.find(gap => /业务单位|量纲|单位契约|业务契约|预处理/.test(gap.reason)) ?? gaps[0]
  if (frontierGap) {
    steps.push({
      ref: 'G1',
      label: `frontier: ${literal(frontierGap.target)} contract`,
    })
  }

  return steps
}

function renderCausalPath(steps: CausalPathStep[]): string {
  if (steps.length === 0) return ''
  const parts = ['=====================\nCAUSAL PATH FRONTIER\n=====================']
  parts.push(steps.map(step => `[${step.ref}] ${step.label}`).join('\n  -> '))
  parts.push('Only frontier gaps on this path should drive QUESTION REDUCTION.')
  return parts.join('\n')
}

function renderQuestionReduction(questions: QuestionCandidate[]): string {
  const parts = ['=====================\nQUESTION REDUCTION\n=====================']
  if (questions.length === 0) {
    parts.push('没有检测到会改变结论分支的 open question。可以在证据范围内回答，但仍禁止补造未见证据。')
    return parts.join('\n')
  }

  const top = questions[0]
  parts.push(`Highest Value Question: [${top.id}] ${top.question}`)
  parts.push(`Utility: ${top.utility}/5`)
  parts.push(`Why: ${top.reason}`)
  parts.push(`Retrieval: ${top.retrievalHint}`)
  parts.push('AtA rule: ask only this question unless new evidence changes the minimum blocking gap.')

  return parts.join('\n')
}

function hasText(nodes: NumberedNode[], pattern: RegExp): NumberedNode | undefined {
  return nodes.find(node => pattern.test(`${node.expr ?? ''}\n${node.context ?? ''}\n${node.code ?? ''}\n${node.note ?? ''}`))
}

function compactCodeLiteral(text: string, maxLength = 120): string {
  const compacted = text.replace(/\s+/g, ' ').trim()
  if (compacted.length <= maxLength) return compacted
  return `${compacted.slice(0, maxLength - 1)}…`
}

function lineLooksLikeTransformBehavior(code: string): boolean {
  return /(?:\breturn\b|[?:]|[*/]\s*\d+(?:\.\d+)?|\d+(?:\.\d+)?\s*[*/]|unit|mode|type|scale|factor|multiplier|convert|format|toFixed|round|ceil|floor)/i.test(code)
}

function summarizeTransformBehavior(transformMapping: CoreExtraction | undefined, transformEvidenceNode: NumberedNode | undefined): { text: string; label: string; evidence?: string } | undefined {
  if (transformMapping) {
    const lines = transformMapping.lines
      .filter(line => line.role === 'core' && lineLooksLikeTransformBehavior(line.code))
      .slice(0, 3)
    const snippets = lines.map(line => literal(compactCodeLiteral(line.code)))
    const behavior = snippets.length > 0
      ? `关键执行行为已知：${snippets.join('；')}。`
      : '关键执行行为已知。'
    return {
      text: `转换/计算函数 ${literal(transformMapping.functionName)} 的${behavior}`,
      label: `转换/计算函数 ${literal(transformMapping.functionName)}`,
      evidence: `CORE ${transformMapping.functionName}`,
    }
  }

  if (transformEvidenceNode) {
    const source = transformEvidenceNode.expr
      ?? (transformEvidenceNode.code ? extractKeyLines(transformEvidenceNode.code, 1) : '')
    const snippet = source ? `：${literal(compactCodeLiteral(source))}` : ''
    return {
      text: `转换/计算行为已知${snippet}。`,
      label: '已确认的转换/计算行为',
      evidence: transformEvidenceNode.evidenceId,
    }
  }

  return undefined
}

function buildTypedBoundaryFacts(
  dataNodes: NumberedNode[],
  gaps: EvidenceGap[],
  coreExtractions: CoreExtraction[],
): TypedBoundaryFact[] {
  const facts: TypedBoundaryFact[] = []

  const transformMapping = coreExtractions.find(ext =>
    ext.lines.some(line => lineLooksLikeTransformBehavior(line.code)),
  )
  const transformEvidenceNode = hasText(dataNodes, /(?:multiplier|factor|scale|convert|format|toFixed|return|[*/]\s*\d+(?:\.\d+)?|unit\s*[=!]=)/i)
  const transformFact = summarizeTransformBehavior(transformMapping, transformEvidenceNode)
  if (transformFact) {
    facts.push({
      id: `T${facts.length + 1}`,
      status: 'KNOWN',
      fact: transformFact.text,
      canonicalText: transformFact.text,
      evidence: transformFact.evidence,
    })
  }

  const sourceContractGaps = gaps.filter(gap =>
    gap.kind === 'missing-semantic' && /业务单位|量纲|单位契约|业务契约|预处理/.test(gap.reason),
  )
  for (const gap of sourceContractGaps) {
    const fact = `${literal(gap.target)} 的后端/外部输入业务单位、量纲或预处理契约未知；当前只知道它作为 number 进入前端链路。`
    const boundaryText = `${literal(gap.target)} 的后端/API 输入业务契约`
    facts.push({
      id: `T${facts.length + 1}`,
      status: 'UNKNOWN',
      fact,
      canonicalText: fact,
      boundaryText,
    })
  }

  if (transformFact && sourceContractGaps.length > 0) {
    const target = literal(sourceContractGaps[0].target)
    const fact = `可推导出的最小判定点：${target} 已进入${transformFact.label} 所在链路，但该输入字段的后端/API 业务契约未知；因此当前应优先检查输入契约是否与已确认的转换/计算行为一致。`
    facts.push({
      id: `T${facts.length + 1}`,
      status: 'DERIVED',
      fact,
      canonicalText: fact,
      evidence: transformFact.evidence,
    })
  }

  return facts
}

function renderTypedBoundaryFacts(facts: TypedBoundaryFact[]): string {
  if (facts.length === 0) return ''
  const parts = ['=====================\nTYPED BOUNDARY FACTS\n=====================']
  for (const fact of facts) {
    const evidence = fact.evidence ? ` (${fact.evidence})` : ''
    parts.push(`[${fact.id}] ${fact.status}: ${fact.fact}${evidence}`)
  }
  return parts.join('\n')
}

function extractBacktickLiterals(text: string): string[] {
  const matches = [...text.matchAll(/`([^`]+)`/g)]
  return matches.map(match => match[1]).filter(Boolean)
}

function collectCanonicalSymbols(
  dataNodes: NumberedNode[],
  semanticNodes: NumberedNode[],
  gaps: EvidenceGap[],
  questions: QuestionCandidate[],
  typedFacts: TypedBoundaryFact[],
  coreExtractions: CoreExtraction[],
): string[] {
  const symbols = new Set<string>()
  const add = (value?: string) => {
    if (!value) return
    const trimmed = value.trim()
    if (!trimmed) return
    if (trimmed.length > 120) return
    symbols.add(trimmed)
  }

  for (const gap of gaps) add(gap.target)
  for (const question of questions) {
    for (const value of extractBacktickLiterals(question.question)) add(value)
  }
  for (const fact of typedFacts) {
    for (const value of extractBacktickLiterals(fact.fact)) add(value)
  }
  for (const ext of coreExtractions) add(ext.functionName)

  for (const node of [...dataNodes, ...semanticNodes]) {
    if (node.expr) {
      for (const path of extractPropertyPaths(node.expr)) add(path)
    }
    if (node.code) {
      for (const path of extractPropertyPaths(extractKeyLines(node.code, 1))) add(path)
    }
  }

  return [...symbols].slice(0, 24)
}

function renderCanonicalSymbols(symbols: string[]): string {
  if (symbols.length === 0) return ''
  const parts = ['=====================\nCANONICAL SYMBOL RENDERING\n=====================']
  parts.push('LLM must copy code identifiers from this list or from other backtick literals above. Do not rewrite underscores, stars, case, or path segments.')
  for (const symbol of symbols) {
    parts.push(`- ${literal(symbol)}`)
  }
  return parts.join('\n')
}

function renderMinimalEvidenceProtocol(
  facts: TypedBoundaryFact[],
  questions: QuestionCandidate[],
): string {
  const parts = ['=====================\nMINIMAL EVIDENCE PROTOCOL\n=====================']
  const knownSupport = facts.filter(fact => fact.status === 'KNOWN').slice(0, 2)
  const derivedBoundary = facts.find(fact => fact.status === 'DERIVED')
  const blockingUnknown = facts.find(fact => fact.status === 'UNKNOWN')
  const topQuestion = questions[0]

  parts.push('AtA 目标：用最小充分证据集回答当前最正确答案；LLM 只负责表达，不负责重新解释证据。')
  parts.push('Evidence ownership: copy canonicalText verbatim when citing facts; do not rewrite code identifiers.')

  parts.push('Required proof set for current answer:')
  if (knownSupport.length > 0) {
    parts.push('Known support:')
    for (const fact of knownSupport) {
      const evidence = fact.evidence ? ` (${fact.evidence})` : ''
      parts.push(`- [${fact.id}] ${fact.canonicalText}${evidence}`)
    }
  } else {
    parts.push('Known support:')
    parts.push('- None.')
  }

  parts.push('Blocking unknown:')
  if (blockingUnknown) {
    parts.push(`- [${blockingUnknown.id}] ${blockingUnknown.canonicalText}`)
  } else if (topQuestion) {
    parts.push(`- ${topQuestion.reason}`)
  } else {
    parts.push('- 未检测到；只在已确认事实范围内回答。')
  }

  if (derivedBoundary) {
    const evidence = derivedBoundary.evidence ? ` (${derivedBoundary.evidence})` : ''
    parts.push('Current answer boundary:')
    parts.push(`- [${derivedBoundary.id}] ${derivedBoundary.canonicalText}${evidence}`)
  }

  if (blockingUnknown) {
    const boundaryText = blockingUnknown.boundaryText ?? blockingUnknown.canonicalText
    parts.push('Directional diagnosis seed:')
    parts.push(`- 当前最可疑边界: 基于已知前端证据，当前应优先检查 ${boundaryText}；这不是最终根因，只是下一步最高价值验证边界。`)
  } else if (topQuestion) {
    parts.push('Directional diagnosis seed:')
    parts.push(`- 当前最可疑边界: 当前应优先验证 ${topQuestion.reason}；这不是最终根因，只是下一步最高价值验证边界。`)
  }

  parts.push('Answer seed:')
  if (derivedBoundary) {
    parts.push(`- 当前能回答: ${derivedBoundary.canonicalText}`)
  } else if (blockingUnknown) {
    parts.push(`- 当前能回答: 当前最小判定点卡在 ${blockingUnknown.canonicalText}`)
  }

  const minimumEvidence = [...knownSupport, blockingUnknown].filter((fact): fact is TypedBoundaryFact => Boolean(fact))
  if (minimumEvidence.length > 0) {
    parts.push('最小依据:')
    for (const fact of minimumEvidence) {
      const evidence = fact.evidence ? ` (${fact.evidence})` : ''
      parts.push(`- [${fact.id}] ${fact.canonicalText}${evidence}`)
    }
  }

  if (blockingUnknown) {
    parts.push(`- 最小缺失证据: ${blockingUnknown.canonicalText}`)
  } else if (topQuestion) {
    parts.push(`- 最小缺失证据: ${topQuestion.reason}`)
  }

  if (topQuestion) {
    parts.push('下一问:')
    parts.push(`- [${topQuestion.id}] ${topQuestion.question}`)
  }

  if (derivedBoundary || blockingUnknown || knownSupport.length > 0 || topQuestion) {
    parts.push('HUMAN ANSWER SEED:')
    if (blockingUnknown) {
      const boundaryText = blockingUnknown.boundaryText ?? blockingUnknown.canonicalText
      parts.push(`- 结论先说: 现在最该查的是 ${boundaryText}。`)
    } else if (derivedBoundary) {
      parts.push(`- 结论先说: ${derivedBoundary.canonicalText}`)
    }
    if (derivedBoundary) {
      parts.push(`- 为什么: ${derivedBoundary.canonicalText}`)
    } else if (knownSupport.length > 0 && blockingUnknown) {
      parts.push(`- 为什么: 已有证据能确认代码行为，但 ${blockingUnknown.canonicalText}`)
    }
    if (topQuestion) {
      parts.push(`- 下一步: ${topQuestion.question}`)
    }
    if (minimumEvidence.length > 0) {
      parts.push(`- 依据: ${minimumEvidence.map(fact => `[${fact.id}] ${fact.canonicalText}${fact.evidence ? ` (${fact.evidence})` : ''}`).join('；')}`)
    }
  }

  return parts.join('\n')
}

function renderCoreExtractions(extractions: CoreExtraction[]): string {
  if (extractions.length === 0) return ''
  const parts = ['=====================\nCORE CODE EXTRACTION\n=====================']

  for (const ext of extractions) {
    const coreLines = ext.lines.filter(l => l.role === 'core')
    const secondaryLines = ext.lines.filter(l => l.role === 'secondary')

    parts.push(`函数 ${ext.functionName}() (共 ${ext.totalLines} 行，提取核心 ${ext.lines.length} 行)`)

    if (coreLines.length > 0) {
      parts.push('【核心代码 — 直接关联问题】')
      for (const line of coreLines) {
        parts.push(`  L${line.line}: ${line.code}`)
        parts.push(`    ^ ${line.reason} (${line.score}分)`)
      }
    }

    if (secondaryLines.length > 0) {
      parts.push('【次要代码 — 辅助理解】')
      for (const line of secondaryLines) {
        parts.push(`  L${line.line}: ${line.code}`)
        parts.push(`    ^ ${line.reason} (${line.score}分)`)
      }
    }
  }

  return parts.join('\n')
}

function renderCompilerTask(): string {
  return `=====================
REASONING TASK
=====================
你要回答 QUESTION PLAN 的 CORE QUESTION，但职责是先判断当前是否可回答：
1. 先读取 MINIMAL EVIDENCE PROTOCOL；它定义了 Required proof set 和 Answer seed
2. 再读取 KNOWLEDGE CLOSURE STATE；只要 semantic/contract/causal 为 OPEN，就不要输出确定根因或修复 diff
3. 如果不可回答，必须按“当前能回答 / 当前最可疑边界 / 最小依据 / 最小缺失证据 / 下一问”五段输出
4. 读取 TYPED BOUNDARY FACTS；KNOWN 事实不能再被描述为未知，UNKNOWN 事实不能被补造成已知
5. 启发式期望只能作为待验证假设，不是代码事实
6. 只有 structural + behavior + semantic + contract + causal 均闭合时，才给确定根因
7. 不要把“发现字段/函数”当作“字段业务语义/接口契约已知”
8. 已确认的代码行为不能重新放回根因候选池；如果 TYPED BOUNDARY FACTS 已确认某个转换/计算行为，就不要把“该行为未知”或“该行为未执行”作为当前同等级候选，除非有新的 D* 证据支持
9. “不能确认最终根因”不等于“不能定位边界”：必须说明当前问题已经收敛到哪个最小可疑边界
10. 不能把“行为已知”写成“业务正确性已证明”；已知函数执行了某个转换/计算行为，不等于已证明该行为符合接口或业务契约
11. Evidence layer owns symbol rendering：所有代码标识符、字段路径、路径模式、函数名必须从 Answer seed / canonicalText / 上方证据里的反引号文本复制，禁止改写下划线、星号、大小写或路径层级
12. 不要列完整分支树；只输出会改变答案的那个最小缺失证据`
}

function renderAnswerFormat(): string {
  return `=====================
ANSWER FORMAT WHEN OPEN
=====================
如果 semantic/contract/causal 任一层为 OPEN，严格使用这个结构：

## 当前能回答
- 优先复用 MINIMAL EVIDENCE PROTOCOL 里的“当前能回答” Answer seed。
- 可以压缩措辞，但不要改写任何代码标识符。

## 当前最可疑边界
- 复制 MINIMAL EVIDENCE PROTOCOL 里的“当前最可疑边界”。
- 必须说明这是优先验证边界，不是最终根因。

## 最小依据
- 复制 MINIMAL EVIDENCE PROTOCOL 里的“最小依据”。
- 必须同时包含 Known support 和 Blocking unknown。

## 最小缺失证据
- 复制 MINIMAL EVIDENCE PROTOCOL 里的“最小缺失证据”。
- 不要枚举多个可能分支。

## 下一问
- 复制 MINIMAL EVIDENCE PROTOCOL 或 QUESTION REDUCTION 的最高价值问题。`
}

function renderConstraints(): string {
  return `=====================
CONSTRAINTS
=====================
- D*（confirmed）：代码直接证明，可作为根因证据
- S*（strong-inference）：从UI/症状推断，不能作为根因，只能辅助理解
- I*（weak-inference）：UI反推后端，未见原始定义，禁止作为根因证据
- 每个关键判断必须引用 D* 证据编号（S*/I* 只能辅助）
- 不要把 UI 展示文本反推成代码层真实取值
- 不要把用户症状当成代码事实；症状只能作为 S* 证据
- 不要把启发式期望当成代码事实或接口契约
- 不要用启发式阈值或量级猜测补造业务规则作为修复，除非代码或接口契约明确定义了这个规则
- 已知单位控制值的编码含义，不等于已知后端数值字段的物理单位
- 已确认的转换/计算行为不能被重新描述为未知或可疑候选；只能说其业务正确性取决于输入字段契约
- 看到转换函数调用但没有实现时，只能说明参数和调用位置，不能脑补转换逻辑
- 如果缺少代码事实、展示绑定、数据来源或转换实现，结论必须标为证据不足并列出 G*
- 证据置信等级：D* > S* > I*，等级低的不能支撑等级高的结论`
}

/**
 * Build anchored investigate context.
 *
 * Kept as formatContext() for compatibility with ReasoningProtocol.
 */
export function formatContext(
  knowledge: VariableKnowledge[],
  symbolEntries: SymbolEntry[],
  userMessage: string,
  templateEntities: string[] = [],
  maxTokens = 2200,
  questionPlan?: QuestionPlan,
): FormattedContext {
  const entityNames = knowledge.map(k => k.name)
  const goal = extractGoal(userMessage, entityNames, questionPlan)

  const scored = knowledge.map(k => ({
    knowledge: k,
    score: scoreEvidence(k, templateEntities.includes(k.name)),
  }))
  scored.sort((a, b) => b.score - a.score)

  const evidenceBudget = Math.floor(maxTokens * 0.55)
  const chainBudget = Math.floor(evidenceBudget / Math.max(scored.length, 1))

  const parts: string[] = []
  const blocks: CompiledEvidenceBlock[] = []
  const gaps: EvidenceGap[] = []
  const coreExtractions: CoreExtraction[] = []
  const extractedFunctionNames = new Set<string>()
  const allDataNodes: NumberedNode[] = []
  const allSemanticNodes: NumberedNode[] = []
  let nextDataId = 1
  let nextSemanticId = 1

  if (questionPlan) {
    parts.push(renderQuestionPlan(questionPlan))
  }
  parts.push(`=====================\nGOAL\n=====================\n${goal}`)
  parts.push(`=====================\nQUESTION ANCHOR\n=====================\n${questionPlan?.coreQuestion || userMessage || '未提供明确症状文本'}`)

  for (const item of scored) {
    const k = item.knowledge
    const isTemplateEntity = templateEntities.includes(k.name)
    const dataFlow = sortChain(
      k.dataFlow && k.dataFlow.length > 0 ? k.dataFlow : buildFallbackDataFlow(k),
      'data',
    )
    const runtimeSemanticFlow = k.semanticFlow && k.semanticFlow.length > 0
      ? k.semanticFlow
      : buildFallbackSemanticFlow(k, userMessage, isTemplateEntity)
    const hasSymptom = runtimeSemanticFlow.some(node => node.role === 'symptom')
    const semanticFlow = sortChain(
      hasSymptom
        ? runtimeSemanticFlow
        : [...buildSymptomFlow(k, userMessage, isTemplateEntity), ...runtimeSemanticFlow],
      'semantic',
    )

    const numberedData = numberChain(dataFlow, 'D', nextDataId)

    // 严格分离代码/展示事实与推断，避免同一 strong-inference 同时编号成 S* 和 I*。
    const confirmedSemantic = semanticFlow.filter(n => !n.confidence || n.confidence === 'confirmed')
    const strongInfSemantic = semanticFlow.filter(n => n.confidence === 'strong-inference')
    const numberedSemantic = numberChain(confirmedSemantic, 'S', nextSemanticId)
    const numberedInference = numberChain(strongInfSemantic, 'I', nextSemanticId + confirmedSemantic.length)
    allDataNodes.push(...numberedData)
    allSemanticNodes.push(...numberedSemantic)
    nextDataId += numberedData.length
    nextSemanticId += numberedSemantic.length + numberedInference.length
    const generatedGaps = buildGaps(k, dataFlow, semanticFlow, userMessage, questionPlan)
    const variableGaps = k.gaps && k.gaps.length > 0
      ? mergeGaps(k.gaps, generatedGaps)
      : generatedGaps
    gaps.push(...variableGaps)

    // Extract core code from resolved transforms (function body is available)
    const resolvedTransforms = dataFlow.filter(n => n.role === 'transform' && n.resolution === 'RESOLVED' && n.code)
    if (resolvedTransforms.length > 0) {
      const extracted = extractCoreCodeFromTransforms(resolvedTransforms, k.definition.file)
      for (const item of extracted) {
        if (extractedFunctionNames.has(item.functionName)) continue
        extractedFunctionNames.add(item.functionName)
        coreExtractions.push(item)
      }
    }

    const blockParts = [
      `VARIABLE: ${k.name} (${k.kind})`,
      renderChain('CODE FACTS / DATA PATH', numberedData, '没有可用的代码事实/数据路径。', Math.floor(chainBudget * 0.6)),
      renderChain('OBSERVED CONTEXT / UI SURFACE', numberedSemantic, '没有可用的用户症状/UI 展示信息。', Math.floor(chainBudget * 0.4)),
    ]

    if (numberedInference.length > 0) {
      blockParts.push(renderChain('INFERRED CONTEXT (辅助参考)', numberedInference, '', Math.floor(chainBudget * 0.2)))
    }

    const content = blockParts.join('\n')
    blocks.push({
      id: k.name,
      content,
      score: item.score,
    })
    parts.push(content)
  }

  if (symbolEntries.length > 0) {
    parts.push('=====================\nSYMBOL MAP\n=====================')
    for (const entry of symbolEntries.slice(0, 20)) {
      parts.push(`${entry.name} -> ${entry.file}:${entry.line} (${entry.kind})`)
    }
  }

  // Render core code extractions (key lines from resolved function bodies)
  const coreText = renderCoreExtractions(coreExtractions)
  if (coreText) parts.push(coreText)

  const closureState = buildClosureState(gaps, coreExtractions)
  const nextQuestions = buildNextQuestions(gaps)
  const causalPath = buildCausalPath(allDataNodes, allSemanticNodes, gaps)
  const typedFacts = buildTypedBoundaryFacts(allDataNodes, gaps, coreExtractions)
  const canonicalSymbols = collectCanonicalSymbols(
    allDataNodes,
    allSemanticNodes,
    gaps,
    nextQuestions,
    typedFacts,
    coreExtractions,
  )
  const typedFactsText = renderTypedBoundaryFacts(typedFacts)
  const canonicalSymbolsText = renderCanonicalSymbols(canonicalSymbols)
  const minimalEvidenceProtocolText = renderMinimalEvidenceProtocol(typedFacts, nextQuestions)
  const causalPathText = renderCausalPath(causalPath)
  if (causalPathText) parts.push(causalPathText)
  if (typedFactsText) parts.push(typedFactsText)
  if (canonicalSymbolsText) parts.push(canonicalSymbolsText)
  parts.push(minimalEvidenceProtocolText)

  parts.push(renderGaps(gaps))
  parts.push(renderClosureState(closureState))
  parts.push(renderQuestionReduction(nextQuestions))

  parts.push(renderCompilerTask())
  parts.push(renderAnswerFormat())
  parts.push(renderConstraints())

  const text = parts.join('\n')
  const compactParts: string[] = []
  if (questionPlan) compactParts.push(renderQuestionPlan(questionPlan))
  compactParts.push(`=====================\nGOAL\n=====================\n${goal}`)
  compactParts.push(minimalEvidenceProtocolText)
  compactParts.push(renderCompactClosureState(closureState))
  const compactText = compactParts.join('\n')

  return {
    goal,
    evidenceBlocks: blocks,
    symbolMap: symbolEntries.slice(0, 20),
    gaps,
    closureState,
    nextQuestions,
    coreExtractions,
    totalTokens: estimateTokens(text),
    compactTokens: estimateTokens(compactText),
    text,
    compactText,
  }
}
