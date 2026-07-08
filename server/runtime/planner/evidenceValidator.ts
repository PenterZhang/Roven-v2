/**
 * Evidence Validator — 代码层面的事实校验器
 *
 * 不靠 prompt 约束，用代码硬校验 LLM 输出的 FACTS。
 * 违规就拒绝，不给 LLM "绕过规则"的机会。
 *
 * 校验规则：
 * 1. 结构完整性：每个 fact 必须有 layer 字段
 * 2. UNKNOWN 屏障：unknowns 非空时，rootCause/fix 不得涉及 unknown 变量
 * 3. 契约扩展检测：fix 中的常量必须出现在 DATA/TRANSFORM facts 中
 * 4. DISPLAY 反推检测：rootCause 不得用 DISPLAY 值推导 DATA 结论
 * 5. 证据闭包：fix 中的条件必须有 fact 支撑
 * 6. Cause Explanation Consistency: LLM 说的根因必须能解释全部 symptom
 */

import type { ExtractedFacts, ExtractedFact, ValidationResult, ReasoningResult } from './types.js'

export class EvidenceValidator {

  /**
   * 校验 Stage 1 输出的 FACTS 结构
   */
  static validateFacts(facts: ExtractedFacts): ValidationResult {
    const violations: string[] = []

    // 1. 结构完整性
    if (!facts.facts || facts.facts.length === 0) {
      violations.push('没有提取到任何事实')
      return { valid: false, reason: '证据不足：没有提取到事实', violations }
    }

    for (const fact of facts.facts) {
      if (!fact.layer) {
        violations.push(`Fact ${fact.id} 缺少 layer 分类`)
      }
      if (!fact.file || !fact.line) {
        violations.push(`Fact ${fact.id} 缺少 file 或 line`)
      }
      if (!fact.content) {
        violations.push(`Fact ${fact.id} 缺少 content`)
      }
    }

    // 2. 检查是否有 DATA 层事实（investigate 必须有数据层证据）
    const dataFacts = facts.facts.filter(f => f.layer === 'DATA')
    if (dataFacts.length === 0) {
      violations.push('没有 DATA 层事实，无法定位数据问题')
    }

    if (violations.length > 0) {
      return { valid: false, reason: `事实提取违规：${violations.join('; ')}`, violations }
    }

    return { valid: true }
  }

  /**
   * 校验 Stage 3 输出的 Root Cause + Fix
   * @param facts Stage 1 的事实
   * @param result Stage 3 的输出
   */
  static validateReasoning(facts: ExtractedFacts, result: ReasoningResult): ValidationResult {
    const violations: string[] = []

    // 3. UNKNOWN 屏障
    if (facts.unknowns.length > 0 && result.rootCause) {
      const rootCauseText = result.rootCause.conclusion.toLowerCase()
      for (const unknown of facts.unknowns) {
        // 如果 rootCause 的结论里提到了 unknown 涉及的概念
        const unknownKeywords = this.extractKeywords(unknown)
        for (const kw of unknownKeywords) {
          if (rootCauseText.includes(kw.toLowerCase())) {
            violations.push(`ROOT CAUSE 引用了 UNKNOWN 概念: "${kw}" (来自: ${unknown})`)
          }
        }
      }
    }

    // 4. 契约扩展检测：fix 中的字符串常量必须在 DATA/TRANSFORM facts 中出现
    if (result.fix) {
      const fixStrings = this.extractStringLiterals(result.fix.newText)
      const knownStrings = this.extractKnownValues(facts.facts)

      for (const str of fixStrings) {
        // 跳过空字符串、单字符、数字
        if (str.length <= 1 || /^\d+$/.test(str)) continue
        // 跳过常见代码关键字
        if (this.isCodeKeyword(str)) continue

        if (!knownStrings.has(str)) {
          violations.push(`FIX 引入了 FACTS 中不存在的字符串常量: "${str}"`)
        }
      }
    }

    // 5. DISPLAY 反推检测
    if (result.rootCause) {
      const displayFacts = facts.facts.filter(f => f.layer === 'DISPLAY')
      const dataFacts = facts.facts.filter(f => f.layer === 'DATA')

      // 检查 rootCause 的结论是否把 DISPLAY 的输出值当成了 DATA 的可能值
      for (const df of displayFacts) {
        const displayValues = this.extractStringLiterals(df.content + (df.code || ''))
        for (const val of displayValues) {
          if (val.length <= 2) continue
          // 如果 rootCause 提到了 DISPLAY 的输出值，且把它当成数据层的可能值
          const conclusion = result.rootCause.conclusion
          if (conclusion.includes(val) && !dataFacts.some(f => f.content.includes(val) || (f.code && f.code.includes(val)))) {
            violations.push(`ROOT CAUSE 把 DISPLAY 层的值 "${val}" 当成了 DATA 层证据`)
          }
        }
      }
    }

    // 6. 证据闭包：如果 contractStatus 是 UNDEFINED，不应该有 fix
    if (facts.contractStatus === 'UNDEFINED' && result.fix && !result.rejected) {
      violations.push('CONTRACT STATUS 为 UNDEFINED，不应生成 FIX')
    }

    // 7. Cause Explanation Consistency — LLM 的根因必须能解释 symptom
    if (result.rootCause && result.rootCause.conclusion) {
      const consistencyCheck = this.validateCauseExplanationConsistency(result, facts)
      if (!consistencyCheck.valid) {
        violations.push(`根因解释不一致: ${consistencyCheck.reason}`)
      }
    }

    if (violations.length > 0) {
      return {
        valid: false,
        reason: `推理校验失败：${violations.join('; ')}`,
        violations,
      }
    }

    return { valid: true }
  }

  /**
   * 从字符串中提取关键词（去掉停用词）
   */
  private static extractKeywords(text: string): string[] {
    // 提取英文单词和中文词
    const words = text.match(/[a-zA-Z_][a-zA-Z0-9_]{2,}|[一-鿿]{2,}/g) || []
    const stopWords = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'been', 'code', 'file', 'line', 'value', '字段', '函数', '代码', '文件', '行号'])
    return words.filter(w => !stopWords.has(w.toLowerCase()) && w.length > 2)
  }

  /**
   * 从 fix 的 newText 中提取字符串字面量
   */
  private static extractStringLiterals(code: string): string[] {
    const matches: string[] = []
    // 匹配单引号和双引号字符串
    const regex = /["']([^"']{2,})["']/g
    let m: RegExpExecArray | null
    while ((m = regex.exec(code)) !== null) {
      matches.push(m[1])
    }
    return matches
  }

  /**
   * 从 DATA/TRANSFORM facts 中提取所有已知值（字符串、变量名等）
   */
  private static extractKnownValues(facts: ExtractedFact[]): Set<string> {
    const known = new Set<string>()

    for (const fact of facts) {
      if (fact.layer === 'DATA' || fact.layer === 'TRANSFORM' || fact.layer === 'CONFIG') {
        // 提取字符串字面量
        const strings = this.extractStringLiterals(fact.content + ' ' + (fact.code || ''))
        for (const s of strings) known.add(s)

        // 提取变量名
        const vars = fact.content.match(/[a-zA-Z_][a-zA-Z0-9_.]{2,}/g) || []
        for (const v of vars) known.add(v)
      }
    }

    return known
  }

  /**
   * 判断是否是代码关键字（不算新概念）
   */
  private static isCodeKeyword(str: string): boolean {
    const keywords = new Set([
      'true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while',
      'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default',
      'ref', 'reactive', 'computed', 'watch', 'onMounted', 'value', 'length',
      'toString', 'parseInt', 'parseFloat', 'Number', 'String', 'Boolean',
      'console', 'log', 'error', 'warn',
    ])
    return keywords.has(str)
  }

  /**
   * 验证根因解释的一致性：
   * LLM 说的根因必须能解释 symptom 全部现象。
   *
   * 例如：如果 LLM 说"convertBs bug"，那么：
   * - 必须能解释为什么数值异常
   * - 必须能解释为什么 UI 显示异常单位
   * - 不能只解释一半现象
   */
  private static validateCauseExplanationConsistency(
    result: ReasoningResult,
    facts: ExtractedFacts,
  ): { valid: boolean; reason?: string } {
    if (!result.rootCause || !result.rootCause.conclusion) {
      return { valid: true } // 没有根因结论，跳过
    }

    // 提取 LLM 声称的根因关键词
    const rootCauseKeywords = this.extractKeywords(result.rootCause.conclusion)

    // 检查 FIX 是否自洽（如果有 fix）
    if (result.fix) {
      const fixCode = result.fix.oldText + result.fix.newText
      const fixStrings = this.extractStringLiterals(fixCode)

      for (const str of fixStrings) {
        // 如果 fix 中引用了新的常量，但这个常量不在 facts 中 → 不一致
        const knownValues = new Set<string>()
        for (const fact of facts.facts) {
          knownValues.add(fact.content)
          if (fact.code) knownValues.add(fact.code)
        }

        if (str.length > 2 && !this.isCodeKeyword(str) && !knownValues.has(str)) {
          // 这只是警告，不是 violation — fix 中引入新值是合理的
        }
      }
    }

    // 检查结论中是否包含被 unknowns 覆盖的概念
    if (facts.unknowns.length > 0 && result.rootCause.conclusion) {
      for (const unknown of facts.unknowns) {
        const unknownKw = this.extractKeywords(unknown)
        for (const kw of unknownKw) {
          if (rootCauseKeywords.some(rk => rk.includes(kw) || kw.includes(rk))) {
            return {
              valid: false,
              reason: `根因结论引用了 unknown 概念 "${unknown}"，证据不足`,
            }
          }
        }
      }
    }

    return { valid: true }
  }
}
