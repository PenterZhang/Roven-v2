import { loadConfig } from '../../../config.js'
import { decideStaticSearch } from './searchDecision.js'

export interface WebSearchRequest {
  requested: boolean
  query: string
  reason?: string
}

export interface WebSearchResult {
  id: string
  title: string
  url: string
  content: string
  score?: number
  publishedDate?: string
  searchQuery?: string
  sectionLabel?: string
}

export interface WebSearchBundle {
  provider: 'tavily'
  query: string
  answer?: string
  results: WebSearchResult[]
  meta?: {
    topic?: 'general' | 'news' | 'finance'
    dateConstraint?: string
    dateFilter?: {
      mode: 'exact' | 'recent'
      startDate: string
      endDate: string
    }
    sectioned?: boolean
    queries?: string[]
    querySections?: Array<{ query: string; label: string }>
    requestedEachCount?: number
  }
}

export interface WebSearchOptions {
  maxResults?: number
  searchDepth?: 'basic' | 'advanced'
  topic?: 'general' | 'news' | 'finance'
  timeRange?: 'day' | 'week' | 'month' | 'year' | 'd' | 'w' | 'm' | 'y'
  startDate?: string
  endDate?: string
  currentDate?: string
}

interface DateConstraint {
  date: string
  label: string
}

interface DateFilter {
  mode: 'exact' | 'recent'
  startDate: string
  endDate: string
  targetDate?: string
}

interface SearchPlan {
  queries: string[]
  querySections: Array<{ query: string; label: string }>
  maxResults: number
  perRequestMax: number
  sectioned: boolean
  requestedEachCount?: number
}

const TAVILY_MAX_RESULTS_PER_REQUEST = 20
const DEFAULT_EVIDENCE_RESULT_LIMIT = 10
const NEWS_EVIDENCE_SNIPPET_CHARS = 280
const GENERAL_EVIDENCE_SNIPPET_CHARS = 360
const MAX_SOURCE_URL_CHARS = 2048
const TRACKING_QUERY_KEYS = [
  'spm',
  'ref',
  'from',
  'source',
  'fbclid',
  'gclid',
  'mc_cid',
  'mc_eid',
  'oid',
  'vt',
]

export function detectWebSearchRequest(message: string): WebSearchRequest {
  const decision = decideStaticSearch({ message, mode: 'off' })
  if (decision.decision === 'search') {
    return {
      requested: true,
      query: decision.query,
      reason: decision.reason,
    }
  }

  return { requested: false, query: decision.query }
}

function truncate(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1)}…`
}

function getHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return 'unknown'
  }
}

function formatDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

function addDays(dateText: string, days: number): string {
  const [year, month, day] = dateText.split('-').map(Number)
  const date = new Date(year, month - 1, day)
  date.setDate(date.getDate() + days)
  return formatDate(date)
}

function normalizePublishedDate(value: string | undefined): string | null {
  if (!value) return null
  const direct = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (direct) return `${direct[1]}-${direct[2]}-${direct[3]}`
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return null
  return formatDate(parsed)
}

function detectDateConstraint(query: string, currentDate = formatDate(new Date())): DateConstraint | null {
  const text = query.trim()
  const current = new Date(`${currentDate}T00:00:00`)
  if (/今天|今日/.test(text)) return { date: currentDate, label: '今天' }
  if (/昨天|昨日/.test(text)) return { date: addDays(currentDate, -1), label: '昨天' }
  if (/明天|明日/.test(text)) return { date: addDays(currentDate, 1), label: '明天' }

  const iso = text.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日|号)?/)
  if (iso) {
    return {
      date: `${iso[1]}-${String(Number(iso[2])).padStart(2, '0')}-${String(Number(iso[3])).padStart(2, '0')}`,
      label: iso[0],
    }
  }

  const monthDay = text.match(/(\d{1,2})月(\d{1,2})(?:日|号)?/)
  if (monthDay) {
    return {
      date: `${current.getFullYear()}-${String(Number(monthDay[1])).padStart(2, '0')}-${String(Number(monthDay[2])).padStart(2, '0')}`,
      label: monthDay[0],
    }
  }

  return null
}

function buildDateFilter(input: {
  topic: WebSearchOptions['topic']
  dateConstraint: DateConstraint | null
  currentDate: string
  startDate?: string
  endDate?: string
}): DateFilter | null {
  if (input.startDate && input.endDate) {
    return {
      mode: input.dateConstraint ? 'exact' : 'recent',
      startDate: input.startDate,
      endDate: input.endDate,
      targetDate: input.dateConstraint?.date,
    }
  }

  if (input.dateConstraint) {
    return {
      mode: 'exact',
      startDate: input.dateConstraint.date,
      endDate: addDays(input.dateConstraint.date, 1),
      targetDate: input.dateConstraint.date,
    }
  }

  if (input.topic === 'news') {
    return {
      mode: 'recent',
      startDate: addDays(input.currentDate, -2),
      endDate: addDays(input.currentDate, 1),
    }
  }

  return null
}

function matchesDateFilter(result: WebSearchResult, filter: DateFilter | null): boolean {
  if (!filter) return true
  const published = normalizePublishedDate(result.publishedDate)
  if (!published) return false
  if (filter.mode === 'exact') return published === filter.targetDate
  return published >= filter.startDate && published < filter.endDate
}

function shouldUseNewsTopic(query: string, dateConstraint: DateConstraint | null): boolean {
  return Boolean(dateConstraint) || /新闻|资讯|国际|全球|世界|AI圈|科技圈|金融圈|财经|股市|市场|news|top stories|latest/i.test(query)
}

function detectRequestedEachCount(query: string): number | null {
  const match = query.match(/各\s*(\d{1,2})\s*条/)
  if (!match) return null
  return Math.max(1, Math.min(20, Number(match[1])))
}

function detectNewsSectionQueries(query: string, dateConstraint: DateConstraint | null): Array<{ query: string; label: string }> {
  const date = dateConstraint?.date ?? formatDate(new Date())
  const queries: Array<{ query: string; label: string }> = []
  if (/AI圈|人工智能|大模型|\bAI\b/i.test(query)) {
    queries.push({ label: 'AI圈', query: `AI 人工智能 大模型 最新新闻 ${date}` })
  }
  if (/科技圈|科技|芯片|互联网|太空|软件|硬件/i.test(query)) {
    queries.push({ label: '科技圈', query: `科技 科技公司 芯片 互联网 最新新闻 ${date}` })
  }
  if (/金融圈|金融|财经|股市|市场|美联储|经济/i.test(query)) {
    queries.push({ label: '金融圈', query: `金融 财经 股市 市场 最新新闻 ${date}` })
  }
  const seen = new Set<string>()
  return queries.filter(item => {
    if (seen.has(item.query)) return false
    seen.add(item.query)
    return true
  })
}

function buildSearchPlan(query: string, dateConstraint: DateConstraint | null, targetResults: number, topic: WebSearchOptions['topic']): SearchPlan {
  if (topic === 'news') {
    const querySections = detectNewsSectionQueries(query, dateConstraint)
    const eachCount = detectRequestedEachCount(query)
    if (querySections.length >= 2 && eachCount) {
      const perRequestMax = Math.min(TAVILY_MAX_RESULTS_PER_REQUEST, Math.max(5, eachCount * 2))
      return {
        queries: querySections.map(item => item.query),
        querySections,
        maxResults: querySections.length * perRequestMax,
        perRequestMax,
        sectioned: true,
        requestedEachCount: eachCount,
      }
    }
  }

  if (targetResults <= TAVILY_MAX_RESULTS_PER_REQUEST || topic !== 'news') {
    return {
      queries: [query],
      querySections: [],
      maxResults: targetResults,
      perRequestMax: Math.min(TAVILY_MAX_RESULTS_PER_REQUEST, targetResults),
      sectioned: false,
    }
  }

  const date = dateConstraint?.date ?? formatDate(new Date())
  const fallbackQueries = [
    query,
    `international news top stories ${date}`,
    `world news latest ${date}`,
  ]
  const queries: string[] = []
  for (const item of fallbackQueries) {
    if (!queries.includes(item)) queries.push(item)
  }
  return {
    queries,
    querySections: [],
    maxResults: targetResults,
    perRequestMax: Math.min(TAVILY_MAX_RESULTS_PER_REQUEST, Math.max(5, Math.ceil(targetResults / queries.length))),
    sectioned: false,
  }
}

function selectEvidenceResults(bundle: WebSearchBundle): WebSearchResult[] {
  const requestedEachCount = bundle.meta?.requestedEachCount
  const sectionQueries = bundle.meta?.queries ?? []

  if (bundle.meta?.sectioned && requestedEachCount && sectionQueries.length > 0) {
    const selected: WebSearchResult[] = []
    for (const query of sectionQueries) {
      selected.push(
        ...bundle.results
          .filter(result => result.searchQuery === query)
          .slice(0, requestedEachCount),
      )
    }
    return selected
  }

  return bundle.results.slice(0, DEFAULT_EVIDENCE_RESULT_LIMIT)
}

export function countWebSearchEvidenceResults(bundle: WebSearchBundle): number {
  return selectEvidenceResults(bundle).length
}

function normalizeUrl(url: string): string {
  const raw = url.trim()
  if (!raw) return ''
  if (raw.length > MAX_SOURCE_URL_CHARS) return raw.slice(0, MAX_SOURCE_URL_CHARS)

  try {
    const parsed = new URL(raw)
    parsed.hash = ''
    for (const key of TRACKING_QUERY_KEYS) {
      parsed.searchParams.delete(key)
    }
    for (let index = 0; index < 10; index += 1) {
      parsed.searchParams.delete(`utm_${index}`)
    }
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id']) {
      parsed.searchParams.delete(key)
    }
    return parsed.toString().replace(/\/$/, '').slice(0, MAX_SOURCE_URL_CHARS)
  } catch {
    return raw.slice(0, MAX_SOURCE_URL_CHARS)
  }
}

function normalizeTitleKey(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim()
}

function isDuplicateResult(result: WebSearchResult, seenUrls: Set<string>, seenTitles: Set<string>): boolean {
  const urlKey = normalizeUrl(result.url)
  if (urlKey && seenUrls.has(urlKey)) return true

  const titleKey = normalizeTitleKey(result.title)
  if (titleKey.length >= 10 && seenTitles.has(titleKey)) return true

  if (urlKey) seenUrls.add(urlKey)
  if (titleKey.length >= 10) seenTitles.add(titleKey)
  return false
}

function assignResultIds(results: WebSearchResult[]): WebSearchResult[] {
  return results.map((result, index) => ({ ...result, id: `W${index + 1}` }))
}

function dedupeFlatResults(results: WebSearchResult[], maxResults: number, dateFilter: DateFilter | null): WebSearchResult[] {
  const deduped: WebSearchResult[] = []
  const seenUrls = new Set<string>()
  const seenTitles = new Set<string>()
  for (const result of results) {
    if (!matchesDateFilter(result, dateFilter)) continue
    if (isDuplicateResult(result, seenUrls, seenTitles)) continue
    deduped.push(result)
    if (deduped.length >= maxResults) break
  }
  return assignResultIds(deduped)
}

function allocateSectionedResults(results: WebSearchResult[], plan: SearchPlan, dateFilter: DateFilter | null): WebSearchResult[] {
  const quota = plan.requestedEachCount
  if (!quota) return dedupeFlatResults(results, plan.maxResults, dateFilter)

  const allocated: WebSearchResult[] = []
  const seenUrls = new Set<string>()
  const seenTitles = new Set<string>()

  for (const section of plan.querySections) {
    let usedInSection = 0
    const candidates = results.filter(result => result.searchQuery === section.query)
    for (const candidate of candidates) {
      if (!matchesDateFilter(candidate, dateFilter)) continue
      if (isDuplicateResult(candidate, seenUrls, seenTitles)) continue
      allocated.push(candidate)
      usedInSection += 1
      if (usedInSection >= quota) break
    }
  }

  return assignResultIds(allocated)
}

export function renderWebSearchEvidence(bundle: WebSearchBundle): string {
  const evidenceResults = selectEvidenceResults(bundle)
  const snippetChars = bundle.meta?.topic === 'news' ? NEWS_EVIDENCE_SNIPPET_CHARS : GENERAL_EVIDENCE_SNIPPET_CHARS
  const lines: string[] = [
    'WEB SEARCH EVIDENCE:',
    `Query: ${bundle.query}`,
    `Injected results: ${evidenceResults.length}/${bundle.results.length}`,
    '',
    'Rules:',
    '- Use the web results below as external evidence for this turn; do not rely on memory for current facts.',
    '- Only use facts explicitly stated in the result title or snippet. Do not infer missing dates, names, numbers, winners, casualties, or causal details.',
    '- Cite sourced claims inline with bracketed source markers like [W1], [W2]. Never write bare markers like W1.',
    '- Do not append a separate "来源" or "Sources" section.',
    '- If the results are insufficient, say what is still missing.',
    '- For news digests, use the sections requested by the user when possible.',
    '- For sectioned news, only use results listed under that exact section. Do not move a result from one section to another.',
    '- For each news item use this structure: 标题, 摘要, 原文地址. The 原文地址 must be the exact URL from the result.',
    '- Use each source result at most once. Do not create two news items from the same [W] marker or URL.',
    '- If one result mentions several unrelated events, summarize it as one item matching its title; do not split it into several items.',
  ]

  if (evidenceResults.length === 0) {
    lines.push('', 'Results:')
    lines.push('(no results)')
  } else if (bundle.meta?.sectioned && bundle.meta.querySections?.length) {
    lines.push('', 'Results by requested section:')
    for (const section of bundle.meta.querySections) {
      const sectionResults = evidenceResults.filter(result => result.searchQuery === section.query)
      lines.push('', `${section.label}:`)
      if (sectionResults.length === 0) {
        lines.push('(no results)')
        continue
      }
      sectionResults.forEach((result, index) => {
        renderResult(lines, result, index, snippetChars)
      })
    }
  } else {
    lines.push('', 'Results:')
    evidenceResults.forEach((result, index) => {
      renderResult(lines, result, index, snippetChars)
    })
  }

  return lines.join('\n').trim()
}

function renderResult(lines: string[], result: WebSearchResult, index: number, snippetChars: number): void {
  const sourceId = result.id || `W${index + 1}`
  lines.push(
    `[${sourceId}] ${result.title}`,
    `Domain: ${getHostname(result.url)}`,
    `URL: ${result.url}`,
    `Snippet: ${truncate(result.content, snippetChars)}`,
  )
  if (result.publishedDate) lines.push(`Published: ${result.publishedDate}`)
  if (result.sectionLabel) lines.push(`Section: ${result.sectionLabel}`)
  lines.push('')
}

function cleanSourceUrl(url: string): string {
  try {
    return normalizeUrl(url)
  } catch {
    return url.trim()
  }
}

function sectionLabelBySearchQuery(querySections: Array<{ query: string; label: string }>, searchQuery: string): string | undefined {
  return querySections.find(item => item.query === searchQuery)?.label
}

export class TavilySearchRuntime {
  getApiKey(): string {
    return loadConfig().tavily?.apiKey?.trim() ?? ''
  }

  isConfigured(): boolean {
    return Boolean(this.getApiKey())
  }

  async search(query: string, options: WebSearchOptions = {}): Promise<WebSearchBundle> {
    const apiKey = this.getApiKey()
    if (!apiKey) {
      throw new Error('Tavily API Key 未配置，请先在 设置 → 联网搜索 中填写并检测。')
    }

    const requestedMax = Math.max(1, options.maxResults ?? 5)
    const currentDate = options.currentDate ?? formatDate(new Date())
    const dateConstraint = detectDateConstraint(query, currentDate)
    const topic = options.topic ?? (shouldUseNewsTopic(query, dateConstraint) ? 'news' : 'general')
    const plan = buildSearchPlan(query, dateConstraint, requestedMax, topic)
    const dateFilter = buildDateFilter({
      topic,
      dateConstraint,
      currentDate,
      startDate: options.startDate,
      endDate: options.endDate,
    })
    const startedAt = Date.now()
    const requestBodies = plan.queries.map(searchQuery => {
      const body: Record<string, unknown> = {
        query: searchQuery,
        search_depth: options.searchDepth ?? 'basic',
        max_results: plan.perRequestMax,
        topic,
        include_answer: true,
        include_raw_content: false,
      }
      if (dateFilter) {
        body.start_date = dateFilter.startDate
        body.end_date = dateFilter.endDate
      } else if (options.timeRange) {
        body.time_range = options.timeRange
      }
      return body
    })

    const settled = await Promise.all(requestBodies.map(body => this.postSearch(apiKey, body)))
    const candidateResults: WebSearchResult[] = []
    let answer: string | undefined

    for (const data of settled) {
      const searchQuery = String(data.__query ?? '')
      if (!answer && typeof data.answer === 'string') answer = data.answer
      const apiResults = Array.isArray(data.results) ? data.results.slice(0, plan.perRequestMax) : []
      for (const item of apiResults) {
        const result: WebSearchResult = {
          id: '',
          title: String(item.title ?? item.url ?? 'Result'),
          url: cleanSourceUrl(String(item.url ?? '')),
          content: truncate(String(item.content ?? item.snippet ?? ''), GENERAL_EVIDENCE_SNIPPET_CHARS),
          score: typeof item.score === 'number' ? item.score : undefined,
          publishedDate: typeof item.published_date === 'string' ? item.published_date : undefined,
          searchQuery,
          sectionLabel: sectionLabelBySearchQuery(plan.querySections, searchQuery),
        }
        if (!result.url && !result.content) continue
        candidateResults.push(result)
      }
    }

    const eligibleCount = candidateResults.filter(result => matchesDateFilter(result, dateFilter)).length
    const finalResults = plan.sectioned
      ? allocateSectionedResults(candidateResults, plan, dateFilter)
      : dedupeFlatResults(candidateResults, plan.maxResults, dateFilter)

    const dateLabel = dateFilter
      ? `${dateFilter.mode}:${dateFilter.startDate}..${dateFilter.endDate}`
      : 'none'
    process.stdout.write(`[TavilySearchRuntime] merged queries=${plan.queries.length}, raw=${candidateResults.length}, eligible=${eligibleCount}, selected=${finalResults.length}, topic=${topic}, date=${dateLabel}, sectioned=${plan.sectioned ? 'yes' : 'no'}, elapsed=${Date.now() - startedAt}ms\n`)

    return {
      provider: 'tavily',
      query,
      answer,
      results: finalResults,
      meta: {
        topic,
        dateConstraint: dateConstraint?.date,
        dateFilter: dateFilter
          ? {
            mode: dateFilter.mode,
            startDate: dateFilter.startDate,
            endDate: dateFilter.endDate,
          }
          : undefined,
        sectioned: plan.sectioned,
        queries: plan.queries,
        querySections: plan.querySections,
        requestedEachCount: plan.requestedEachCount,
      },
    }
  }

  private async postSearch(apiKey: string, body: Record<string, unknown>): Promise<any> {
    const startedAt = Date.now()
    process.stdout.write(`[TavilySearchRuntime] POST /search query="${String(body.query ?? '')}" max_results=${String(body.max_results ?? '')}\n`)
    const first = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })

    if (first.ok) {
      const data = await first.json()
      process.stdout.write(`[TavilySearchRuntime] OK query="${String(body.query ?? '')}" elapsed=${Date.now() - startedAt}ms\n`)
      return { ...data, __query: body.query }
    }

    // 兼容旧版 Tavily SDK/示例中的 api_key body 格式。
    if (first.status === 400 || first.status === 401 || first.status === 403) {
      const fallback = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, api_key: apiKey }),
        signal: AbortSignal.timeout(15000),
      })
      if (fallback.ok) {
        const data = await fallback.json()
        process.stdout.write(`[TavilySearchRuntime] OK fallback query="${String(body.query ?? '')}" elapsed=${Date.now() - startedAt}ms\n`)
        return { ...data, __query: body.query }
      }

      const fallbackText = await fallback.text().catch(() => '')
      throw new Error(`Tavily 返回 ${fallback.status}: ${fallbackText.slice(0, 200) || fallback.statusText}`)
    }

    const text = await first.text().catch(() => '')
    throw new Error(`Tavily 返回 ${first.status}: ${text.slice(0, 200) || first.statusText}`)
  }
}
