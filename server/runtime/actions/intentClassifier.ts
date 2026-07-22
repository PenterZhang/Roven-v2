import type { CodeRuntime } from '../runtimes/code/index.js'
import { IntentType, type ConfidenceResult } from './types.js'
import type { IntentResult, Entity, QuestionPlan } from '../planner/types.js'
import { QuestionPlanner, stripUiMessageMetadata } from '../planner/questionPlanner.js'

/**
 * Intent Classifier — 三段式意图路由
 *
 * 架构原则：确定性任务不走 LLM，LLM 只处理"意图本身模糊"的边界情况
 *
 * ── 第一段：Rule Matcher（高置信，不查代码）────────────────────
 * 命中确定性 patterns → 直接返回，confidence = 0.95~1.0
 *
 * ── 第二段：Entity Resolution（查符号索引）──────────────────
 * 验证 oldName 是否存在于代码中，区分 Rename / Ambiguous / AiEdit
 *
 * ── 第三段：Intent Parser（仅在意图模糊时调用 LLM）──────────
 * 只有当 Rule Matcher 未命中且实体模糊时，才走 QuestionPlanner + LLM
 */

// ─── Deterministic Patterns（第一段）────────────────────────────────

const IDENTIFIER_TOKEN = '`?([a-zA-Z_$][a-zA-Z0-9_$]*)`?'
const IDENTIFIER_END = '(?![a-zA-Z0-9_$])'

/** 确定性 Action Patterns — 直接返回 intent，confidence = 1.0 */
const DETERMINISTIC_PATTERNS: Array<{
  intent: 'rename' | 'delete' | 'format' | 'lookup' | 'investigate'
  patterns: RegExp[]
  extract?: (match: RegExpMatchArray) => { oldName?: string; newName?: string }
}> = [
  {
    intent: 'rename',
    patterns: [
      // 显式 rename 指令
      new RegExp(`^重命名\\s+${IDENTIFIER_TOKEN}\\s*(?:为|to|as)\\s*${IDENTIFIER_TOKEN}${IDENTIFIER_END}`, 'i'),
      new RegExp(`^rename\\s+${IDENTIFIER_TOKEN}\\s+(?:to|as)\\s+${IDENTIFIER_TOKEN}${IDENTIFIER_END}`, 'i'),
      new RegExp(`^改名\\s+${IDENTIFIER_TOKEN}\\s*(?:为|to)\\s*${IDENTIFIER_TOKEN}${IDENTIFIER_END}`, 'i'),
      // "把 X 重命名为 Y"
      new RegExp(`把\\s*${IDENTIFIER_TOKEN}\\s*重命名为\\s*${IDENTIFIER_TOKEN}${IDENTIFIER_END}`),
      // "把 X 改成 Y"（强场景，无歧义）
      new RegExp(`把\\s*${IDENTIFIER_TOKEN}\\s*改成\\s*${IDENTIFIER_TOKEN}${IDENTIFIER_END}`),
      // "把 X 改为 Y"
      new RegExp(`把\\s*${IDENTIFIER_TOKEN}\\s*改为\\s*${IDENTIFIER_TOKEN}${IDENTIFIER_END}`),
    ],
    extract: (m) => ({ oldName: m[1], newName: m[2] }),
  },
  {
    intent: 'delete',
    patterns: [
      /^删除\s+(\S+)/,
      /^delete\s+(\S+)/i,
      /^删掉\s+(\S+)/,
      /把\s+(\S+)\s+删掉/,
      /把\s+(\S+)\s+删除/,
    ],
    extract: (m) => ({ oldName: m[1] }),
  },
  {
    intent: 'lookup',
    patterns: [
      // 显式 lookup 指令
      /^查看\s+(\S+)/,
      /^查找\s+(\S+)/,
      /^看看\s+(\S+)/,
      /^打开\s+(\S+)/,
      // "哪里调用了 xxx"
      /(?:哪里|哪儿|哪个)\s*(?:调用|使用|引用|引用了)\s+(\S+)/,
    ],
    extract: (m) => ({ oldName: m[1] }),
  },
  {
    intent: 'investigate',
    patterns: [
      // 明确的调查意图
      /(?:为什么|为啥|怎么回事)\s*(.{0,30}?)\s*(?:错|不对|异常|有问题|出问题)/,
    ],
  },
]

/** 合法标识符正则 */
const VALID_IDENTIFIER = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/

/** 从消息中提取疑似标识符（用于 lookup/investigate 的实体识别） */
function extractIdentifier(message: string): string | null {
  // 找第一个英文/中文标识符
  const patterns = [
    // {{ template }} 格式
    /\{\{([^{}]+)\}\}/,
    // PascalCase / camelCase
    /\b([A-Z][a-zA-Z0-9]{2,})\b/,
    // 英文单词
    /\b([a-z][a-zA-Z0-9_]{2,})\b/,
  ]

  for (const p of patterns) {
    const m = message.match(p)
    if (m) return m[1]
  }
  return null
}

// ─── IntentClassifier ─────────────────────────────────────────────

export class IntentClassifier {
  constructor(private codeRuntime: CodeRuntime) {}

  // ══════════════════════════════════════════════════════════════
  //  第一段：Deterministic Rule Matcher
  //  高置信 patterns → 直接返回 intent，不查代码，不走 LLM
  // ══════════════════════════════════════════════════════════════

  private matchDeterministic(message: string): {
    intent: 'rename' | 'delete' | 'lookup' | 'investigate' | 'format'
    oldName?: string
    newName?: string
    reason: string
  } | null {
    for (const group of DETERMINISTIC_PATTERNS) {
      for (const pattern of group.patterns) {
        const match = message.match(pattern)
        if (match) {
          const extracted = group.extract ? group.extract(match) : {}
          return {
            intent: group.intent,
            oldName: extracted.oldName,
            newName: extracted.newName,
            reason: `Rule: ${pattern}`,
          }
        }
      }
    }
    return null
  }

  // ══════════════════════════════════════════════════════════════
  //  第二段：Entity Resolution（查符号索引）
  //  验证 oldName 是否存在，区分 Rename / Ambiguous / AiEdit
  // ══════════════════════════════════════════════════════════════

  /**
   * 完整的意图分类（用于 Action Layer）
   * 流程：Rule Matcher → Entity Resolution → Confidence
   */
  async classify(rootPath: string, message: string): Promise<ConfidenceResult> {
    // ── 第一段：Rule Matcher ──
    const deterministic = this.matchDeterministic(message)
    if (deterministic) {
      // 确定性任务：只验证 newName 是否合法
      if (deterministic.newName && !VALID_IDENTIFIER.test(deterministic.newName)) {
        return {
          type: IntentType.AiEdit,
          confidence: 0.6,
          reason: `目标名字 "${deterministic.newName}" 不是合法标识符`,
        }
      }

      // 如果有 oldName，查符号索引
      if (deterministic.oldName) {
        const symbolResult = await this.resolveEntity(rootPath, deterministic.oldName)

        if (symbolResult.count === 0) {
          // 符号不在索引中 → 无法执行确定性修改
          return {
            type: IntentType.AiEdit,
            confidence: 0.5,
            reason: `符号 "${deterministic.oldName}" 不在索引中，需要 LLM 确认`,
          }
        }

        if (symbolResult.count === 1) {
          const sym = symbolResult.symbols[0]
          return {
            type: IntentType.Rename,
            confidence: 1.0,
            oldName: deterministic.oldName,
            newName: deterministic.newName,
            symbolId: sym.id,
            symbolFile: sym.file,
            symbolLine: sym.line,
            reason: `确定性 Rule Matcher + 唯一符号匹配`,
          }
        }

        // 多个同名符号 → 歧义
        return {
          type: IntentType.Ambiguous,
          confidence: 0.95,
          oldName: deterministic.oldName,
          newName: deterministic.newName,
          ambiguousSymbols: symbolResult.symbols,
          reason: `找到 ${symbolResult.count} 个同名符号`,
        }
      }

      // 没有 oldName 的确定性 intent（如 "删除 xxx" 但 xxx 不明确）
      if (deterministic.intent === 'delete' || deterministic.intent === 'lookup') {
        return {
          type: IntentType.AiEdit,
          confidence: 0.5,
          reason: `确定性 intent="${deterministic.intent}" 但缺少目标符号`,
        }
      }
    }

    // ── 第二段：Entity Resolution（普通消息，查符号索引辅助判断）──
    const identifier = extractIdentifier(message)
    if (identifier) {
      const symbolResult = await this.resolveEntity(rootPath, identifier)

      if (symbolResult.count === 1) {
        // 找到唯一符号 → 可能是 lookup/investigate
        const sym = symbolResult.symbols[0]
        return {
          type: IntentType.Query,
          confidence: 0.7,
          reason: `识别到符号 "${identifier}"，请明确是查看还是修改`,
        }
      }

      if (symbolResult.count > 1) {
        return {
          type: IntentType.Ambiguous,
          confidence: 0.8,
          ambiguousSymbols: symbolResult.symbols,
          reason: `找到 ${symbolResult.count} 个同名符号 "${identifier}"`,
        }
      }
    }

    // ── 无法确定 → 降级 AiEdit ──
    return {
      type: IntentType.AiEdit,
      confidence: 0.4,
      reason: '无法从输入中提取确定性意图',
    }
  }

  // ══════════════════════════════════════════════════════════════
  //  第三段：Query Intent Parser（chat.ts 专用）
  //  只有在 Rule Matcher 未命中时才调用 QuestionPlanner
  // ══════════════════════════════════════════════════════════════

  /**
   * 分类查询意图（lookup / investigate）
   *
   * 与 classify() 的区别：
   * - classify() 用于 Action Layer，需要决定是否执行确定性修改
   * - classifyQuery() 用于 Chat，只决定是否注入代码上下文
   */
  async classifyQuery(message: string): Promise<IntentResult> {
    const cleanedMessage = stripUiMessageMetadata(message)

    // ── Step 0: QuestionPlanner（用于 investigate 检测）──
    const questionPlan = QuestionPlanner.plan(cleanedMessage)
    if (questionPlan.intent === 'investigate') {
      const entities = questionPlan.entities.length > 0
        ? questionPlan.entities
        : this.extractInvestigateEntities(cleanedMessage)
      if (entities.length === 0) {
        return {
          intent: 'investigate',
          confidence: 0.75,
          questionPlan,
          reason: `QuestionPlanner: ${questionPlan.coreQuestion}; no code entity extracted`,
        }
      }
      const result: IntentResult = {
        intent: 'investigate',
        confidence: 0.9,
        entity: entities[0],
        entities,
        questionPlan,
        reason: `QuestionPlanner: ${questionPlan.coreQuestion}`,
      }
      console.log(`[IntentClassifier] questionPlan: core="${questionPlan.coreQuestion}" entities=${entities.map(e => e.name).join(', ')}`)
      return result
    }

    // ── Step 1: 先用 deterministic patterns 检测确定性 intent ──
    const deterministic = this.matchDeterministic(cleanedMessage)
    if (deterministic) {
      if (deterministic.intent === 'lookup') {
        // "查看 xxx" / "哪里调用了 xxx"
        const name = deterministic.oldName || extractIdentifier(cleanedMessage)
        if (name) {
          return {
            intent: 'lookup',
            confidence: 1.0,
            entity: { type: 'symbol', name, raw: name },
            questionPlan,
            reason: `确定性 lookup pattern: ${deterministic.reason}`,
          }
        }
      }

      if (deterministic.intent === 'delete') {
        // "删除 xxx" → 这不是 lookup，但也不是纯 query
        // 交给 Action Layer 处理（不走 classifyQuery）
        return {
          intent: 'explain',
          confidence: 0.5,
          questionPlan,
          reason: `delete intent 应走 Action Layer`,
        }
      }

      if (deterministic.intent === 'investigate') {
        // "为什么 xxx 错了"
        const entity = questionPlan.entities[0] || (deterministic.oldName ? { type: 'symbol' as const, name: deterministic.oldName, raw: deterministic.oldName } : null)
        if (entity) {
          return {
            intent: 'investigate',
            confidence: 0.95,
            entity,
            entities: questionPlan.entities.length > 0 ? questionPlan.entities : [entity],
            questionPlan,
            reason: `确定性 investigate pattern: ${deterministic.reason}`,
          }
        }
      }
    }

    // ── Step 2: 从 {{ }} 提取实体（investigate 专用）──
    const templateEntities = this.extractTemplateEntities(cleanedMessage)
    if (templateEntities.length > 0) {
      console.log(`[IntentClassifier] template-only entities: ${templateEntities.map(e => e.name).join(', ')}`)
      return {
        intent: 'lookup',
        confidence: 0.9,
        entity: templateEntities[0],
        entities: templateEntities,
        questionPlan,
        reason: '从模板中提取到实体',
      }
    }

    // ── Step 3: 通用实体提取 ──
    const entity = this.extractEntity(cleanedMessage)
    if (entity) {
      const intent = entity.type === 'component' ? 'lookup' : 'lookup'
      return {
        intent,
        confidence: 0.8,
        entity,
        questionPlan,
        reason: `识别到${entity.type === 'component' ? '组件' : '符号'}: ${entity.name}`,
      }
    }

    // ── Step 4: 没有任何线索 → explain ──
    return {
      intent: 'explain',
      confidence: 0.3,
      questionPlan,
      reason: '未识别到代码实体',
    }
  }

  // ══════════════════════════════════════════════════════════════
  //  私有方法
  // ══════════════════════════════════════════════════════════════

  /**
   * 第二层：Entity Resolution
   */
  private async resolveEntity(rootPath: string, name: string): Promise<{
    found: boolean
    count: number
    symbols: Array<{ id: number; name: string; kind: string; file: string; line: number }>
  }> {
    this.codeRuntime.setRootPath(rootPath)
    const result = await this.codeRuntime.search({ type: 'findSymbol', name })
    if (!result.success || !Array.isArray(result.data) || result.data.length === 0) {
      return { found: false, count: 0, symbols: [] }
    }
    const symbols = (result.data as any[]).map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.kind,
      file: s.file_path,
      line: s.line,
    }))
    return { found: true, count: symbols.length, symbols }
  }

  /**
   * 从 {{ }} 模板中提取变量名（investigate 专用，无噪音）
   */
  private extractTemplateEntities(message: string): Entity[] {
    const entities: Entity[] = []
    const seen = new Set<string>()
    const templateExprs = message.match(/\{\{([\s\S]*?)\}\}/g) || []
    const jsKeywords = new Set([
      'true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while',
      'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default',
      'new', 'this', 'typeof', 'instanceof', 'void', 'delete', 'in', 'of', 'do',
      'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
      'async', 'await', 'yield',
    ])

    for (const expr of templateExprs) {
      const ids = expr.match(/\b([a-zA-Z_$][\w]*(?:\.[a-zA-Z_$][\w]*)*)\b/g) || []
      for (const id of ids) {
        const baseName = id.split('.')[0]
        if (baseName.length < 3 || jsKeywords.has(baseName)) continue
        if (!seen.has(baseName)) {
          seen.add(baseName)
          const entity = this.extractEntity(baseName)
          if (entity) entities.push(entity)
        }
      }
    }
    return entities
  }

  private extractInvestigateEntities(message: string): Entity[] {
    const entities: Entity[] = []
    const seen = new Set<string>()
    const jsKeywords = new Set([
      'true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while',
      'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default',
      'new', 'this', 'typeof', 'instanceof', 'void', 'delete', 'in', 'of', 'do',
      'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
      'async', 'await', 'yield',
    ])

    const withoutStrings = message
      .replace(/[\w\-/]+\.(?:ts|tsx|js|jsx|vue|css|scss)/g, ' ')
      .replace(/(['"`])(?:\\.|(?!\1)[\s\S])*\1/g, ' ')

    const ids = withoutStrings.match(/\b([a-zA-Z_$][\w]*(?:\.[a-zA-Z_$][\w]*)*)\b/g) || []
    const scored: Array<{ entity: Entity; score: number }> = []

    for (const id of ids) {
      const baseName = id.split('.')[0]
      if (baseName.length < 3 || jsKeywords.has(baseName) || seen.has(baseName)) continue
      seen.add(baseName)

      const entity = this.extractEntity(baseName)
      if (!entity) continue

      let score = 0
      if (/unit/i.test(baseName)) score += 100
      if (/value|range|data|state|status|result/i.test(baseName)) score += 40
      if (/[A-Z]/.test(baseName)) score += 20
      if (message.includes(`${baseName}.value`)) score += 20
      scored.push({ entity, score })
    }

    scored.sort((a, b) => b.score - a.score)
    for (const item of scored.slice(0, 4)) {
      entities.push(item.entity)
    }

    return entities
  }

  /**
   * 从消息中提取代码实体
   */
  private extractEntity(message: string): Entity | null {
    // 文件路径 + 符号：例如“解释 src/App.vue 里的 convertBs”
    // 这类问题的目标通常是路径限定下的符号，而不是文件本身。
    const scopedSymbolMatch = message.match(/[\w\-/]+\.(?:ts|tsx|js|jsx|vue|css|scss)[\s\S]*?\b([a-z][a-zA-Z0-9]*([A-Z][a-zA-Z0-9]+)+|[A-Z][a-zA-Z0-9]{2,})\b/)
    if (scopedSymbolMatch) {
      return { type: 'symbol', name: scopedSymbolMatch[1], raw: scopedSymbolMatch[1] }
    }

    // Element UI 组件
    const elMatch = message.match(/<(el-[a-z-]+)/)
    if (elMatch) return { type: 'component', name: elMatch[1], raw: elMatch[0] }

    // PascalCase 组件
    const tagMatch = message.match(/<([A-Z][A-Za-z0-9]+)/)
    if (tagMatch) return { type: 'component', name: tagMatch[1], raw: tagMatch[0] }

    // 文件路径
    const fileMatch = message.match(/[\w\-/]+\.(?:ts|tsx|js|jsx|vue|css|scss)/)
    if (fileMatch) return { type: 'file', name: fileMatch[0], raw: fileMatch[0] }

    // camelCase / PascalCase 标识符
    const identifierMatch = message.match(/\b([a-z][a-zA-Z0-9]*([A-Z][a-zA-Z0-9]+)+)\b/)
    if (identifierMatch) return { type: 'symbol', name: identifierMatch[1], raw: identifierMatch[0] }

    // 单个 PascalCase
    const pascalMatch = message.match(/\b([A-Z][a-zA-Z0-9]{2,})\b/)
    if (pascalMatch) return { type: 'symbol', name: pascalMatch[1], raw: pascalMatch[0] }

    // 英文标识符
    const wordMatch = message.match(/\b([a-zA-Z_][a-zA-Z0-9_]{2,})\b/)
    if (wordMatch) return { type: 'symbol', name: wordMatch[1], raw: wordMatch[0] }

    return null
  }
}
