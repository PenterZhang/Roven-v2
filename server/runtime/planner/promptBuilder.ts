import type { Context, VariableKnowledge } from './types.js'

/**
 * PromptBuilder — Context → Markdown（带 Token Budget）
 *
 * 核心原则：Runtime 可以无限丰富，但 Prompt 必须保持极简。
 *
 * 本地模型的瓶颈是 Prefill（读 Prompt），不是 Generate（生成回答）。
 * Prompt 越长，Prefill 越慢。所以 PromptBuilder 是一个"选择器"，不是"格式化器"。
 *
 * 设计：
 *   1. 每个字段有 estimated token cost
 *   2. 按 intent 决定优先级
 *   3. 在 budget 内选择最有价值的字段
 *   4. 超预算时先裁剪 Body Preview，再裁剪低优先级字段
 */

// ─── Token Budget ────────────────────────────────────────

/** 最大 context token 预算（不含 system prompt 和 history） */
const MAX_CONTEXT_TOKENS = 400

/** 按 Intent 分配的 budget */
const INTENT_BUDGETS: Record<string, number> = {
  lookup: 300,
  search: 400,
  investigate: 3000,  // investigate 需要更多空间展示证据链 + traversal nodes
  compare: 1500,
  rename: 200,
  explain: 500,
}

/** 粗略 token 估算：中文 ≈ 1.5 token/字，英文 ≈ 0.25 token/word */
export function estimateTokens(text: string): number {
  const chineseChars = (text.match(/[一-鿿]/g) || []).length
  const otherChars = text.length - chineseChars
  return Math.ceil(chineseChars * 1.5 + otherChars * 0.35)
}

// ─── 回答规则（P0: 禁止幻觉）────────────────────────────

const ANSWER_RULES = `基于下方提供的项目信息回答。如果信息不足，说明你确定的部分和不确定的部分。`

/** Investigate 专用规则（v0.3 精简版 — 证据 > 规则）*/
const INVESTIGATE_RULES = `你是代码调试助手。下方提供了变量的完整追踪链（来源、赋值、使用）和相关代码。

请用中文分析问题并给出结论。格式随意，重点是：
1. 基于提供的代码事实分析，不要编造不存在的代码
2. 如果有修复方案，直接给出 diff
3. 如果信息不足，说明还缺什么信息`

// ─── Section 构建 ────────────────────────────────────────

interface Section {
  text: string
  tokens: number
  /** 优先级：数字越小越优先 */
  priority: number
  /** 是否可裁剪（body preview 可以缩短，rules 不能丢） */
  trimmable: boolean
  /** 裁剪函数（可选） */
  trim?: (maxTokens: number) => string
}

/**
 * 为单个符号构建所有可能的 sections
 */
function buildSymbolSections(sym: Context['symbols'][0]): Section[] {
  const sections: Section[] = []

  // 定义（必选，优先级 1）
  const defText = `## ${sym.name}\n类型: ${sym.kind}\n定义: ${sym.file}:${sym.line}`
  sections.push({
    text: defText,
    tokens: estimateTokens(defText),
    priority: 1,
    trimmable: false,
  })

  // 函数体预览（高价值，优先级 2，可裁剪）
  if (sym.bodyPreview) {
    const fullText = `\n函数实现:\n\`\`\`\n${sym.bodyPreview}\n\`\`\``
    sections.push({
      text: fullText,
      tokens: estimateTokens(fullText),
      priority: 2,
      trimmable: true,
      trim: (maxTokens: number) => {
        // 按行裁剪，保留前面的行
        const lines = sym.bodyPreview!.split('\n')
        let result = ''
        for (const line of lines) {
          const candidate = result ? result + '\n' + line : line
          if (estimateTokens(`\n函数实现:\n\`\`\`\n${candidate}\n\`\`\``) > maxTokens) break
          result = candidate
        }
        if (!result) return ''
        return `\n函数实现:\n\`\`\`\n${result}\n\`\`\``
      },
    })
  }

  // 代表性调用（高价值，优先级 3）
  if (sym.representativeUsages && sym.representativeUsages.length > 0) {
    const usageLines: string[] = ['\n代表性调用:']
    for (const u of sym.representativeUsages) {
      usageLines.push(`  ${u.file}:${u.line}`)
      if (u.code) {
        usageLines.push(`  \`\`\`\n  ${u.code}\n  \`\`\``)
      }
    }
    const usageText = usageLines.join('\n')
    sections.push({
      text: usageText,
      tokens: estimateTokens(usageText),
      priority: 3,
      trimmable: false,
    })
  }

  // 调用者（中等价值，优先级 4）
  if (sym.callers && sym.callers.length > 0) {
    const callerLines = [`\n调用者 (${sym.callers.length} 个):`]
    for (const c of sym.callers.slice(0, 5)) {
      callerLines.push(`  - ${c.name} → ${c.file}:${c.line}`)
    }
    const callerText = callerLines.join('\n')
    sections.push({
      text: callerText,
      tokens: estimateTokens(callerText),
      priority: 4,
      trimmable: false,
    })
  }

  // 引用统计（低价值，优先级 5）
  if (sym.card) {
    const refText = `引用: ${sym.card.totalRefs} 处，${sym.card.refFiles} 个文件\n导出: ${sym.card.exported ? '是' : '否'}`
    sections.push({
      text: refText,
      tokens: estimateTokens(refText),
      priority: 5,
      trimmable: false,
    })
  }

  // 消费模块（低价值，优先级 6）
  if (sym.card && sym.card.consumers.length > 0) {
    const top = sym.card.consumers.slice(0, 5).map(c => `${c.module}(${c.refs})`)
    const consumerText = `消费模块: ${top.join(', ')}`
    sections.push({
      text: consumerText,
      tokens: estimateTokens(consumerText),
      priority: 6,
      trimmable: false,
    })
  }

  return sections
}

/**
 * 为变量知识对象构建 sections（按信息密度排序）
 *
 * 渲染顺序：Origin → Primary Assignment → Primary Reads → Other
 * 模型天然先读前面的内容，所以最重要的放最前。
 */
function buildVariableKnowledgeSections(k: VariableKnowledge): Section[] {
  const sections: Section[] = []

  // ─── Key Facts（最高优先级，一个 section 搞定）──────
  const keyLines: string[] = []

  keyLines.push(`## ${k.name}`)
  keyLines.push(`定义: ${k.definition.file}:${k.definition.line}`)

  // Origin（值的真正来源）
  if (k.origin) {
    const enc = k.origin.enclosingSymbol ? ` (${k.origin.enclosingSymbol})` : ''
    keyLines.push(`\n⭐ 来源: ${k.origin.file}:${k.origin.line}${enc}`)
    keyLines.push(`  ${k.origin.expr}`)
    if (k.origin.code) {
      keyLines.push(`  \`\`\`\n  ${k.origin.code}\n  \`\`\``)
    }
  }

  // Primary Assignment（最关键的赋值点）
  if (k.primaryAssignment) {
    const enc = k.primaryAssignment.enclosingSymbol ? ` (${k.primaryAssignment.enclosingSymbol})` : ''
    keyLines.push(`\n⭐ 主要赋值: ${k.primaryAssignment.file}:${k.primaryAssignment.line}${enc}`)
    keyLines.push(`  ${k.primaryAssignment.expr}`)
    if (k.primaryAssignment.code) {
      keyLines.push(`  \`\`\`\n  ${k.primaryAssignment.code}\n  \`\`\``)
    }
  }

  // Primary Reads（最关键的读取点）
  if (k.primaryReads && k.primaryReads.length > 0) {
    keyLines.push(`\n⭐ 关键使用:`)
    for (const r of k.primaryReads.slice(0, 3)) {
      keyLines.push(`  ${r.file}:${r.line}`)
      if (r.code) {
        keyLines.push(`  \`\`\`\n  ${r.code}\n  \`\`\``)
      }
    }
  }

  const keyText = keyLines.join('\n')
  sections.push({
    text: keyText,
    tokens: estimateTokens(keyText),
    priority: 1, // 最高优先级
    trimmable: true,  // 允许裁剪，避免被完全跳过
    trim: (maxTokens: number) => {
      // 按行裁剪，保留前面最重要的行（定义、来源、主要赋值）
      const lines = keyText.split('\n')
      let result = ''
      for (const line of lines) {
        const candidate = result ? result + '\n' + line : line
        if (estimateTokens(candidate) > maxTokens) break
        result = candidate
      }
      return result || ''
    },
  })

  // ─── Supporting Facts（补充信息）──────────────────────
  if (k.otherAssignments && k.otherAssignments.length > 0) {
    const otherLines = [`\n其他赋值 (${k.otherAssignments.length} 处):`]
    for (const a of k.otherAssignments.slice(0, 5)) {
      const enc = a.enclosingSymbol ? ` (${a.enclosingSymbol})` : ''
      otherLines.push(`  ${a.file}:${a.line}${enc} → ${a.expr}`)
    }
    const otherText = otherLines.join('\n')
    sections.push({
      text: otherText,
      tokens: estimateTokens(otherText),
      priority: 5,
      trimmable: false,
    })
  }

  if (k.otherReadsCount && k.otherReadsCount > 0) {
    const readsText = `其他引用: ${k.otherReadsCount} 处`
    sections.push({
      text: readsText,
      tokens: estimateTokens(readsText),
      priority: 6,
      trimmable: false,
    })
  }

  return sections
}

// ─── Budget 选择器 ───────────────────────────────────────

/**
 * 在 budget 内选择 sections
 * 策略：按优先级从高到低加入，超预算时裁剪 trimmable sections
 */
function selectWithBudget(sections: Section[], budget: number): string[] {
  // 按优先级排序
  const sorted = [...sections].sort((a, b) => a.priority - b.priority)

  const selected: string[] = []
  let usedTokens = 0

  for (const section of sorted) {
    if (usedTokens + section.tokens <= budget) {
      selected.push(section.text)
      usedTokens += section.tokens
    } else if (section.trimmable && section.trim) {
      // 尝试裁剪
      const remaining = budget - usedTokens
      if (remaining > 20) { // 至少给 20 tokens 的空间
        const trimmed = section.trim(remaining)
        if (trimmed) {
          selected.push(trimmed)
          usedTokens += estimateTokens(trimmed)
        }
      }
    }
    // 不可裁剪且超预算 → 跳过
  }

  console.log(`[PromptBuilder] budget: ${usedTokens}/${budget} tokens, ${selected.length}/${sections.length} sections`)
  return selected
}

// ─── 主构建器 ────────────────────────────────────────────

export class PromptBuilder {
  /**
   * 将 Context 转换为 Markdown 系统提示片段
   *
   * @param context 结构化上下文
   * @param metadata 项目元数据（可选）
   * @param budget token 预算（默认按 intent 分配）
   * @param intent 当前意图（用于分配 budget）
   */
  static build(context: Context, metadata?: string | null, budget?: number, intent?: string): string | null {
    // 根据 intent 分配 budget
    const effectiveBudget = budget ?? (intent ? INTENT_BUDGETS[intent] ?? MAX_CONTEXT_TOKENS : MAX_CONTEXT_TOKENS)
    const allSections: Section[] = []

    // ─── 回答规则（必选，不计入 budget） ──────────────
    // investigate 意图用精简规则，其他用完整规则
    const isInvestigate = !!context.variableKnowledge
    const rules = isInvestigate ? INVESTIGATE_RULES : ANSWER_RULES
    const rulesTokens = estimateTokens(rules)

    // ─── 项目元数据（可选，优先级 7） ────────────────
    if (metadata) {
      allSections.push({
        text: metadata,
        tokens: estimateTokens(metadata),
        priority: 7,
        trimmable: false,
      })
    }

    // ─── 符号信息 ────────────────────────────────────
    for (const sym of context.symbols) {
      allSections.push(...buildSymbolSections(sym))
    }

    // ─── 组件信息 ────────────────────────────────────
    for (const comp of context.components) {
      if (comp.source === 'framework') {
        const text = `\n## ${comp.name}\n外部 UI 组件 (${comp.package})`
        allSections.push({ text, tokens: estimateTokens(text), priority: 3, trimmable: false })
      } else {
        const text = `\n## ${comp.name}\n组件定义: ${comp.file}:${comp.line}`
        allSections.push({ text, tokens: estimateTokens(text), priority: 3, trimmable: false })
      }
    }

    // ─── 文件信息 ────────────────────────────────────
    for (const f of context.files) {
      const text = `\n## ${f.path}${f.info ? `\n${f.info}` : ''}`
      allSections.push({ text, tokens: estimateTokens(text), priority: 3, trimmable: false })
    }

    // ─── rg 搜索命中 ────────────────────────────────
    if (context.searchHits.length > 0) {
      const hitLines = [`\n## 搜索结果 (${context.searchHits.length} 处)`]
      for (const hit of context.searchHits.slice(0, 10)) {
        hitLines.push(`  ${hit.file}:${hit.line}: ${hit.content}`)
      }
      const hitText = hitLines.join('\n')
      allSections.push({ text: hitText, tokens: estimateTokens(hitText), priority: 3, trimmable: false })
    }

    // ─── Git 信息 ────────────────────────────────────
    for (const g of context.git) {
      const gitLines = [`\n## Git: ${g.file}`]
      for (const entry of g.entries.slice(0, 5)) {
        gitLines.push(`  ${entry.hash.slice(0, 7)} ${entry.date} ${entry.author}: ${entry.message}`)
      }
      const gitText = gitLines.join('\n')
      allSections.push({ text: gitText, tokens: estimateTokens(gitText), priority: 4, trimmable: false })
    }

    // ─── 变量知识（investigate 意图）──────────────────
    if (context.multiKnowledge && context.multiKnowledge.length > 0) {
      // 多变量追踪
      for (const knowledge of context.multiKnowledge) {
        allSections.push(...buildVariableKnowledgeSections(knowledge))
      }
    } else if (context.variableKnowledge) {
      // 单变量追踪
      allSections.push(...buildVariableKnowledgeSections(context.variableKnowledge))
    }

    if (allSections.length === 0) {
      console.log(`[PromptBuilder] build: empty context → null`)
      return null
    }

    // ─── Budget 选择 ─────────────────────────────────
    // rules 不计入 budget，单独拼在前面
    const finalBudget = effectiveBudget - rulesTokens

    // ─── Debug: 打印所有 sections ─────────────────────
    console.log(`[PromptBuilder] === All Sections (${allSections.length}) ===`)
    console.log(`[PromptBuilder] intent=${intent ?? 'default'}, budget=${finalBudget} tokens (after rules)`)
    for (let i = 0; i < allSections.length; i++) {
      const s = allSections[i]
      console.log(`[PromptBuilder] [${i}] priority=${s.priority} tokens=${s.tokens} trimmable=${s.trimmable}`)
      console.log(`[PromptBuilder] content: ${s.text.substring(0, 200)}${s.text.length > 200 ? '...' : ''}`)
    }
    console.log(`[PromptBuilder] === End Sections ===`)

    const selected = selectWithBudget(allSections, finalBudget)

    if (selected.length === 0) {
      console.log(`[PromptBuilder] build: budget too tight → null`)
      return null
    }

    const result = [rules, ...selected].join('\n')
    console.log(`[PromptBuilder] build: ${estimateTokens(result)} tokens, ${result.length} chars`)
    return result
  }
}
