import type { ProjectStore } from '../../storage/projectStore.js'

/**
 * Symbol Card Builder
 *
 * 从 SQLite 原始数据生成 L3 Summary Card
 * 目标：100~300 tokens，模型默认只读这个
 *
 * 展开策略：
 *   L3 Card ← 默认读这个
 *   L2 References ← "谁引用了它？"
 *   L1 Full Symbol ← "具体哪一行？"
 */

export interface SymbolCard {
  /** 符号名 */
  name: string
  /** 类型 */
  kind: string
  /** 定义位置 */
  definition: string
  /** 引用总数 */
  totalRefs: number
  /** 引用分布在多少个文件 */
  refFiles: number
  /** 消费模块：按目录前缀聚合 */
  consumers: Array<{ module: string; refs: number }>
  /** 是否导出 */
  exported: boolean
  /** 风险等级 */
  risk: 'Low' | 'Medium' | 'High'
  /** 同名定义数量（>1 表示多处定义） */
  definitions: number
  /** 纯文本摘要（直接喂给模型） */
  text: string
}

// ─── 模块聚合 ─────────────────────────────────────────

/**
 * 从文件路径提取模块名
 * 取前两级目录，例如：
 *   src/components/Charts/LineChart.vue → Charts
 *   src/views/Forms/Login.vue → Forms
 *   src/utils/time.js → utils
 */
function extractModule(filePath: string): string {
  const parts = filePath.replace(/\\/g, '/').split('/')
  // 跳过 src/ 或 lib/ 等常见前缀
  const skip = new Set(['src', 'lib', 'app', 'pages', 'packages'])
  let i = 0
  while (i < parts.length - 1 && skip.has(parts[i])) i++
  // 取目录名（不含文件名）
  if (i < parts.length - 1) return parts[i]
  return parts[parts.length - 1].replace(/\.(ts|tsx|js|jsx|vue)$/, '') || 'root'
}

/**
 * 将引用列表按模块聚合，按引用数降序
 */
function groupByModule(refs: Array<{ file_path: string }>): Array<{ module: string; refs: number }> {
  const counts = new Map<string, number>()
  for (const ref of refs) {
    const mod = extractModule(ref.file_path)
    counts.set(mod, (counts.get(mod) || 0) + 1)
  }
  return [...counts.entries()]
    .map(([module, refs]) => ({ module, refs }))
    .sort((a, b) => b.refs - a.refs)
}

// ─── 风险评估 ─────────────────────────────────────────

function computeRisk(totalRefs: number, consumerCount: number): 'Low' | 'Medium' | 'High' {
  if (totalRefs >= 100 || consumerCount >= 5) return 'High'
  if (totalRefs >= 20 || consumerCount >= 3) return 'Medium'
  return 'Low'
}

// ─── Card Builder ─────────────────────────────────────

/**
 * 为指定符号生成 L3 Summary Card
 *
 * @param store ProjectStore 实例
 * @param name 符号名（如 "time", "HttpRequest"）
 * @param kind 可选，限定符号类型
 * @returns SymbolCard 或 null（符号不存在）
 */
export function buildSymbolCard(store: ProjectStore, name: string, kind?: string): SymbolCard | null {
  // 1. 查符号（同名可能有多个定义）
  const symbols = store.findSymbol(name, kind)
  if (!symbols.length) return null

  // 取第一个导出的作为主定义，或第一个
  const primary = symbols.find((s: any) => s.exported) || symbols[0]

  // 2. 聚合所有同名符号的引用
  const allRefs: any[] = []
  const seenRefIds = new Set<number>()
  for (const sym of symbols) {
    const refs: any[] = store.findReferences(sym.id)
    for (const ref of refs) {
      if (!seenRefIds.has(ref.id)) {
        seenRefIds.add(ref.id)
        allRefs.push(ref)
      }
    }
  }

  const refFiles = new Set(allRefs.map((r: any) => r.file_path)).size

  // 3. 按模块聚合
  const consumers = groupByModule(allRefs)

  // 4. 风险评估
  const risk = computeRisk(allRefs.length, consumers.length)

  // 5. 生成纯文本摘要
  const text = buildCardText({
    name: primary.name,
    kind: primary.kind,
    definition: `${primary.file_path}:${primary.line}`,
    totalRefs: allRefs.length,
    refFiles,
    consumers,
    exported: !!primary.exported,
    risk,
    definitions: symbols.length,
  })

  return {
    name: primary.name,
    kind: primary.kind,
    definition: `${primary.file_path}:${primary.line}`,
    totalRefs: allRefs.length,
    refFiles,
    consumers,
    exported: !!primary.exported,
    risk,
    definitions: symbols.length,
    text,
  }
}

// ─── 纯文本生成 ───────────────────────────────────────

/**
 * 生成 ≤300 token 的纯文本卡片
 * 格式紧凑，模型直接读这个
 */
function buildCardText(card: Omit<SymbolCard, 'text'>): string {
  const lines: string[] = []

  lines.push(`${card.name} [${card.kind}]`)
  lines.push(`Definition: ${card.definition}`)

  // 多定义提示
  if (card.definitions > 1) {
    lines.push(`Note: ${card.definitions} definitions across project`)
  }

  lines.push(`Refs: ${card.totalRefs} across ${card.refFiles} files`)

  if (card.consumers.length > 0) {
    const top = card.consumers.slice(0, 5)
    const parts = top.map(c => `${c.module}(${c.refs})`)
    lines.push(`Consumers: ${parts.join(', ')}`)
  }

  lines.push(`Exported: ${card.exported ? 'yes' : 'no'}`)
  lines.push(`Risk: ${card.risk}`)

  return lines.join('\n')
}

// ─── 批量构建 ─────────────────────────────────────────

/**
 * 为多个符号批量生成卡片
 * 用于 Agent 查询时一次性获取多个符号的摘要
 */
export function buildCardsBatch(
  store: ProjectStore,
  names: string[],
): SymbolCard[] {
  const cards: SymbolCard[] = []
  for (const name of names) {
    const card = buildSymbolCard(store, name)
    if (card) cards.push(card)
  }
  return cards
}
