/**
 * Evidence Compiler — dual-chain context for investigate.
 *
 * Data Flow Chain: the code/variable execution path Runtime can prove.
 * Semantic Flow Chain: the UI/user-observed symptom path.
 * Feedback/Gaps: missing links that Retrieval should fetch next.
 *
 * The compiler does not infer root cause. It only shapes attention:
 * concrete evidence first, then the exact gaps that prevent closure.
 */

import type { EvidenceFlowNode, EvidenceGap, VariableKnowledge, ConvergenceResult } from './types.js'
import { ConvergenceEngine } from './convergenceEngine.js'
import { EvidenceMerger } from './evidenceMerger.js'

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
  /** 竞争因果空间（ConvergenceEngine 输出） */
  convergence?: ConvergenceResult
  totalTokens: number
  text: string
}

type ChainKind = 'data' | 'semantic'

interface NumberedNode extends EvidenceFlowNode {
  evidenceId: string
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

export function extractGoal(userMessage: string, entities: string[]): string {
  const suffix = '用 Data Flow Chain 对齐 Semantic Flow Chain，判断是否闭环'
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
  const expr = node.expr ? ` -> ${node.expr}` : ''

  parts.push(`[${node.evidenceId}] ${roleLabel(node)}: ${location}${context}${expr}`)
  if (node.note) {
    parts.push(`说明: ${node.note}`)
  }

  if (node.code && estimateTokens(parts.join('\n')) < tokenBudget) {
    const code = extractKeyLines(node.code)
    parts.push('```')
    parts.push(code)
    parts.push('```')
  }

  return parts.join('\n')
}

function numberChain(nodes: EvidenceFlowNode[], prefix: 'D' | 'S', startAt = 1): NumberedNode[] {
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
    if (read.context === 'call') {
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
  }]
}

function buildGaps(k: VariableKnowledge, dataFlow: EvidenceFlowNode[], semanticFlow: EvidenceFlowNode[]): EvidenceGap[] {
  const gaps: EvidenceGap[] = []
  const hasSource = dataFlow.some(node => node.role === 'source' || node.role === 'assignment')
  const hasTransform = dataFlow.some(node => node.role === 'transform')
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
    if (hasPartialTransform) {
      gaps.push({
        target: k.name,
        kind: 'missing-transform',
        reason: '找到转换函数调用点，函数在索引中存在但无法获取函数体（PARTIAL）。',
        retrievalHint: `通过 TraversalEngine 读取转换函数的完整实现`,
      })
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

  return gaps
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
    parts.push('当前证据具备闭环条件：Data Flow 和 Semantic Flow 都有可引用节点。')
    return parts.join('\n')
  }

  gaps.forEach((gap, index) => {
    parts.push(`[G${index + 1}] ${gap.target} — ${gap.kind}`)
    parts.push(`缺口: ${gap.reason}`)
    parts.push(`Retrieval Hint: ${gap.retrievalHint}`)
  })
  return parts.join('\n')
}

function renderCompilerTask(): string {
  return `=====================
EVIDENCE COMPILER TASK
=====================
你要把两条链路对齐，而不是自由联想：
1. 先沿 Data Flow Chain 说明真实执行路径能证明什么
2. 再沿 Semantic Flow Chain 说明用户看到/描述的症状是什么
3. 只在 D* 证据和 S* 证据能闭环时给确定根因
4. 如果链路断开，优先输出缺口 G* 和下一步检索方向，不要生成修复`
}

function renderConstraints(): string {
  return `=====================
CONSTRAINTS
=====================
- 每个关键判断必须引用 D* 或 S* 证据编号
- 不要把 Semantic Flow 的展示文本反推成 Data Flow 的真实取值
- 不要把用户症状当成代码事实；症状只能作为 S* 证据
- 看到转换函数调用但没有实现时，只能说明参数和调用位置，不能脑补转换逻辑
- 如果缺少 Data/Semantic 任一链路，结论必须标为证据不足并列出 G*`
}

/**
 * Build dual-chain context.
 *
 * Kept as formatContext() for compatibility with ReasoningProtocol.
 */
export function formatContext(
  knowledge: VariableKnowledge[],
  symbolEntries: SymbolEntry[],
  userMessage: string,
  templateEntities: string[] = [],
  maxTokens = 2200,
): FormattedContext {  const entityNames = knowledge.map(k => k.name)
  const goal = extractGoal(userMessage, entityNames)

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
  let nextDataId = 1
  let nextSemanticId = 1

  parts.push(`=====================\nGOAL\n=====================\n${goal}`)
  parts.push(`=====================\nUSER QUESTION / SYMPTOM\n=====================\n${userMessage || '未提供明确症状文本'}`)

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
    const numberedSemantic = numberChain(semanticFlow, 'S', nextSemanticId)
    nextDataId += numberedData.length
    nextSemanticId += numberedSemantic.length
    const variableGaps = k.gaps && k.gaps.length > 0 ? k.gaps : buildGaps(k, dataFlow, semanticFlow)
    gaps.push(...variableGaps)

    const blockParts = [
      `VARIABLE: ${k.name} (${k.kind})`,
      renderChain('DATA FLOW CHAIN', numberedData, '没有可用的 Data Flow 证据。', Math.floor(chainBudget * 0.6)),
      renderChain('SEMANTIC FLOW CHAIN', numberedSemantic, '没有可用的 Semantic Flow 证据。', Math.floor(chainBudget * 0.4)),
    ]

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

  parts.push(renderGaps(gaps))
  parts.push(renderCompilerTask())
  parts.push(renderConstraints())

  // ─── Convergence: 竞争因果候选 ───────────────────────
  const merger = new EvidenceMerger()
  const mergedEvidence = merger.merge(knowledge)

  const engine = new ConvergenceEngine()
  const convergenceResult = engine.run(mergedEvidence)

  const convergenceRenderer = createConvergenceRenderer(convergenceResult)
  if (convergenceRenderer) {
    parts.push(convergenceRenderer.render())
  }

  const text = parts.join('\n')
  return {
    goal,
    evidenceBlocks: blocks,
    symbolMap: symbolEntries.slice(0, 20),
    gaps,
    convergence: convergenceResult,
    totalTokens: estimateTokens(text),
    text,
  }
}

// ─── Convergence Renderer ──────────────────────────────

interface ConvergenceRenderer {
  result: NonNullable<FormattedContext['convergence']>
  render(): string
}

function createConvergenceRenderer(
  result: ConvergenceResult,
  knowledge: VariableKnowledge[],
): ConvergenceRenderer | null {
  if (result.candidates.length === 0) return null

  const renderer: ConvergenceRenderer = {
    result,
    render(): string {
      const parts: string[] = []
      parts.push('=====================')
      parts.push('COMPETING HYPOTHESES')
      parts.push('=====================')
      parts.push('以下候选按证据强度排序。LLM 必须选择一个作为根因，并说明排除其他的理由。')
      parts.push('')

      for (let i = 0; i < result.candidates.length; i++) {
        const c = result.candidates[i]
        const badge = strengthBadge(c.strength)

        parts.push(`### ${i + 1}. ${c.hypothesis} ${badge}`)

        if (c.evidenceRefs.length > 0) {
          parts.push(`支持证据: ${c.evidenceRefs.join(', ')}`)
        }

        if (c.gaps.length > 0) {
          parts.push(`缺口: ${c.gaps.join('; ')}`)
        }

        if (c.boundaries.length > 0) {
          parts.push('排除:')
          for (const b of c.boundaries) {
            parts.push(`  - ${b.excludes}: ${b.rationale}`)
          }
        }

        if (c.falsifiableCondition) {
          parts.push(`证伪条件: ${c.falsifiableCondition}`)
        }

        parts.push('')
      }

      if (!result.sufficientEvidence) {
        parts.push('---')
        parts.push('证据不足：没有 strong 候选。LLM 应优先补充证据，而非强行下结论。')
        if (result.blockingGaps.length > 0) {
          parts.push(`阻塞缺口: ${result.blockingGaps.join('; ')}`)
        }
      }

      return parts.join('\n')
    },
  }

  return renderer
}

function strengthBadge(strength: string): string {
  switch (strength) {
    case 'strong': return '[强]'
    case 'medium': return '[中]'
    case 'weak': return '[弱]'
    case 'unsupported': return '[无证据]'
    default: return ''
  }
}
