export type WebSearchMode = 'off' | 'force' | 'auto'

export type SearchDecisionReason =
  | 'explicit-user-request'
  | 'force-button'
  | 'auto-evidence-router'
  | 'auto-router-failed'
  | 'not-needed'

export interface SearchDecisionInput {
  message: string
  mode?: WebSearchMode
}

export interface SearchDecision {
  decision: 'skip' | 'search'
  query: string
  reason: SearchDecisionReason
  confidence: number
}

const SEARCH_PREFIX_PATTERNS = [
  /^\/search\s+/i,
  /^@web\s+/i,
  /^联网搜(?:索)?(?:一下)?[:：]?\s*/i,
  /^联网搜索[:：]?\s*/i,
  /^联网搜[:：]?\s*/i,
  /^网上搜索[:：]?\s*/i,
  /^网络搜索[:：]?\s*/i,
  /^搜一下[:：]?\s*/i,
  /^搜索一下[:：]?\s*/i,
  /^查一下[:：]?\s*/i,
  /^帮我搜(?:一下)?[:：]?\s*/i,
]

export function stripUiMetadata(text: string): string {
  return text
    .split('\n')
    .filter(line => !line.trim().startsWith('📁 项目：') && !line.trim().startsWith('📎 附件：'))
    .join('\n')
    .trim()
}

export function extractExplicitSearchQuery(message: string): string | null {
  const text = stripUiMetadata(message)
  for (const pattern of SEARCH_PREFIX_PATTERNS) {
    if (pattern.test(text)) {
      return text.replace(pattern, '').trim() || text
    }
  }
  return null
}

export function decideStaticSearch(input: SearchDecisionInput): SearchDecision {
  const mode = input.mode ?? 'off'
  const query = stripUiMetadata(input.message)
  const explicitQuery = extractExplicitSearchQuery(input.message)

  if (explicitQuery) {
    return {
      decision: 'search',
      query: explicitQuery,
      reason: 'explicit-user-request',
      confidence: 1,
    }
  }

  if (mode === 'force') {
    return {
      decision: 'search',
      query,
      reason: 'force-button',
      confidence: 1,
    }
  }

  return {
    decision: 'skip',
    query,
    reason: 'not-needed',
    confidence: 1,
  }
}
