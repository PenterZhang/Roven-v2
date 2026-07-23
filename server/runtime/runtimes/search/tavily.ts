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
}

export interface WebSearchBundle {
  provider: 'tavily'
  query: string
  answer?: string
  results: WebSearchResult[]
  relatedResults?: WebSearchResult[]
  rejectedResults?: WebSearchResult[]
}

export interface WebSearchOptions {
  maxResults?: number
  searchDepth?: 'basic' | 'advanced'
}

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

export function renderWebSearchEvidence(bundle: WebSearchBundle): string {
  const lines: string[] = [
    'WEB SEARCH EVIDENCE:',
    `Query: ${bundle.query}`,
    '',
    'Rules:',
    '- Use the web results below as external evidence for this turn; do not rely on memory for current facts.',
    '- Cite sourced claims inline with source markers like [W1], [W2].',
    '- Do not append a separate "来源" or "Sources" section.',
    '- If the results are insufficient, say what is still missing.',
  ]

  lines.push('', 'Primary results:')
  if (bundle.results.length === 0) {
    lines.push('(no results)')
  }
  bundle.results.forEach((result, index) => {
    lines.push(
      `[W${index + 1}] ${result.title}`,
      `Domain: ${getHostname(result.url)}`,
      `URL: ${result.url}`,
      `Snippet: ${truncate(result.content, 700)}`,
    )
    if (result.publishedDate) lines.push(`Published: ${result.publishedDate}`)
    lines.push('')
  })

  if (bundle.relatedResults && bundle.relatedResults.length > 0) {
    lines.push(
      'Related results were withheld from primary evidence.',
    )
  }

  return lines.join('\n').trim()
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

    const body = {
      query,
      search_depth: options.searchDepth ?? 'basic',
      max_results: options.maxResults ?? 5,
      include_answer: true,
      include_raw_content: false,
    }

    const data = await this.postSearch(apiKey, body)
    const results = Array.isArray(data.results) ? data.results : []

    return {
      provider: 'tavily',
      query,
      answer: typeof data.answer === 'string' ? data.answer : undefined,
      results: results.map((item: any, index: number) => ({
        id: `W${index + 1}`,
        title: String(item.title ?? item.url ?? `Result ${index + 1}`),
        url: String(item.url ?? ''),
        content: String(item.content ?? item.snippet ?? ''),
        score: typeof item.score === 'number' ? item.score : undefined,
        publishedDate: typeof item.published_date === 'string' ? item.published_date : undefined,
      })).filter((item: WebSearchResult) => item.url || item.content),
    }
  }

  private async postSearch(apiKey: string, body: Record<string, unknown>): Promise<any> {
    const first = await fetch('https://api.tavily.com/search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })

    if (first.ok) return first.json()

    // 兼容旧版 Tavily SDK/示例中的 api_key body 格式。
    if (first.status === 400 || first.status === 401 || first.status === 403) {
      const fallback = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, api_key: apiKey }),
        signal: AbortSignal.timeout(15000),
      })
      if (fallback.ok) return fallback.json()

      const fallbackText = await fallback.text().catch(() => '')
      throw new Error(`Tavily 返回 ${fallback.status}: ${fallbackText.slice(0, 200) || fallback.statusText}`)
    }

    const text = await first.text().catch(() => '')
    throw new Error(`Tavily 返回 ${first.status}: ${text.slice(0, 200) || first.statusText}`)
  }
}
