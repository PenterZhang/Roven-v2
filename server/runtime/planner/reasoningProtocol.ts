/**
 * Reasoning Protocol — question plan + layered facts → LLM.
 *
 * Current investigate path:
 *   QuestionPlanner → core question + information layers
 *   Runtime trace → code facts + observed context
 *   Evidence Formatter → compact context + Feedback/Gaps
 *   LLM → conclusion only when required information is present
 *
 * The old JSON facts protocol remains as a legacy non-streaming fallback, but
 * the live route uses runStreaming() and the anchored formatter.
 */

import type { Context, ExtractedFacts, QuestionPlan, ReasoningResult } from './types.js'
import { formatContext } from './evidenceFormatter.js'
import type { SymbolEntry } from './evidenceFormatter.js'
import { resolveGaps, formatOpenGapsForRetrieval, formatClosedGapsForLLM, type ResolvedFacts } from './gapResolver.js'

// ─── LLM 调用接口 ──────────────────────────────────────

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LLMCallOptions {
  model?: string
  temperature?: number
  maxTokens?: number
}

/** LLM 调用函数类型（由 chat route 注入） */
export type LLMCallFn = (
  messages: LLMMessage[],
  options?: LLMCallOptions,
) => Promise<string>

/** 流式 LLM 调用函数类型（callback 模式，避免 async generator 微任务延迟） */
export type StreamingLLMCallFn = (
  messages: LLMMessage[],
  onToken: (token: string, type?: 'content' | 'thinking') => void,
  options?: LLMCallOptions & { signal?: AbortSignal },
) => Promise<void>

type RootCauseType = NonNullable<ReasoningResult['rootCause']>['type']

/** 模型无关的近似值；真实 prompt token 以 Ollama prompt_eval_count 为准。 */
function estimatePromptTokens(text: string): number {
  const chineseChars = (text.match(/[一-鿿]/g) || []).length
  const otherChars = text.length - chineseChars
  return Math.ceil(chineseChars * 1.5 + otherChars * 0.35)
}

// ─── Prompts ───────────────────────────────────────────

/** Stage 1: FACT Extractor prompt */
const FACT_EXTRACTOR_PROMPT = `从下方代码中提取关键事实。输出 JSON：
{
  "facts": [
    {"id": "F1", "content": "描述", "file": "路径", "line": 行号, "code": "原始代码"}
  ],
  "unknowns": ["无法确定的内容"]
}
只输出 JSON。`

/** Stage 3: Root Cause + Fix prompt */
const REASONING_PROMPT = `基于下方代码事实，定位问题根因并给出修复方案。

直接给结论，格式随意。如果可以修复，用 diff 格式。`

/** Streaming investigate prompt: consume anchored question + layered evidence. */
const SINGLE_SHOT_PROMPT = `你是 Roven 的 AtA 调试助手。AtA 的核心不是完整审计，而是：用最少必要证据回答当前最正确的答案；如果还不能回答，只问最能减少不确定性的那个问题。

回答必须用中文，且遵守：
1. 先读取 QUESTION PLAN 的 CORE QUESTION，再读取 MINIMAL EVIDENCE PROTOCOL 的 Required proof set 和 Answer seed；TYPED BOUNDARY FACTS / KNOWLEDGE CLOSURE STATE / QUESTION REDUCTION 只作为边界校验
2. 如果 structural / behavior / semantic / contract / causal 任一关键层为 OPEN，只能输出“当前能回答 + 最小依据 + 最小缺失证据 + 下一问”，不要输出确定根因或修复 diff
3. TYPED BOUNDARY FACTS 中的 KNOWN 事实不能再被描述为未知；UNKNOWN 事实不能被补造成已知
4. 已知单位控制值的编码含义，不等于已知后端数值字段的物理单位；number 类型也不等于单位契约
5. 启发式期望只能作为待验证假设，不能当作代码事实或接口契约
6. 证据置信等级：D*（confirmed）可作代码事实；S*（strong-inference）辅助；I*（weak-inference）禁止作根因证据
7. 每个关键判断必须引用 D* 证据编号，S*/I* 只能辅助理解
8. 不要把 UI 展示文本反推成 Data 层真实取值
9. 不要用数值阈值猜单位作为修复，除非代码或接口契约明确定义了该规则
10. 只有五层 closure 均 CLOSED，才给确定根因和修复 diff
11. Evidence layer owns symbol rendering：所有字段名、函数名、变量名、路径模式和代码字面量必须从 Answer seed / canonicalText / 反引号内容复制；不要自己重写、归一化、翻译或补全标识符
12. 区分“代码行为已知”和“业务正确性已证明”：确认 \`convertBs\` 的执行行为，不等于证明 \`convertBs\` 系数符合业务契约
13. 不要枚举完整可能性树；只保留会改变当前答案的最小缺失证据

如果 closure 未闭合，必须严格按以下结构回答：
1. 当前能回答：优先复用 MINIMAL EVIDENCE PROTOCOL 的“当前能回答” Answer seed，最多压缩措辞，不要改写标识符
2. 最小依据：复制 MINIMAL EVIDENCE PROTOCOL 的“最小依据”，必须同时包含 Known support 和 Blocking unknown
3. 最小缺失证据：复制 MINIMAL EVIDENCE PROTOCOL 的“最小缺失证据”，只写 1 条
4. 下一问：复制 MINIMAL EVIDENCE PROTOCOL 或 QUESTION REDUCTION 的下一问，保留其中所有反引号字段名`

// ─── Protocol 实现 ─────────────────────────────────────

export class ReasoningProtocol {
  constructor(
    private llmCall: LLMCallFn,
    private streamingLlmCall?: StreamingLLMCallFn,
  ) {}

  /**
   * 执行完整的推理协议
   */
  async run(context: Context, metadata?: string | null): Promise<ReasoningResult> {
    console.log('[ReasoningProtocol] Starting 3-stage protocol')

    // ─── Stage 1: FACT Extraction ─────────────────────
    console.log('[ReasoningProtocol] Stage 1: Extracting facts...')
    const factsPrompt = this.buildFactsPrompt(context, metadata)
    const rawResponse = await this.llmCall([
      { role: 'system', content: FACT_EXTRACTOR_PROMPT },
      { role: 'user', content: factsPrompt },
    ], { temperature: 0.1 })

    const facts = this.parseFactsResponse(rawResponse)
    if (!facts) {
      console.log('[ReasoningProtocol] Stage 1 failed: could not parse facts JSON')
      return { rejected: true, reason: '无法提取结构化事实，请重试。' }
    }
    console.log(`[ReasoningProtocol] Stage 1 done: ${facts.facts.length} facts, ${facts.unknowns.length} unknowns, contract=${facts.contractStatus}`)

    // ─── Stage 2: Root Cause + Fix ────────────────────
    console.log('[ReasoningProtocol] Stage 2: Generating root cause + fix...')
    const reasoningPrompt = this.buildReasoningPrompt(facts)
    const reasoningResponse = await this.llmCall([
      { role: 'system', content: REASONING_PROMPT },
      { role: 'user', content: reasoningPrompt },
    ], { temperature: 0.1 })

    const result = this.parseReasoningResponse(reasoningResponse, facts)

    console.log('[ReasoningProtocol] Protocol complete')
    return { ...result, facts }
  }

  /**
   * 流式推理协议：Question Plan + Runtime facts → Evidence Formatter → 1 次 LLM 调用。
   */
  async runStreaming(
    context: Context,
    metadata: string | null,
    onChunk: (chunk: { content: string; thinking?: string }) => void,
    abortController: AbortController,
    userMessage?: string,
    templateEntities?: string[],
    symbolEntries?: SymbolEntry[],
    questionPlan?: QuestionPlan,
  ): Promise<ReasoningResult> {
    if (!this.streamingLlmCall) {
      throw new Error('StreamingLLMCallFn not provided, cannot use runStreaming()')
    }

    console.log('[ReasoningProtocol] Starting streaming protocol (single LLM call)')

    // ─── 构建问题锚点 + 信息分层 prompt ────────
    const { text: basePrompt, gaps, goal } = this.buildSingleShotPrompt(
      context, metadata, userMessage, templateEntities, symbolEntries, questionPlan,
    )

    // ─── Gap Resolver ────────────────────────────────
    // 空 resolvedFacts（单轮无法预知答案），但 Gap Resolver 仍可区分 OPEN / IRRELEVANT
    const resolvedFacts: ResolvedFacts = {}
    const coreQuestion = questionPlan?.coreQuestion || userMessage || ''
    const gapResult = resolveGaps(gaps, resolvedFacts, coreQuestion)

    const closedSection = formatClosedGapsForLLM(gapResult.closedGaps, gaps)
    const openSection = formatOpenGapsForRetrieval(gapResult.blockingGaps, gaps)

    // 组装最终 user prompt
    const parts: string[] = [basePrompt]
    if (closedSection) parts.push(closedSection)
    if (openSection) parts.push(openSection)
    const userPrompt = parts.join('\n')

    const finalMessages: LLMMessage[] = [
      { role: 'system', content: SINGLE_SHOT_PROMPT },
      { role: 'user', content: userPrompt },
    ]
    const systemTokens = estimatePromptTokens(SINGLE_SHOT_PROMPT)
    const userTokens = estimatePromptTokens(userPrompt)
    console.log(`[ReasoningProtocol] prompt size: system=${SINGLE_SHOT_PROMPT.length} chars/~${systemTokens} tokens, user=${userPrompt.length} chars/~${userTokens} tokens, total=~${systemTokens + userTokens} tokens`)
    console.log(`[ReasoningProtocol] gaps: ${gapResult.closedGaps.length} closed, ${gapResult.blockingGaps.length} open, ${gapResult.resolutions.length - gapResult.blockingGaps.length - gapResult.closedGaps.length} irrelevant`)
    if (process.env.ROVEN_DEBUG_PROMPT === '1') {
      console.log('[ReasoningProtocol] ===== FINAL LOCAL MODEL MESSAGES START =====')
      console.log(JSON.stringify(finalMessages, null, 2))
      console.log('[ReasoningProtocol] ===== FINAL LOCAL MODEL MESSAGES END =====')
    }

    // ─── 流式 LLM 调用 ───────────────────────────────
    // 策略：Question Plan 已经把注意力限定到核心问题。
    // 不做格式 gate，但要求模型引用证据编号并显式处理 gaps。
    let accumulated = ''

    try {
      await this.streamingLlmCall(
        finalMessages,
        (token, type) => {
          accumulated += token
          // 直接推送所有 token
          if (type === 'thinking') {
            onChunk({ content: '', thinking: token })
          } else {
            onChunk({ content: token })
          }
        },
        { temperature: 0.1, signal: abortController.signal },
      )
    } catch (err: any) {
      if (err.name === 'AbortError') {
        console.log('[ReasoningProtocol] Stream aborted')
        return { rejected: true, reason: '生成被中止' }
      }
      throw err
    }

    const reasoningResult = this.parseReasoningFromAccumulated(accumulated, null)

    console.log(`[ReasoningProtocol] Streaming protocol complete, rejected=${reasoningResult.rejected}`)
    return reasoningResult
  }

  // ─── Stage 1 Helpers ────────────────────────────────

  private buildFactsPrompt(context: Context, metadata?: string | null): string {
    const parts: string[] = []

    if (metadata) {
      parts.push(`项目信息：\n${metadata}`)
    }

    // 变量知识（核心证据）
    const knowledge = context.multiKnowledge || (context.variableKnowledge ? [context.variableKnowledge] : [])
    for (const k of knowledge) {
      parts.push(`## 变量: ${k.name}`)
      parts.push(`定义: ${k.definition.file}:${k.definition.line}`)

      if (k.origin) {
        const enc = k.origin.enclosingSymbol ? ` (${k.origin.enclosingSymbol})` : ''
        parts.push(`\n来源: ${k.origin.file}:${k.origin.line}${enc}`)
        parts.push(`表达式: ${k.origin.expr}`)
        if (k.origin.code) parts.push(`代码:\n${k.origin.code}`)
      }

      if (k.primaryAssignment) {
        const enc = k.primaryAssignment.enclosingSymbol ? ` (${k.primaryAssignment.enclosingSymbol})` : ''
        parts.push(`\n主要赋值: ${k.primaryAssignment.file}:${k.primaryAssignment.line}${enc}`)
        parts.push(`表达式: ${k.primaryAssignment.expr}`)
        if (k.primaryAssignment.code) parts.push(`代码:\n${k.primaryAssignment.code}`)
      }

      if (k.primaryReads && k.primaryReads.length > 0) {
        parts.push(`\n关键使用:`)
        for (const r of k.primaryReads.slice(0, 5)) {
          parts.push(`  ${r.file}:${r.line}`)
          if (r.code) parts.push(`  代码: ${r.code}`)
        }
      }

      if (k.otherAssignments && k.otherAssignments.length > 0) {
        parts.push(`\n其他赋值 (${k.otherAssignments.length} 处):`)
        for (const a of k.otherAssignments.slice(0, 5)) {
          const enc = a.enclosingSymbol ? ` (${a.enclosingSymbol})` : ''
          parts.push(`  ${a.file}:${a.line}${enc} → ${a.expr}`)
        }
      }
    }

    // 符号信息
    for (const sym of context.symbols) {
      parts.push(`\n## 符号: ${sym.name} (${sym.kind})`)
      parts.push(`定义: ${sym.file}:${sym.line}`)
      if (sym.bodyPreview) parts.push(`代码:\n${sym.bodyPreview}`)
    }

    return parts.join('\n')
  }

  private parseFactsResponse(response: string): ExtractedFacts | null {
    try {
      // 尝试从 response 中提取 JSON
      const jsonMatch = response.match(/\{[\s\S]*\}/)
      if (!jsonMatch) return null
      const parsed = JSON.parse(jsonMatch[0])

      if (!Array.isArray(parsed.facts)) return null

      // 标准化
      return {
        facts: parsed.facts.map((f: any, i: number) => ({
          id: f.id || `F${i + 1}`,
          layer: f.layer || 'DATA',
          content: f.content || '',
          file: f.file || '',
          line: f.line || 0,
          code: f.code || undefined,
        })),
        unknowns: Array.isArray(parsed.unknowns) ? parsed.unknowns : [],
        contractStatus: parsed.contractStatus || 'UNDEFINED',
      }
    } catch (e) {
      console.error('[ReasoningProtocol] Failed to parse facts JSON:', e)
      return null
    }
  }

  // ─── Stage 3 Helpers ────────────────────────────────

  private buildReasoningPrompt(facts: ExtractedFacts): string {
    const parts: string[] = ['以下是已校验的结构化事实：\n']

    for (const fact of facts.facts) {
      parts.push(`[${fact.id}] [${fact.layer}] ${fact.file}:${fact.line}`)
      parts.push(`  ${fact.content}`)
      if (fact.code) parts.push(`  代码: ${fact.code}`)
      parts.push('')
    }

    if (facts.unknowns.length > 0) {
      parts.push('UNKNOWN（无法确定的内容）：')
      for (const u of facts.unknowns) {
        parts.push(`  - ${u}`)
      }
      parts.push('')
    }

    parts.push(`CONTRACT STATUS: ${facts.contractStatus}`)

    return parts.join('\n')
  }

  // ─── Streaming Helpers ────────────────────────────────

  /**
   * 构建单次推理的用户 prompt。
   */
  private buildSingleShotPrompt(
    context: Context,
    metadata?: string | null,
    userMessage?: string,
    templateEntities?: string[],
    symbolEntries?: SymbolEntry[],
    questionPlan?: QuestionPlan,
  ): { text: string; gaps: import('./types.js').EvidenceGap[]; goal: string } {
    const parts: string[] = []
    let gaps: import('./types.js').EvidenceGap[] = []
    let goal = ''

    if (metadata) {
      parts.push(`项目信息：\n${metadata}`)
    }

    // 用 formatContext 构建问题锚点 + 信息分层上下文
    const knowledge = context.multiKnowledge || (context.variableKnowledge ? [context.variableKnowledge] : [])
    if (knowledge.length > 0) {
      const formatted = formatContext(
        knowledge,
        symbolEntries || [],
        questionPlan?.coreQuestion || userMessage || '',
        templateEntities || [],
        1500,
        questionPlan,
      )
      parts.push(formatted.text)
      gaps = formatted.gaps
      goal = formatted.goal
      console.log(`[ReasoningProtocol] context: ${formatted.evidenceBlocks.length} variables, ${formatted.symbolMap.length} symbols, ${formatted.gaps.length} gaps, ${formatted.totalTokens} tokens`)
      console.log(`[ReasoningProtocol] goal: ${formatted.goal}`)
    }

    return { text: parts.join('\n'), gaps, goal }
  }

  /**
   * 从累积的完整输出中解析 ReasoningResult
   * 复用 parseReasoningResponse 的逻辑
   */
  private parseReasoningFromAccumulated(accumulated: string, facts: ExtractedFacts | null): ReasoningResult {
    const result: ReasoningResult = { rejected: false, facts: facts ?? undefined }

    // 解析 ROOT CAUSE
    const rootCauseMatch = accumulated.match(/## ROOT CAUSE\s*\n([\s\S]*?)(?=## FIX|$)/i)
    if (rootCauseMatch) {
      const rcText = rootCauseMatch[1]
      const typeMatch = rcText.match(/问题类型[：:]\s*(.+)/)
      const conclusionMatch = rcText.match(/结论[：:]\s*(.+)/)
      const evidenceMatch = rcText.match(/证据[：:]\s*(.+)/)

      const typeStr = typeMatch?.[1]?.trim() || ''
      let type: RootCauseType = 'contract_undefined'
      if (typeStr.includes('前端')) type = 'frontend'
      else if (typeStr.includes('后端')) type = 'backend'
      else if (typeStr.includes('证据不足') || typeStr.includes('无法')) {
        result.rejected = true
        result.reason = '证据不足，无法定位问题根因。'
        return result
      }

      result.rootCause = {
        type,
        conclusion: conclusionMatch?.[1]?.trim() || '',
        evidence: evidenceMatch?.[1]?.trim().split(/[，,]\s*/) || [],
      }
    }

    // 解析 FIX
    const diffMatch = accumulated.match(/```diff\s*\n([\s\S]*?)```/)
    if (diffMatch && result.rootCause) {
      const diffText = diffMatch[1]
      const fileMatch = diffText.match(/^--- a\/(.+)/m)
      const filePath = fileMatch?.[1]?.trim() || ''

      const lines = diffText.split('\n')
      const oldLines: string[] = []
      const newLines: string[] = []
      for (const line of lines) {
        if (line.startsWith('-') && !line.startsWith('---')) {
          oldLines.push(line.slice(1))
        } else if (line.startsWith('+') && !line.startsWith('+++')) {
          newLines.push(line.slice(1))
        }
      }

      if (filePath && (oldLines.length > 0 || newLines.length > 0)) {
        result.fix = {
          filePath,
          oldText: oldLines.join('\n'),
          newText: newLines.join('\n'),
        }
      }
    }

    return result
  }

  private parseReasoningResponse(response: string, facts: ExtractedFacts): ReasoningResult {
    const result: ReasoningResult = { rejected: false, facts }

    // 解析 ROOT CAUSE
    const rootCauseMatch = response.match(/## ROOT CAUSE\s*\n([\s\S]*?)(?=## FIX|$)/)
    if (rootCauseMatch) {
      const rcText = rootCauseMatch[1]
      const typeMatch = rcText.match(/问题类型[：:]\s*(.+)/)
      const conclusionMatch = rcText.match(/结论[：:]\s*(.+)/)
      const evidenceMatch = rcText.match(/证据[：:]\s*(.+)/)

      const typeStr = typeMatch?.[1]?.trim() || ''
      let type: RootCauseType = 'contract_undefined'
      if (typeStr.includes('前端')) type = 'frontend'
      else if (typeStr.includes('后端')) type = 'backend'
      else if (typeStr.includes('证据不足') || typeStr.includes('无法')) {
        result.rejected = true
        result.reason = '证据不足，无法定位问题根因。'
        return result
      }

      result.rootCause = {
        type,
        conclusion: conclusionMatch?.[1]?.trim() || '',
        evidence: evidenceMatch?.[1]?.trim().split(/[，,]\s*/) || [],
      }
    }

    // 解析 FIX
    const diffMatch = response.match(/```diff\s*\n([\s\S]*?)```/)
    if (diffMatch && result.rootCause) {
      const diffText = diffMatch[1]
      // 提取文件路径
      const fileMatch = diffText.match(/^--- a\/(.+)/m)
      const filePath = fileMatch?.[1]?.trim() || ''

      // 提取 old/new（简化处理，取整个 diff）
      const lines = diffText.split('\n')
      const oldLines: string[] = []
      const newLines: string[] = []
      for (const line of lines) {
        if (line.startsWith('-') && !line.startsWith('---')) {
          oldLines.push(line.slice(1))
        } else if (line.startsWith('+') && !line.startsWith('+++')) {
          newLines.push(line.slice(1))
        }
      }

      if (filePath && (oldLines.length > 0 || newLines.length > 0)) {
        result.fix = {
          filePath,
          oldText: oldLines.join('\n'),
          newText: newLines.join('\n'),
        }
      }
    }

    return result
  }
}
