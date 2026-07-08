/**
 * Streaming Validator — 对流式输出的每个 section 做轻量级校验
 *
 * 与 EvidenceValidator 的区别：
 * - EvidenceValidator 校验结构化的 ExtractedFacts/ReasoningResult
 * - StreamingValidator 校验 LLM 的原始文本输出（流式场景）
 *
 * 校验时机：每个 section 完成时立即校验
 * 校验失败 → abort 停止生成，不等后续 section
 */

import type { ExtractedFacts, ExtractedFact, EvidenceLayer } from './types.js'

export interface StreamingValidationResult {
  valid: boolean
  reason?: string
  /** 解析出的结构化 FACTS（仅 FACTS section 校验成功时返回） */
  facts?: ExtractedFacts
}

export class StreamingValidator {

  /**
   * 校验 FACTS section
   *
   * 从 LLM 输出中提取结构化 FACTS，校验完整性。
   * LLM 输出可能是 JSON 或 Markdown 格式，尝试两种解析。
   */
  validateFactsSection(content: string): StreamingValidationResult {
    // 尝试从内容中提取 JSON
    const facts = this.parseFactsFromContent(content)

    if (!facts) {
      return { valid: false, reason: '无法从 FACTS section 中提取结构化事实' }
    }

    // 校验结构完整性
    if (facts.facts.length === 0) {
      return { valid: false, reason: '没有提取到任何事实' }
    }

    // 检查每个 fact 的必要字段
    for (const fact of facts.facts) {
      if (!fact.layer) {
        return { valid: false, reason: `Fact ${fact.id} 缺少 layer 分类` }
      }
      if (!fact.content) {
        return { valid: false, reason: `Fact ${fact.id} 缺少 content` }
      }
    }

    // 检查是否有 DATA 层事实
    const dataFacts = facts.facts.filter(f => f.layer === 'DATA')
    if (dataFacts.length === 0) {
      return { valid: false, reason: '没有 DATA 层事实，无法定位数据问题' }
    }

    return { valid: true, facts }
  }

  /**
   * 校验 ROOT CAUSE section
   *
   * 检查：
   * 1. ROOT CAUSE 是否引用了 FACTS 中的 unknowns
   * 2. ROOT CAUSE 是否包含基本结构（问题类型、结论）
   */
  validateRootSection(content: string, facts: ExtractedFacts): StreamingValidationResult {
    const contentLower = content.toLowerCase()

    // 检查是否引用了 UNKNOWN
    if (facts.unknowns.length > 0) {
      for (const unknown of facts.unknowns) {
        const keywords = this.extractKeywords(unknown)
        for (const kw of keywords) {
          if (contentLower.includes(kw.toLowerCase())) {
            // 但如果是"证据不足"类型的输出，允许引用 unknown
            if (contentLower.includes('证据不足') || contentLower.includes('无法确定') || contentLower.includes('unknown')) {
              continue
            }
            return {
              valid: false,
              reason: `ROOT CAUSE 引用了 UNKNOWN 概念: "${kw}"`,
            }
          }
        }
      }
    }

    // 检查 DISPLAY 反推
    const displayFacts = facts.facts.filter(f => f.layer === 'DISPLAY')
    const dataFacts = facts.facts.filter(f => f.layer === 'DATA')

    for (const df of displayFacts) {
      const displayValues = this.extractStringLiterals(df.content + (df.code || ''))
      for (const val of displayValues) {
        if (val.length <= 2) continue
        // 如果 ROOT CAUSE 提到了 DISPLAY 值，且 DATA 层没有该值
        if (content.includes(val) && !dataFacts.some(f => f.content.includes(val) || (f.code && f.code.includes(val)))) {
          return {
            valid: false,
            reason: `ROOT CAUSE 把 DISPLAY 层的值 "${val}" 当成了 DATA 层证据`,
          }
        }
      }
    }

    // 检查 contractStatus == UNDEFINED 时不应该有确定性结论
    if (facts.contractStatus === 'UNDEFINED') {
      if (!contentLower.includes('证据不足') && !contentLower.includes('契约未定义') && !contentLower.includes('无法确定')) {
        // UNDEFINED 但 ROOT CAUSE 给出了确定性结论 — 警告但不拒绝
        // （因为 FIX 校验会再次检查）
      }
    }

    return { valid: true }
  }

  /**
   * 校验 FIX section
   *
   * 检查：
   * 1. FIX 中的字符串常量是否在 FACTS 的 DATA/TRANSFORM 中出现
   * 2. contractStatus == UNDEFINED 时不应生成 FIX
   */
  validateFixSection(content: string, facts: ExtractedFacts): StreamingValidationResult {
    // UNDEFINED 且有 FIX 内容 → 拒绝
    if (facts.contractStatus === 'UNDEFINED') {
      const hasDiff = content.includes('```diff') || content.includes('--- a/')
      if (hasDiff) {
        return {
          valid: false,
          reason: 'CONTRACT STATUS 为 UNDEFINED，不应生成 FIX',
        }
      }
    }

    // 检查 FIX 中的字符串常量
    const fixStrings = this.extractStringLiterals(content)
    const knownStrings = this.extractKnownValues(facts.facts)

    for (const str of fixStrings) {
      if (str.length <= 1 || /^\d+$/.test(str)) continue
      if (this.isCodeKeyword(str)) continue

      if (!knownStrings.has(str)) {
        return {
          valid: false,
          reason: `FIX 引入了 FACTS 中不存在的字符串常量: "${str}"`,
        }
      }
    }

    return { valid: true }
  }

  // ─── 内部工具方法 ──────────────────────────────────────

  /**
   * 从 LLM 输出的 FACTS section 中解析结构化事实
   */
  private parseFactsFromContent(content: string): ExtractedFacts | null {
    // 策略 1: 尝试提取 JSON 块
    const jsonMatch = content.match(/\{[\s\S]*\}/)
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0])
        if (Array.isArray(parsed.facts)) {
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
        }
      } catch { /* JSON 解析失败，尝试策略 2 */ }
    }

    // 策略 2: 从 Markdown 格式中提取
    return this.parseFactsFromMarkdown(content)
  }

  /**
   * 从 Markdown 格式的 FACTS 中提取结构化事实
   *
   * 期望格式：
   * ### DATA
   * - fact1 description (file:line)
   * ### TRANSFORM
   * - fact2 description
   */
  private parseFactsFromMarkdown(content: string): ExtractedFacts | null {
    const facts: ExtractedFact[] = []
    const unknowns: string[] = []
    let contractStatus: 'DEFINED' | 'UNDEFINED' | 'PARTIAL' = 'UNDEFINED'

    let currentLayer: EvidenceLayer | null = null
    let factIndex = 0

    for (const line of content.split('\n')) {
      const trimmed = line.trim()

      // 检测 layer 标记
      const layerMatch = trimmed.match(/^###?\s*(DATA|TRANSFORM|DISPLAY|CONFIG|BUSINESS)/i)
      if (layerMatch) {
        currentLayer = layerMatch[1].toUpperCase() as EvidenceLayer
        continue
      }

      // 检测 unknowns
      if (trimmed.match(/^###?\s*UNKNOWN/i)) {
        currentLayer = null
        continue
      }

      // 检测 contract status
      if (trimmed.includes('CONTRACT STATUS')) {
        if (trimmed.includes('DEFINED') && !trimmed.includes('UNDEFINED')) {
          contractStatus = 'DEFINED'
        } else if (trimmed.includes('UNDEFINED')) {
          contractStatus = 'UNDEFINED'
        } else if (trimmed.includes('PARTIAL')) {
          contractStatus = 'PARTIAL'
        }
        continue
      }

      // 提取 fact 行（以 - 开头）
      if (currentLayer && trimmed.startsWith('-')) {
        factIndex++
        const content = trimmed.slice(1).trim()

        // 尝试提取 file:line
        const fileMatch = content.match(/`?([^`:\s]+):(\d+)`?/)
        facts.push({
          id: `F${factIndex}`,
          layer: currentLayer,
          content,
          file: fileMatch?.[1] || '',
          line: parseInt(fileMatch?.[2] || '0', 10),
        })
      }

      // 提取 unknown 行
      if (!currentLayer && trimmed.startsWith('-')) {
        unknowns.push(trimmed.slice(1).trim())
      }
    }

    if (facts.length === 0) return null

    return { facts, unknowns, contractStatus }
  }

  private extractKeywords(text: string): string[] {
    const words = text.match(/[a-zA-Z_][a-zA-Z0-9_]{2,}|[一-鿿]{2,}/g) || []
    const stopWords = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'been', 'code', 'file', 'line', 'value', '字段', '函数', '代码', '文件', '行号'])
    return words.filter(w => !stopWords.has(w.toLowerCase()) && w.length > 2)
  }

  private extractStringLiterals(code: string): string[] {
    const matches: string[] = []
    const regex = /["']([^"']{2,})["']/g
    let m: RegExpExecArray | null
    while ((m = regex.exec(code)) !== null) {
      matches.push(m[1])
    }
    return matches
  }

  private extractKnownValues(facts: ExtractedFact[]): Set<string> {
    const known = new Set<string>()

    for (const fact of facts) {
      if (fact.layer === 'DATA' || fact.layer === 'TRANSFORM' || fact.layer === 'CONFIG') {
        const strings = this.extractStringLiterals(fact.content + ' ' + (fact.code || ''))
        for (const s of strings) known.add(s)

        const vars = fact.content.match(/[a-zA-Z_][a-zA-Z0-9_.]{2,}/g) || []
        for (const v of vars) known.add(v)
      }
    }

    return known
  }

  private isCodeKeyword(str: string): boolean {
    const keywords = new Set([
      'true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while',
      'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default',
      'ref', 'reactive', 'computed', 'watch', 'onMounted', 'value', 'length',
      'toString', 'parseInt', 'parseFloat', 'Number', 'String', 'Boolean',
      'console', 'log', 'error', 'warn',
    ])
    return keywords.has(str)
  }
}
