import type { Entity, QuestionInfoLayer, QuestionPlan, QuestionSubtask } from './types.js'
import {
  buildUnitValueHeuristicExpectations,
  isKnownSemanticAbbreviation,
  looksLikeUnitExpression,
  looksLikeUnitValueMismatchHint,
  normalizeDomainUnitText,
} from './domainHeuristics.js'

const JS_KEYWORDS = new Set([
  'true', 'false', 'null', 'undefined', 'return', 'if', 'else', 'for', 'while',
  'const', 'let', 'var', 'function', 'class', 'import', 'export', 'default',
  'new', 'this', 'typeof', 'instanceof', 'void', 'delete', 'in', 'of', 'do',
  'switch', 'case', 'break', 'continue', 'throw', 'try', 'catch', 'finally',
  'async', 'await', 'yield',
])

const NON_DOMAIN_IDENTIFIERS = new Set([
  'span', 'class', 'style', 'lang', 'menu', 'list', 'print', 'page', 'reference',
  'range', 'normal',
])

export function stripUiMessageMetadata(message: string): string {
  return message
    .replace(/📁\s*项目[:：][^\n\r]*/g, ' ')
    .replace(/(?:^|\n)\s*复制\s*(?=\n|$)/g, '\n')
}

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function stripStringLiterals(expr: string): string {
  return expr.replace(/(['"`])(?:\\.|(?!\1)[\s\S])*\1/g, '')
}

function classifyIdentifier(baseName: string, raw: string): Entity['type'] {
  if (isKnownSemanticAbbreviation(baseName)) return 'semantic-entity'
  if (/^[A-Z]{2,}$/.test(baseName) && raw.includes('.value')) return 'semantic-entity'
  return 'symbol'
}

function extractTemplateExpressions(message: string): string[] {
  const expressions: string[] = []
  const matches = message.matchAll(/\{\{([\s\S]*?)\}\}/g)
  for (const match of matches) {
    const expr = compact(match[1] ?? '')
    if (expr) expressions.push(expr)
  }
  return expressions
}

function looksLikeInlineCodeExpression(expr: string): boolean {
  const withoutStrings = stripStringLiterals(expr)
  return (
    looksLikeUnitExpression(expr) ||
    /[=!<>]=|[?:]/.test(withoutStrings) ||
    /\b[a-zA-Z_$][\w]*(?:\.[a-zA-Z_$][\w]*)+\b/.test(withoutStrings)
  )
}

function extractInlineCodeExpressions(message: string): string[] {
  const expressions: string[] = []

  const backtickMatches = message.matchAll(/`([^`]{3,240})`/g)
  for (const match of backtickMatches) {
    const expr = compact(match[1] ?? '')
    if (expr && looksLikeInlineCodeExpression(expr)) expressions.push(expr)
  }

  const parenMatches = message.matchAll(/\(([^()\n]{3,240})\)/g)
  for (const match of parenMatches) {
    const expr = compact(match[1] ?? '')
    if (expr && looksLikeInlineCodeExpression(expr)) expressions.push(expr)
  }

  return expressions
}

function mergeUnique(items: string[]): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of items) {
    const normalized = normalizeDomainUnitText(compact(item))
    if (!normalized || seen.has(normalized)) continue
    seen.add(normalized)
    result.push(normalized)
  }
  return result
}

function extractCodeSurface(message: string): string {
  const tagMatch = message.match(/<[^>]+>[\s\S]*?<\/[^>]+>/)
  if (!tagMatch) return ''
  const surface = compact(tagMatch[0])
  return surface.length > 500 ? `${surface.slice(0, 500)}...` : surface
}

function extractIdentifiers(expressions: string[], message: string): Entity[] {
  const seen = new Set<string>()
  const scored: Array<{ entity: Entity; score: number }> = []
  const unitExpressions = expressions.filter(expr => looksLikeUnitExpression(expr))
  const valueExpressions = expressions.filter(expr => !unitExpressions.includes(expr))

  for (const expr of expressions) {
    const cleanExpr = stripStringLiterals(expr)
    const ids = cleanExpr.match(/\b([a-zA-Z_$][\w]*(?:\.[a-zA-Z_$][\w]*)*)\b/g) || []
    for (const id of ids) {
      const baseName = id.split('.')[0]
      const lower = baseName.toLowerCase()
      if (baseName.length < 3 || JS_KEYWORDS.has(baseName) || NON_DOMAIN_IDENTIFIERS.has(lower)) continue
      if (seen.has(baseName)) continue
      seen.add(baseName)

      let score = 0
      if (unitExpressions.some(unitExpr => unitExpr.includes(baseName))) score += 100
      if (/unit/i.test(baseName)) score += 80
      if (expr.includes('?') && expr.includes(':')) score += 40
      if (valueExpressions.some(valueExpr => valueExpr.includes(baseName))) score += 35
      if (message.includes(baseName)) score += 10

      scored.push({
        entity: { type: classifyIdentifier(baseName, id), name: baseName, raw: id },
        score,
      })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored.map(item => item.entity)
}

function detectFocus(message: string): QuestionPlan['focus'] {
  const lower = message.toLowerCase()
  if (looksLikeUnitValueMismatchHint(message)) {
    return 'unit-value-mismatch'
  }
  if (/从哪来|来源|哪来的|怎么来的/.test(message)) return 'source-unknown'
  if (/代码层|代码.*问题|先看代码|有没有问题/.test(message)) return 'code-check'
  if (/不对|异常|错|有问题|出问题/.test(message) || lower.includes('wrong')) return 'value-wrong'
  return 'general'
}

function detectIntent(message: string, focus: QuestionPlan['focus']): QuestionPlan['intent'] {
  if (focus !== 'general') return 'investigate'
  if (/为什么|为啥|怎么|排查|检查|看看|分析|不对|异常|错|有问题|出问题/.test(message)) {
    return 'investigate'
  }
  return 'explain'
}

function buildCoreQuestion(
  message: string,
  focus: QuestionPlan['focus'],
  templateExpressions: string[],
): string {
  const unitExpr = templateExpressions.find(expr => looksLikeUnitExpression(expr))
  if (focus === 'unit-value-mismatch') {
    if (unitExpr) return `为什么单位判断 (${normalizeDomainUnitText(unitExpr)}) 和展示数值的量级不一致？`
    return '为什么单位显示和展示数值的量级不一致？'
  }

  if (focus === 'source-unknown') return '这个值的最终来源是什么？'
  if (focus === 'code-check') return '代码层是否存在导致结果不对的问题？'
  if (focus === 'value-wrong') return '为什么结果不对？'

  const questionMatch = message.match(/(?:为什么|为啥|怎么)([^？?。!\n]{1,80})/)
  if (questionMatch) return compact(`为什么${questionMatch[1]}？`)
  const clean = compact(message)
  return clean.length > 80 ? `${clean.slice(0, 80)}...` : clean || '分析当前问题'
}

function buildInformationLayers(
  message: string,
  coreQuestion: string,
  templateExpressions: string[],
): QuestionInfoLayer[] {
  const layers: QuestionInfoLayer[] = [
    {
      type: 'core-question',
      title: '核心问题',
      content: coreQuestion,
    },
  ]

  const symptomParts: string[] = []
  if (/单位/.test(message)) symptomParts.push('用户观察到单位显示不符合预期')
  if (/(小数|十几|几百|几十|大数|大单位)/.test(message)) symptomParts.push('用户观察到数值量级与单位含义不匹配')
  if (symptomParts.length > 0) {
    layers.push({
      type: 'user-symptom',
      title: '用户症状',
      content: symptomParts.join('；'),
    })
  }

  if (templateExpressions.length > 0) {
    layers.push({
      type: 'code-surface',
      title: '代码表层',
      content: templateExpressions.map(expr => `\`${normalizeDomainUnitText(expr)}\``).join(' | '),
    })
  }

  const expectation = buildUnitValueHeuristicExpectations(message)
  if (expectation.length > 0) {
    layers.push({
      type: 'heuristic',
      title: '启发式期望',
      content: expectation.join('；'),
    })
  }

  if (/先看代码|代码层|代码.*问题|有没有问题/.test(message)) {
    layers.push({
      type: 'scope',
      title: '检查范围',
      content: '先检查代码层：单位选择逻辑、展示值来源、是否有转换或映射错误',
    })
  }

  const codeSurface = extractCodeSurface(message)
  if (codeSurface) {
    layers.push({
      type: 'raw-context',
      title: '原始上下文摘录',
      content: normalizeDomainUnitText(codeSurface),
    })
  }

  return layers
}

function buildSubtasks(focus: QuestionPlan['focus'], entities: Entity[]): QuestionSubtask[] {
  const names = entities.map(entity => entity.name)
  if (focus === 'unit-value-mismatch') {
    return [
      {
        id: 'Q1',
        question: '检查单位选择表达式是否可能写反或条件含义不清',
        kind: 'code-check',
        priority: 'primary',
        entities: names.slice(0, 1),
      },
      {
        id: 'Q1.1',
        question: '追踪展示数值的来源和是否经过单位转换',
        kind: 'value-flow',
        priority: 'supporting',
        entities: names.slice(1),
      },
    ]
  }

  return [
    {
      id: 'Q1',
      question: '先看代码层是否能解释核心问题',
      kind: 'code-check',
      priority: 'primary',
      entities: names,
    },
  ]
}

export class QuestionPlanner {
  static plan(message: string): QuestionPlan {
    const cleaned = stripUiMessageMetadata(message)
    const normalized = normalizeDomainUnitText(cleaned)
    const templateExpressions = mergeUnique([
      ...extractTemplateExpressions(normalized),
      ...extractInlineCodeExpressions(normalized),
    ])
    const focus = detectFocus(normalized)
    const entities = extractIdentifiers(templateExpressions, normalized)
    const intent = detectIntent(normalized, focus)
    const coreQuestion = buildCoreQuestion(normalized, focus, templateExpressions)
    const informationLayers = buildInformationLayers(normalized, coreQuestion, templateExpressions)
    const answerMode = /先看代码|代码层|代码.*问题|有没有问题/.test(normalized) ? 'code-first' : 'evidence-first'

    return {
      raw: message,
      coreQuestion,
      intent,
      taskCount: 1,
      focus,
      answerMode,
      entities,
      templateExpressions,
      informationLayers,
      subtasks: buildSubtasks(focus, entities),
      constraints: [
        '回答必须围绕核心问题，不展开无关模板细节。',
        '启发式期望只能作为待验证假设，不能直接当作代码事实。',
        '先看代码层时，优先检查单位选择、值来源、转换函数和展示绑定。',
        '证据不足时说明缺哪一层信息，不要强行生成修复 diff。',
      ],
    }
  }
}

export function renderQuestionPlan(plan: QuestionPlan): string {
  const parts: string[] = []
  parts.push('=====================')
  parts.push('QUESTION PLAN')
  parts.push('=====================')
  parts.push(`CORE QUESTION: ${plan.coreQuestion}`)
  parts.push(`TASKS: ${plan.taskCount} core question; ${plan.subtasks.length} code checks`)
  parts.push(`FOCUS: ${plan.focus}`)
  parts.push(`ANSWER MODE: ${plan.answerMode}`)

  if (plan.entities.length > 0) {
    parts.push(`FOCUS ENTITIES: ${plan.entities.map(entity => `${entity.name}(${entity.type})`).join(', ')}`)
  }

  parts.push('')
  parts.push('INFORMATION LAYERS:')
  for (const layer of plan.informationLayers) {
    parts.push(`- ${layer.title}: ${layer.content}`)
  }

  parts.push('')
  parts.push('SUBTASKS:')
  for (const task of plan.subtasks) {
    const entities = task.entities.length > 0 ? ` [${task.entities.join(', ')}]` : ''
    parts.push(`- ${task.id} (${task.priority}/${task.kind}): ${task.question}${entities}`)
  }

  parts.push('')
  parts.push('GUARDRAILS:')
  for (const constraint of plan.constraints) {
    parts.push(`- ${constraint}`)
  }

  return parts.join('\n')
}
