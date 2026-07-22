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
import type { EvidenceGraph } from './evidenceGraph.js'
import { createTaskProfile, SkillsRuntime } from '../skills/skillsRuntime.js'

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
    const { text: basePrompt, fullText: fullBasePrompt, gaps, goal, isCompact, evidenceGraph } = this.buildSingleShotPrompt(
      context, metadata, userMessage, templateEntities, symbolEntries, questionPlan,
    )

    // ─── Gap Resolver ────────────────────────────────
    // 空 resolvedFacts（单轮无法预知答案），但 Gap Resolver 仍可区分 OPEN / IRRELEVANT
    const resolvedFacts: ResolvedFacts = {}
    const coreQuestion = questionPlan?.coreQuestion || userMessage || ''
    const gapResult = resolveGaps(gaps, resolvedFacts, coreQuestion, evidenceGraph)

    const closedSection = formatClosedGapsForLLM(gapResult.closedGaps, gaps)
    const openSection = formatOpenGapsForRetrieval(gapResult.blockingGaps, gaps)

    // 组装最终 user prompt
    const userPromptRuntime = this.buildStreamingUserPrompt(basePrompt)
    const parts: string[] = [userPromptRuntime.content || basePrompt]
    if (!isCompact && closedSection) parts.push(closedSection)
    if (!isCompact && openSection) parts.push(openSection)
    const userPrompt = parts.join('\n')

    const systemPrompt = this.buildStreamingSystemPrompt()
    const finalMessages: LLMMessage[] = [
      { role: 'system', content: systemPrompt.content },
      { role: 'user', content: userPrompt },
    ]
    const systemTokens = estimatePromptTokens(systemPrompt.content)
    const userTokens = estimatePromptTokens(userPrompt)
    console.log(`[ReasoningProtocol] system skills=${systemPrompt.selectedSkills.join(', ')}`)
    console.log(`[ReasoningProtocol] user skills=${userPromptRuntime.selectedSkills.join(', ')}`)
    if (evidenceGraph) {
      console.log(`[ReasoningProtocol] evidence graph: nodes=${evidenceGraph.nodes.length}, edges=${evidenceGraph.edges.length}, frontier=${evidenceGraph.frontierGapIds.length}`)
    }
    console.log(`[ReasoningProtocol] prompt size: system=${systemPrompt.content.length} chars/~${systemTokens} tokens, user=${userPrompt.length} chars/~${userTokens} tokens, total=~${systemTokens + userTokens} tokens`)
    console.log(`[ReasoningProtocol] gaps: ${gapResult.closedGaps.length} closed, ${gapResult.blockingGaps.length} open, ${gapResult.resolutions.length - gapResult.blockingGaps.length - gapResult.closedGaps.length} irrelevant`)
    if (process.env.ROVEN_DEBUG_PROMPT === '1') {
      console.log('[ReasoningProtocol] ===== FINAL LOCAL MODEL MESSAGES START =====')
      console.log(JSON.stringify(finalMessages, null, 2))
      console.log('[ReasoningProtocol] ===== FINAL LOCAL MODEL MESSAGES END =====')
      if (fullBasePrompt && fullBasePrompt !== basePrompt) {
        console.log('[ReasoningProtocol] ===== FULL EVIDENCE CONTEXT START =====')
        console.log(fullBasePrompt)
        console.log('[ReasoningProtocol] ===== FULL EVIDENCE CONTEXT END =====')
      }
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
        { temperature: 0.1, maxTokens: 2048, signal: abortController.signal },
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

  private buildStreamingSystemPrompt() {
    const profile = createTaskProfile({
      intent: 'investigate',
      hasEvidenceContext: true,
      answerMode: 'ata',
    })
    return new SkillsRuntime().render(profile, {}, { placement: 'system' })
  }

  private buildStreamingUserPrompt(evidencePrompt: string) {
    const profile = createTaskProfile({
      intent: 'investigate',
      hasEvidenceContext: Boolean(evidencePrompt.trim()),
      answerMode: 'ata',
    })
    return new SkillsRuntime().render(profile, { evidencePrompt }, { placement: 'user' })
  }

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
  ): { text: string; fullText?: string; gaps: import('./types.js').EvidenceGap[]; goal: string; isCompact: boolean; evidenceGraph?: EvidenceGraph } {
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
      const useFullPrompt = process.env.ROVEN_FULL_REASONING_PROMPT === '1'
      parts.push(useFullPrompt ? formatted.text : formatted.compactText)
      gaps = formatted.gaps
      goal = formatted.goal
      console.log(`[ReasoningProtocol] context: ${formatted.evidenceBlocks.length} variables, ${formatted.symbolMap.length} symbols, ${formatted.gaps.length} gaps, ${formatted.compactTokens} compact tokens, ${formatted.totalTokens} full tokens`)
      console.log(`[ReasoningProtocol] goal: ${formatted.goal}`)
      return { text: parts.join('\n'), fullText: formatted.text, gaps, goal, isCompact: !useFullPrompt, evidenceGraph: formatted.evidenceGraph }
    }

    return { text: parts.join('\n'), gaps, goal, isCompact: false }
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
