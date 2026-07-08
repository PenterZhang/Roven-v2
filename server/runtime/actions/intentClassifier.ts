import type { CodeRuntime } from '../runtimes/code/index.js'
import { IntentType, type ConfidenceResult } from './types.js'
import type { IntentResult, Entity, EntityType } from '../planner/types.js'

/**
 * Intent Classifier
 *
 * 三层验证：
 *   1. 关键词匹配
 *   2. Entity Resolution（findSymbol 是否找到）
 *   3. 目标名字验证（是否合法标识符）
 *
 * 输出 ConfidenceResult，≥ 0.8 → Rename，< 0.8 → AiEdit
 */

// ─── 关键词模式 ─────────────────────────────────────────────

/** 强 rename 关键词（直接明确） */
const STRONG_RENAME_PATTERNS = [
  /重命名/i,
  /rename/i,
  /改名/i,
  /把\s*(\S+)\s*(?:重)?命名为\s*(\S+)/,
  /rename\s+(\S+)\s+(?:to|as)\s+(\S+)/i,
]

/** 中等 rename 关键词（需要进一步验证） */
const MEDIUM_RENAME_PATTERNS = [
  /把\s*(\S+)\s*(?:改|换)(?:成|为)\s*(\S+)/,
  /将\s*(\S+)\s*(?:改|换)(?:成|为)\s*(\S+)/,
  /(?:改|换)(?:成|为)\s*(\S+)/,
]

/** 合法标识符正则 */
const VALID_IDENTIFIER = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/

// ─── 分类器 ─────────────────────────────────────────────────

export class IntentClassifier {
  constructor(private codeRuntime: CodeRuntime) {}

  /**
   * 分类用户意图
   */
  async classify(rootPath: string, message: string): Promise<ConfidenceResult> {
    // 第一层：关键词匹配
    const keywordResult = this.matchKeywords(message)
    if (!keywordResult) {
      return { type: IntentType.Query, confidence: 0.9, reason: '无 rename 关键词' }
    }

    const { oldName, newName, strength } = keywordResult

    // 第二层：Entity Resolution
    const symbolResult = await this.resolveEntity(rootPath, oldName)

    // 第三层：目标名字验证
    const targetValid = this.validateTarget(newName)

    // 计算 confidence
    return this.computeConfidence(strength, symbolResult, targetValid, oldName, newName)
  }

  /**
   * 分类查询意图（V2: lookup / investigate）
   *
   * 在 rename 检测之后调用，用于判断是否需要代码上下文注入
   */
  async classifyQuery(message: string): Promise<IntentResult> {
    // 1. 先检测 investigate 意图（"为什么...错"、"...从哪来的"）
    const investigateResult = this.detectInvestigate(message)
    if (investigateResult) {
      console.log(`[IntentClassifier] classifyQuery: entity=${investigateResult.entity?.name} → intent=investigate confidence=${investigateResult.confidence}`)
      return investigateResult
    }

    // 2. 提取实体
    const entity = this.extractEntity(message)

    if (!entity) {
      console.log(`[IntentClassifier] classifyQuery: entity=none → intent=explain`)
      return { intent: 'explain', confidence: 0.5, reason: '未识别到代码实体' }
    }

    // 3. 用 confidence 区分是否值得查 Runtime
    if (entity.type === 'symbol' || entity.type === 'component') {
      const result: IntentResult = {
        intent: 'lookup',
        confidence: 0.9,
        entity,
        reason: `识别到${entity.type === 'component' ? '组件' : '符号'}: ${entity.name}`,
      }
      console.log(`[IntentClassifier] classifyQuery: entity=${entity.name} type=${entity.type} → intent=lookup confidence=0.9`)
      return result
    }

    if (entity.type === 'file') {
      const result: IntentResult = {
        intent: 'lookup',
        confidence: 0.85,
        entity,
        reason: `识别到文件路径: ${entity.name}`,
      }
      console.log(`[IntentClassifier] classifyQuery: entity=${entity.name} type=file → intent=lookup confidence=0.85`)
      return result
    }

    console.log(`[IntentClassifier] classifyQuery: entity=${entity.name} type=${entity.type} → intent=explain`)
    return { intent: 'explain', confidence: 0.5, reason: '实体类型未知' }
  }

  /**
   * 检测 investigate 意图
   *
   * 模式：
   * - 为什么 xxx 错/不对/异常/显示不对
   * - xxx 从哪来的 / xxx 来源
   * - xxx 怎么不对 / xxx 为什么是这个值
   */
  private detectInvestigate(message: string): IntentResult | null {
    // 调查类关键词
    const investigatePatterns = [
      /为什么\s*(.{1,20}?)\s*(?:错|不对|异常|显示不对|不对劲|有问题|出问题)/,
      /(.{1,20}?)\s*(?:错|不对|异常|显示不对|不对劲|有问题|出问题)\s*(?:了|呢|啊)/,
      /(.{1,20}?)\s*(?:从哪来|来源|哪来的|怎么来的)/,
      /(?:检查|排查|看看|分析)\s*(.{1,20}?)\s*(?:的)?\s*(?:问题|bug|错误|逻辑)/,
      /(.{1,20}?)\s*(?:是不是|有没有)\s*(?:写反|搞错|弄错|写错)/,
    ]

    for (const pattern of investigatePatterns) {
      const match = message.match(pattern)
      if (match) {
        const captured = match[1].trim()
        // 从捕获的文本中提取实体
        const entity = this.extractEntity(captured) || this.extractEntity(message)
        if (entity) {
          // 只用模板 {{ }} 提取的核心变量，不用正则噪音
          const templateEntities = this.extractTemplateEntities(message)
          const entities = templateEntities.length > 0 ? templateEntities : [entity]
          return {
            intent: 'investigate',
            confidence: 0.85,
            entity: entities[0],
            entities,
            reason: `调查模式匹配: "${captured}"`,
          }
        }
      }
    }

    return null
  }

  /**
   * 只从 {{ }} 模板中提取变量名（investigate 专用，无噪音）
   */
  private extractTemplateEntities(message: string): Entity[] {
    const entities: Entity[] = []
    const seen = new Set<string>()
    const templateExprs = message.match(/\{\{([\s\S]*?)\}\}/g) || []
    const jsKeywords = new Set(['true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while', 'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default', 'new', 'this', 'typeof', 'instanceof', 'void', 'delete', 'in', 'of', 'do', 'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally', 'async', 'await', 'yield'])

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

    console.log(`[IntentClassifier] template-only entities: ${entities.map(e => e.name).join(', ')}`)
    return entities
  }

  /**
   * 从消息中提取所有代码实体
   */
  private extractAllEntities(message: string): Entity[] {
    const entities: Entity[] = []
    const seen = new Set<string>()
    const templateEntities: Entity[] = []  // 模板提取的高优先级实体

    // ─── 1. 从模板代码 {{ }} 中精准提取变量名（最高优先级）──
    const templateExprs = message.match(/\{\{([\s\S]*?)\}\}/g) || []
    for (const expr of templateExprs) {
      // 提取标识符链：bloodSugarRanges.low → bloodSugarRanges, isDefaultUnit, TIR.value
      const ids = expr.match(/\b([a-zA-Z_$][\w]*(?:\.[a-zA-Z_$][\w]*)*)\b/g) || []
      const jsKeywords = new Set(['true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while', 'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default', 'new', 'this', 'typeof', 'instanceof', 'void', 'delete', 'in', 'of', 'do', 'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally', 'async', 'await', 'yield'])
      for (const id of ids) {
        const baseName = id.split('.')[0]  // 取链头：bloodSugarRanges.low → bloodSugarRanges
        if (baseName.length < 3 || jsKeywords.has(baseName)) continue
        if (!seen.has(baseName)) {
          seen.add(baseName)
          const entity = this.extractEntity(baseName)
          if (entity) templateEntities.push(entity)
        }
      }
    }

    // ─── 2. 通用正则提取（补充模板没覆盖到的）──────
    const patterns = [
      /<(el-[a-z-]+)/g,  // Element UI 组件
      /<([A-Z][A-Za-z0-9]+)/g,  // PascalCase 组件
      /[\w\-/]+\.(?:ts|tsx|js|jsx|vue|css|scss)/g,  // 文件路径
      /\b([a-z][a-zA-Z0-9]*([A-Z][a-zA-Z0-9]+)+)\b/g,  // camelCase
      /\b([A-Z][a-zA-Z0-9]{2,})\b/g,  // PascalCase
      /\b([a-zA-Z_][a-zA-Z0-9_]{2,})\b/g,  // 单个英文标识符
    ]

    for (const pattern of patterns) {
      let match
      while ((match = pattern.exec(message)) !== null) {
        const name = match[1] || match[0]
        if (!seen.has(name)) {
          seen.add(name)
          const entity = this.extractEntity(name)
          if (entity) entities.push(entity)
        }
      }
    }

    // ─── 3. 合并：模板实体优先，普通英文词降级 ──────
    console.log(`[IntentClassifier] extractAllEntities: template=${templateEntities.map(e => e.name).join(',')} | regex=${entities.map(e => e.name).slice(0, 10).join(',')}...`)
    const COMMON_WORDS = new Set([
      'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'been',
      'not', 'but', 'are', 'was', 'were', 'will', 'would', 'could', 'should',
      'here', 'there', 'what', 'when', 'where', 'which', 'who', 'how', 'why',
      'can', 'may', 'might', 'shall', 'must', 'need', 'dare', 'ought', 'used',
      'class', 'style', 'type', 'name', 'page', 'size', 'line', 'code', 'file',
      'data', 'time', 'year', 'good', 'best', 'long', 'high', 'low', 'old', 'new',
      'unit', 'test', 'view', 'form', 'item', 'list', 'text', 'value', 'range',
    ])

    const highPriority = templateEntities
    const normal: Entity[] = []
    const low: Entity[] = []

    for (const entity of entities) {
      if (COMMON_WORDS.has(entity.name.toLowerCase())) {
        low.push(entity)
      } else {
        normal.push(entity)
      }
    }

    return [...highPriority, ...normal, ...low]
  }

  /**
   * 从消息中提取代码实体
   *
   * 优先级：组件 > 符号 > 文件
   */
  private extractEntity(message: string): Entity | null {
    // 1. Element UI 组件：<el-button>
    const elMatch = message.match(/<(el-[a-z-]+)/)
    if (elMatch) {
      return { type: 'component', name: elMatch[1], raw: elMatch[0] }
    }

    // 2. PascalCase 组件：<Toolbar />
    const tagMatch = message.match(/<([A-Z][A-Za-z0-9]+)/)
    if (tagMatch) {
      return { type: 'component', name: tagMatch[1], raw: tagMatch[0] }
    }

    // 3. 文件路径
    const fileMatch = message.match(/[\w\-/]+\.(?:ts|tsx|js|jsx|vue|css|scss)/)
    if (fileMatch) {
      return { type: 'file', name: fileMatch[0], raw: fileMatch[0] }
    }

    // 4. camelCase / PascalCase 标识符
    const identifierMatch = message.match(/\b([a-z][a-zA-Z0-9]*([A-Z][a-zA-Z0-9]+)+)\b/)
    if (identifierMatch) {
      return { type: 'symbol', name: identifierMatch[1], raw: identifierMatch[0] }
    }

    // 5. 单个 PascalCase（可能是组件也可能是符号，统一当符号处理）
    const pascalMatch = message.match(/\b([A-Z][a-zA-Z0-9]{2,})\b/)
    if (pascalMatch) {
      return { type: 'symbol', name: pascalMatch[1], raw: pascalMatch[0] }
    }

    // 6. 单个英文标识符（长度 >= 3）
    const wordMatch = message.match(/\b([a-zA-Z_][a-zA-Z0-9_]{2,})\b/)
    if (wordMatch) {
      return { type: 'symbol', name: wordMatch[1], raw: wordMatch[0] }
    }

    return null
  }

  /**
   * 第一层：关键词匹配
   */
  private matchKeywords(message: string): { oldName: string; newName: string; strength: 'strong' | 'medium' } | null {
    // 先试强模式
    for (const pattern of STRONG_RENAME_PATTERNS) {
      const match = message.match(pattern)
      if (match && match[1] && match[2]) {
        return { oldName: match[1], newName: match[2], strength: 'strong' }
      }
    }

    // 再试中等模式
    for (const pattern of MEDIUM_RENAME_PATTERNS) {
      const match = message.match(pattern)
      if (match) {
        // "把 X 改成 Y" → groups[1]=X, groups[2]=Y
        if (match[1] && match[2]) {
          return { oldName: match[1], newName: match[2], strength: 'medium' }
        }
        // "改成 Y"（没有 oldName）→ 需要从上下文推断，暂不支持
      }
    }

    return null
  }

  /**
   * 第二层：Entity Resolution
   */
  private async resolveEntity(rootPath: string, name: string): Promise<{
    found: boolean
    count: number
    symbols: Array<{ id: number; name: string; kind: string; file: string; line: number }>
  }> {
    // 确保 CodeRuntime 已恢复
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
   * 第三层：目标名字验证
   */
  private validateTarget(name: string): boolean {
    return VALID_IDENTIFIER.test(name)
  }

  /**
   * 计算 confidence 并生成结果
   */
  private computeConfidence(
    strength: 'strong' | 'medium',
    symbolResult: { found: boolean; count: number; symbols: Array<{ id: number; name: string; kind: string; file: string; line: number }> },
    targetValid: boolean,
    oldName: string,
    newName: string,
  ): ConfidenceResult {
    let confidence = 0

    // 基础分：关键词强度
    confidence += strength === 'strong' ? 0.5 : 0.3

    // Entity Resolution
    if (symbolResult.found) {
      confidence += 0.3
    } else {
      // 符号不在索引中，降分
      confidence -= 0.2
    }

    // 目标名字验证
    if (targetValid) {
      confidence += 0.2
    } else {
      confidence -= 0.3
    }

    // 歧义检测
    if (symbolResult.count > 1) {
      return {
        type: IntentType.Ambiguous,
        confidence: Math.max(0, Math.min(1, confidence)),
        oldName,
        newName,
        ambiguousSymbols: symbolResult.symbols,
        reason: `找到 ${symbolResult.count} 个同名符号 "${oldName}"`,
      }
    }

    // 唯一符号
    if (symbolResult.count === 1 && confidence >= 0.8) {
      const sym = symbolResult.symbols[0]
      return {
        type: IntentType.Rename,
        confidence: Math.max(0, Math.min(1, confidence)),
        oldName,
        newName,
        symbolId: sym.id,
        symbolFile: sym.file,
        symbolLine: sym.line,
        reason: `唯一符号 "${oldName}" 在 ${sym.file}:${sym.line}，目标 "${newName}" 合法`,
      }
    }

    // 符号未找到但关键词匹配
    if (!symbolResult.found && confidence >= 0.8) {
      return {
        type: IntentType.Rename,
        confidence: Math.max(0, Math.min(1, confidence)),
        oldName,
        newName,
        reason: `符号 "${oldName}" 不在索引中，但关键词明确`,
      }
    }

    // confidence 不够
    return {
      type: IntentType.AiEdit,
      confidence: Math.max(0, Math.min(1, confidence)),
      reason: `confidence ${confidence.toFixed(2)} < 0.8，降级为 AiEdit`,
    }
  }
}
