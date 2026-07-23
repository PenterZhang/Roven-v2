import type { WebSearchBundle, WebSearchResult } from './tavily.js'

export type WebEvidenceTier = 'primary' | 'related' | 'rejected'

export interface WebEvidenceFilterItem {
  id: string
  tier: WebEvidenceTier
  reason: string
}

export interface WebEvidenceFilterDecision {
  items: WebEvidenceFilterItem[]
}

export interface FilteredWebSearchBundle extends WebSearchBundle {
  relatedResults?: WebSearchResult[]
  rejectedResults?: WebSearchResult[]
}

export interface WebEvidenceFilterMessage {
  role: 'system' | 'user'
  content: string
}

export type WebEvidenceFilterLLMCall = (messages: WebEvidenceFilterMessage[]) => Promise<string>

function truncate(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean.length <= maxChars) return clean
  return `${clean.slice(0, maxChars - 1)}…`
}

export function buildWebEvidenceFilterMessages(bundle: WebSearchBundle): WebEvidenceFilterMessage[] {
  const payload = {
    query: bundle.query,
    results: bundle.results.map(result => ({
      id: result.id,
      title: result.title,
      url: result.url,
      content: truncate(result.content, 360),
      publishedDate: result.publishedDate ?? null,
    })),
  }

  return [
    {
      role: 'system',
      content: [
        'You are a web evidence filter. Do not answer the user.',
        'Classify each search result by whether it directly answers the query.',
        'primary: directly answers the query and can support the main answer.',
        'related: background context only; it must not support the main conclusion.',
        'rejected: off-topic, weakly related, speculative without direct support, or likely misleading.',
        'Do not use fixed domain/topic keywords. Judge only query-result relevance and evidential support.',
        'Output strict JSON only: {"items":[{"id":"W1","tier":"primary|related|rejected","reason":"short reason"}]}',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ]
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Local models may wrap JSON with prose.
  }

  const match = trimmed.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0])
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    return null
  }
  return null
}

function normalizeTier(value: unknown): WebEvidenceTier {
  return value === 'related' || value === 'rejected' ? value : 'primary'
}

export function parseWebEvidenceFilterDecision(raw: string): WebEvidenceFilterDecision {
  const parsed = extractJsonObject(raw)
  if (!parsed || !Array.isArray(parsed.items)) return { items: [] }

  return {
    items: parsed.items
      .map((item: any): WebEvidenceFilterItem | null => {
        if (!item || typeof item.id !== 'string') return null
        return {
          id: item.id,
          tier: normalizeTier(item.tier),
          reason: typeof item.reason === 'string' ? item.reason.slice(0, 160) : '',
        }
      })
      .filter((item): item is WebEvidenceFilterItem => Boolean(item)),
  }
}

export function applyWebEvidenceFilter(bundle: WebSearchBundle, decision: WebEvidenceFilterDecision): FilteredWebSearchBundle {
  if (decision.items.length === 0) return bundle

  const tiers = new Map(decision.items.map(item => [item.id, item.tier]))
  const primary: WebSearchResult[] = []
  const related: WebSearchResult[] = []
  const rejected: WebSearchResult[] = []

  for (const result of bundle.results) {
    const tier = tiers.get(result.id) ?? 'primary'
    if (tier === 'primary') primary.push(result)
    else if (tier === 'related') related.push(result)
    else rejected.push(result)
  }

  return {
    ...bundle,
    answer: undefined,
    results: primary,
    relatedResults: related,
    rejectedResults: rejected,
  }
}

export class WebEvidenceFilter {
  constructor(private readonly callLLM: WebEvidenceFilterLLMCall) {}

  async filter(bundle: WebSearchBundle): Promise<FilteredWebSearchBundle> {
    const raw = await this.callLLM(buildWebEvidenceFilterMessages(bundle))
    return applyWebEvidenceFilter(bundle, parseWebEvidenceFilterDecision(raw))
  }
}
