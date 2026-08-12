import { Router } from 'express'
import Database from 'better-sqlite3'
import appDb from '../db.js'
import { MessageRuntime, type RuntimeMessage } from '../runtime/runtimes/message/index.js'
import type { MatchedRuntimeMessage } from '../runtime/runtimes/message/types.js'
import { loadConfig, saveConfig, type ActiveModel, type RovenConfig } from '../config.js'
import { sendIMessage } from '../runtime/runtimes/message/imessageSender.js'
import { buildTerminalIdentity, IMessageTerminalSessionManager } from '../runtime/runtimes/message/imessageTerminal/index.js'
import { countWebSearchEvidenceResults, renderWebSearchEvidence, TavilySearchRuntime, type WebSearchOptions } from '../runtime/runtimes/search/tavily.js'
import { EvidenceNeedRouter } from '../runtime/runtimes/search/evidenceNeedRouter.js'
import { decideStaticSearch, type SearchDecision, type WebSearchMode } from '../runtime/runtimes/search/searchDecision.js'

const router = Router()
const runtime = new MessageRuntime()
const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'
const DRAFT_TIMEOUT_MS = 120000
const IMESSAGE_SEARCH_ROUTER_TIMEOUT_MS = 8000
const pendingModelSelections = new Map<string, ModelOption[]>()
const searchRuntime = new TavilySearchRuntime()
const terminalRuntime = new IMessageTerminalSessionManager(async chunk => {
  const handle = chunk.handle
  if (!handle) {
    process.stdout.write(`[iMessageTerminal] no handle for key=${chunk.key}\n`)
    return
  }
  persistIMessageConversationMessage({
    conversationKey: chunk.conversationKey || chunk.label || handle,
    role: 'assistant',
    content: chunk.text,
    prefix: 'imsg-terminal-out',
  })
  const registry = runtime.recordSentMessage({ handle, text: chunk.text })
  try {
    await sendIMessage({ handle, text: chunk.text })
    runtime.reconcileSentEchoes()
  } catch (err) {
    runtime.expireSentRegistryEntry(registry.id)
    process.stdout.write(`[iMessageTerminal] send failed key=${chunk.key}: ${(err as any)?.message ?? 'unknown error'}\n`)
  }
})

interface DraftBody {
  text?: string
  contact?: string | null
  recent?: Array<{ role?: string; content?: string }>
  webSearchMode?: WebSearchMode
  searchQuery?: string
}

interface SendBody {
  text?: string
  contactName?: string | null
  handle?: string | null
}

interface AutoReplyResult {
  messageId: number
  sourceRowId: number
  contactName?: string
  handle: string | null
  text: string
  success: boolean
  transport?: string
  sendResult?: unknown
  error?: string
}

interface ModelOption {
  source: ActiveModel['source']
  ref: string
  label: string
  modelName: string
  provider?: string
  tokens: Set<string>
  compact: string
}

type ReplyModelTarget =
  | { kind: 'ollama'; model: string; host: string }
  | { kind: 'openai'; model: string; baseUrl: string; apiKey: string; endpoint: string }

interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

interface ScheduledTaskRow {
  id: number
  contactName: string | null
  handle: string
  prompt: string
  scheduleType: 'daily'
  timeOfDay: string
  enabled: number
  lastRunAt: string | null
  nextRunAt: string
  lastError: string | null
  createdAt: string
  updatedAt: string
}

interface WebSearchEvidenceContext {
  prompt: string
  citationUrls: Record<string, string>
}

const runningScheduledTaskIds = new Set<number>()
let scheduledTaskTimer: ReturnType<typeof setInterval> | null = null

function normalizeBaseUrl(url: string): string {
  return url
    .replace(/\/chat\/completions\/?$/i, '')
    .replace(/\/+$/, '')
}

function encodeIMessageHandle(handle: string): string {
  const normalized = handle.trim() || 'unknown'
  return Buffer.from(normalized, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function imessageConversationId(handle: string): string {
  return `imessage-${encodeIMessageHandle(handle)}`
}

function persistIMessageConversationMessage(input: {
  conversationKey: string
  role: 'user' | 'assistant'
  content: string
  prefix: string
}): void {
  const conversationKey = input.conversationKey.trim() || '未知联系人'
  const conversationId = imessageConversationId(conversationKey)
  const title = `iMessage · ${conversationKey}`
  const messageId = `${input.prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`

  appDb.prepare(`
    INSERT OR IGNORE INTO conversations (id, title)
    VALUES (?, ?)
  `).run(conversationId, title)

  appDb.prepare(`
    INSERT OR IGNORE INTO messages (id, conversation_id, role, content)
    VALUES (?, ?, ?, ?)
  `).run(messageId, conversationId, input.role, input.content)

  appDb.prepare(`
    UPDATE conversations
    SET updated_at = datetime('now', 'localtime')
    WHERE id = ?
  `).run(conversationId)
}

function buildDraftMessages(input: {
  text: string
  contact?: string | null
  recent?: Array<{ role?: string; content?: string }>
  modelName?: string
  modelProvider?: string
  webSearchEvidence?: string
}): LLMMessage[] {
  const recentLines = (input.recent ?? [])
    .slice(-6)
    .map(item => {
      const role = item.role === 'me' ? '我' : '对方'
      return `${role}: ${(item.content ?? '').trim()}`
    })
    .filter(line => line.trim().length > 3)

  const context = recentLines.length > 0
    ? `最近上下文：\n${recentLines.join('\n')}\n\n`
    : ''

  const messages = [
    {
      role: 'system',
      content: [
        `你是 Roven，一个由当前模型 ${input.modelName || '未知模型'} 驱动的个人 AI 助手。`,
        input.modelProvider ? `当前模型来源：${input.modelProvider}。` : '',
        '你正在通过 iMessage 和联系人自然对话。',
        '只生成一条可以直接发送的中文回复。',
        '不要输出思考过程，只输出最终短信文本。',
        '不要解释，不要加标题，不要使用 Markdown，不要编造用户没有提供的信息。',
        input.webSearchEvidence ? '已经提供联网搜索证据时，基于证据回答；不要说你无法获取实时信息。只使用证据中明确写出的事实，不要补全日期、人名、伤亡数字、比分、因果或会面对象。除非用户明确指定数量，否则新闻类问题最多列 3 条。新闻简报或定时推荐使用格式：今天我们来看看这些：\\n\\n栏目：\\n1. 标题：...\\n   摘要：...\\n   原文地址：URL。证据不足时直接说这次搜索结果不够相关或信息不足，不要硬凑。' : '',
        '当对方问“你是谁”“介绍一下自己”“你用的什么模型”时，要直接说明你是 Roven、当前使用的具体模型，以及你能帮忙聊天、总结、解释、写作、查询和处理任务。',
        '普通寒暄要自然、简短，不要反复强调“草稿助手”。',
      ].filter(Boolean).join('\n'),
    },
  ]

  if (input.webSearchEvidence) {
    messages.push({
      role: 'system',
      content: input.webSearchEvidence,
    })
  }

  messages.push(
    {
      role: 'user',
      content: `${context}联系人：${input.contact || '未知联系人'}\n对方消息：${input.text}\n\n请生成回复草稿：`,
    },
  )

  return messages
}

function resolveActiveModel(config: RovenConfig): ReplyModelTarget {
  const activeModel = config.imessage?.activeModel ?? config.activeModel
  if (activeModel?.source === 'online') {
    const entry = config.onlineModels.find(model => model.id === activeModel.ref)
    if (!entry) throw new Error('当前在线模型配置不存在')
    const provider = config.providers[entry.provider]
    if (!provider?.baseUrl || !provider?.apiKey) {
      throw new Error('当前在线模型缺少 baseUrl 或 API Key')
    }
    return {
      kind: 'openai',
      model: entry.modelName,
      baseUrl: normalizeBaseUrl(provider.baseUrl),
      apiKey: provider.apiKey,
      endpoint: provider.endpoints?.chat || '/chat/completions',
    }
  }

  const model = activeModel?.ref || config.localModel
  if (!model) throw new Error('当前没有可用模型，请先在模型配置中选择模型')
  return { kind: 'ollama', model, host: DEFAULT_OLLAMA_HOST }
}

async function callReplyModel(
  target: ReplyModelTarget,
  messages: LLMMessage[],
  options: { temperature?: number; timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DRAFT_TIMEOUT_MS
  const temperature = options.temperature ?? 0.4

  if (target.kind === 'ollama') {
    const response = await fetch(`${target.host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: target.model,
        messages,
        stream: false,
        think: false,
        options: { temperature },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`Ollama 返回 ${response.status}`)
    const data = await response.json() as any
    const content = String(data.message?.content ?? '').trim()
    if (content) return content
    const thinking = String(data.message?.thinking ?? data.thinking ?? '').trim()
    const reason = data.done_reason ? `，done_reason=${data.done_reason}` : ''
    const thinkingHint = thinking ? `；模型只返回了 thinking（${thinking.length} 字符），没有 final content` : ''
    throw new Error(`模型未生成可发送回复${reason}${thinkingHint}`)
  }

  const response = await fetch(`${target.baseUrl}${target.endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.apiKey}`,
    },
    body: JSON.stringify({
      model: target.model,
      messages,
      temperature,
      stream: false,
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`在线模型返回 ${response.status}: ${detail.slice(0, 120)}`)
  }
  const data = await response.json() as any
  const content = String(data.choices?.[0]?.message?.content ?? '').trim()
  if (content) return content
  const finishReason = data.choices?.[0]?.finish_reason
  throw new Error(`模型未生成可发送回复${finishReason ? `，finish_reason=${finishReason}` : ''}`)
}

async function callSearchProtocolModel(
  target: ReplyModelTarget,
  messages: LLMMessage[],
  timeoutMs = IMESSAGE_SEARCH_ROUTER_TIMEOUT_MS,
): Promise<string> {
  if (target.kind !== 'ollama') {
    return callReplyModel(target, messages, { temperature: 0, timeoutMs })
  }

  const response = await fetch(`${target.host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: target.model,
      messages,
      stream: true,
      options: { temperature: 0 },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`Ollama 返回 ${response.status}`)

  const reader = response.body?.getReader()
  if (!reader) throw new Error('No reader')

  const decoder = new TextDecoder()
  let buffer = ''
  let accumulated = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const data = JSON.parse(line)
        if (data.message?.content) accumulated += data.message.content
      } catch {
        // skip malformed chunks
      }
    }
  }

  if (buffer.trim()) {
    try {
      const data = JSON.parse(buffer)
      if (data.message?.content) accumulated += data.message.content
    } catch {
      // skip trailing malformed chunk
    }
  }

  return accumulated.trim()
}

async function resolveIMessageSearchDecision(input: {
  message: string
  mode: WebSearchMode
  target: ReplyModelTarget
}): Promise<SearchDecision> {
  const staticDecision = decideStaticSearch({ message: input.message, mode: input.mode })
  if (staticDecision.decision === 'search' || input.mode !== 'auto') {
    return staticDecision
  }

  const fastDecision = resolveFastIMessageSearchDecision(input.message)
  if (fastDecision) return fastDecision

  try {
    const router = new EvidenceNeedRouter(async (routerMessages) => {
      return callSearchProtocolModel(input.target, routerMessages as LLMMessage[])
    })
    const routed = await router.route({
      message: input.message,
      hasProject: false,
      currentDate: new Date().toISOString().slice(0, 10),
    })

    process.stdout.write(`[iMessage:SearchDecision] requiresWeb=${routed.requiresWeb ? 'yes' : 'no'} source=${routed.source} confidence=${routed.confidence} query="${routed.query ?? ''}" reason="${routed.reason}"\n`)
    if (routed.requiresWeb) {
      return {
        decision: 'search',
        query: routed.query || staticDecision.query,
        reason: 'auto-evidence-router',
        confidence: routed.confidence,
      }
    }

    return {
      decision: 'skip',
      query: staticDecision.query,
      reason: 'not-needed',
      confidence: routed.confidence,
    }
  } catch (err: any) {
    process.stdout.write(`[iMessage:SearchDecision] router failed: ${err?.message ?? 'unknown error'}\n`)
    return {
      decision: 'skip',
      query: staticDecision.query,
      reason: 'auto-router-failed',
      confidence: 0,
    }
  }
}

function resolveFastIMessageSearchDecision(message: string): SearchDecision | null {
  const query = message.trim()
  if (!query) return null

  if (/天气|气温|温度|降雨|下雨|下雪|空气质量|weather|forecast/i.test(query)) {
    return {
      decision: 'search',
      query,
      reason: 'auto-evidence-router',
      confidence: 0.9,
    }
  }

  if (/汇率|股价|股票|指数|行情|油价|金价|币价|crypto|price/i.test(query)) {
    return {
      decision: 'search',
      query,
      reason: 'auto-evidence-router',
      confidence: 0.85,
    }
  }

  return null
}

function buildIMessageSearchOptions(query: string): WebSearchOptions {
  if (/天气|气温|温度|降雨|下雨|下雪|空气质量|weather|forecast/i.test(query)) {
    return {
      maxResults: 5,
      searchDepth: 'basic',
      topic: 'general',
      timeRange: 'day',
    }
  }

  if (/汇率|股价|股票|指数|行情|油价|金价|币价|crypto|price/i.test(query)) {
    return {
      maxResults: 5,
      searchDepth: 'basic',
      topic: 'finance',
      timeRange: 'day',
    }
  }

  if (/新闻|资讯|国际|全球|世界|AI圈|科技圈|金融圈|财经|股市|市场|news|latest|top stories/i.test(query)) {
    return {
      maxResults: 10,
      searchDepth: 'basic',
    }
  }

  return {
    maxResults: 5,
    searchDepth: 'basic',
  }
}

function markdownUrl(url: string): string {
  return url.replace(/\)/g, '%29')
}

function linkifyWebCitations(text: string, citationUrls: Record<string, string>): string {
  return text.replace(/\[W(\d+)\](?!\()/gi, (match, num: string) => {
    const key = `W${num}`
    const url = citationUrls[key]
    if (!url) return match
    return `[${key}](${markdownUrl(url)})`
  })
}

async function buildSmartSearchEvidence(input: {
  text: string
  mode: WebSearchMode
  target: ReplyModelTarget
  searchQuery?: string
}): Promise<WebSearchEvidenceContext | undefined> {
  if (input.mode === 'off') return undefined

  const decisionStartedAt = Date.now()
  const decision = await resolveIMessageSearchDecision({
    message: input.searchQuery || input.text,
    mode: input.mode,
    target: input.target,
  })
  process.stdout.write(`[iMessage:SearchDecision] elapsed=${Date.now() - decisionStartedAt}ms\n`)
  process.stdout.write(`[iMessage:SearchDecision] decision=${decision.decision} mode=${input.mode} reason=${decision.reason} confidence=${decision.confidence} query="${decision.query}"\n`)
  if (decision.decision !== 'search') return undefined

  const tavilyConfigured = searchRuntime.isConfigured()
  process.stdout.write(`[iMessage:SearchRuntime] Tavily search start: configured=${tavilyConfigured ? 'yes' : 'no'}, query="${decision.query}"\n`)
  if (!tavilyConfigured) {
    throw new Error('Tavily API Key 未配置，请先在 设置 → 联网搜索 中填写并检测。')
  }

  const searchStartedAt = Date.now()
  const searchOptions = buildIMessageSearchOptions(decision.query)
  process.stdout.write(`[iMessage:SearchRuntime] options maxResults=${searchOptions.maxResults ?? 5}, topic=${searchOptions.topic ?? 'auto'}, timeRange=${searchOptions.timeRange ?? 'none'}\n`)
  const bundle = await searchRuntime.search(decision.query, searchOptions)
  process.stdout.write(`[iMessage:SearchRuntime] Tavily search elapsed=${Date.now() - searchStartedAt}ms\n`)
  process.stdout.write(`[iMessage:SearchRuntime] Tavily raw titles=${bundle.results.map(result => result.title).join(' | ')}\n`)
  const filteredBundle = bundle
  process.stdout.write(`[iMessage:SearchRuntime] Tavily results=${bundle.results.length}, injected=${countWebSearchEvidenceResults(filteredBundle)}, titles=${filteredBundle.results.map(result => result.title).join(' | ')}\n`)
  const citationUrls: Record<string, string> = {}
  filteredBundle.results.forEach((result, index) => {
    if (result.url) {
      citationUrls[result.id || `W${index + 1}`] = result.url
      citationUrls[`W${index + 1}`] = result.url
    }
  })
  return {
    prompt: renderWebSearchEvidence(filteredBundle),
    citationUrls,
  }
}

async function generateDraft(input: DraftBody, timeoutMs = DRAFT_TIMEOUT_MS): Promise<string> {
  const text = (input.text ?? '').trim()
  if (!text) throw new Error('消息内容为空，无法生成草稿')

  const config = loadConfig()
  const target = resolveActiveModel(config)
  const webSearchMode = input.webSearchMode ?? 'auto'
  const webSearchEvidence = await buildSmartSearchEvidence({
    text,
    mode: webSearchMode,
    target,
    searchQuery: input.searchQuery,
  })
  const messages = buildDraftMessages({
    text,
    contact: input.contact,
    recent: input.recent,
    modelName: target.model,
    modelProvider: target.kind === 'ollama' ? '本地 Ollama' : '在线 OpenAI-compatible API',
    webSearchEvidence: webSearchEvidence?.prompt,
  })

  const reply = await callReplyModel(target, messages, { temperature: 0.4, timeoutMs })
  return webSearchEvidence ? linkifyWebCitations(reply, webSearchEvidence.citationUrls) : reply
}

function normalizeContactName(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

function firstContactHandle(profile: NonNullable<RovenConfig['imessage']['contactProfiles']>[number]): string | null {
  return [
    ...(profile.phones ?? []),
    ...(profile.emails ?? []),
  ].map(item => item.trim()).find(Boolean) ?? null
}

function findContactProfileByTerminalKey(key: string, config: RovenConfig): NonNullable<RovenConfig['imessage']['contactProfiles']>[number] | null {
  const profiles = Array.isArray(config.imessage?.contactProfiles) ? config.imessage.contactProfiles : []
  for (const profile of profiles) {
    const identities = [
      buildTerminalIdentity({ contactName: profile.name, handle: null }),
      ...(profile.phones ?? []).map(handle => buildTerminalIdentity({ contactName: profile.name, handle })),
      ...(profile.emails ?? []).map(handle => buildTerminalIdentity({ contactName: profile.name, handle })),
    ]
    if (identities.some(identity => identity.key === key)) return profile
  }
  return null
}

function buildMessageTerminalIdentity(input: { contactName?: string | null; handle?: string | null }, config: RovenConfig) {
  const contactName = input.contactName?.trim()
  if (contactName) {
    const profiles = Array.isArray(config.imessage?.contactProfiles) ? config.imessage.contactProfiles : []
    const profile = profiles.find(item => normalizeContactName(item.name) === normalizeContactName(contactName))
    if (profile) {
      const handle = firstContactHandle(profile)
      return {
        ...buildTerminalIdentity({ contactName: profile.name, handle }),
        conversationKey: profile.name,
        sendHandle: handle,
      }
    }
  }
  return {
    ...buildTerminalIdentity({ contactName: input.contactName, handle: input.handle }),
    conversationKey: input.contactName || input.handle || '未知联系人',
    sendHandle: input.handle ?? null,
  }
}

function resolveSendHandle(input: SendBody, config: RovenConfig): { handle: string; contactName?: string } {
  const directHandle = input.handle?.trim()
  if (directHandle) return { handle: directHandle, contactName: input.contactName?.trim() || undefined }

  const contactName = input.contactName?.trim()
  if (!contactName) throw new Error('缺少 iMessage 联系人')

  const profiles = Array.isArray(config.imessage?.contactProfiles) ? config.imessage.contactProfiles : []
  const profile = profiles.find(item => normalizeContactName(item.name) === normalizeContactName(contactName))
  const handle = profile ? firstContactHandle(profile) : contactName
  if (!handle) throw new Error(`联系人 ${contactName} 没有可发送的手机号或邮箱`)

  return { handle, contactName }
}

function ensureScheduledTaskTable(): void {
  appDb.exec(`
    CREATE TABLE IF NOT EXISTS imessage_scheduled_tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contact_name TEXT,
      handle TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL DEFAULT 'daily',
      time_of_day TEXT NOT NULL DEFAULT '09:00',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at TEXT,
      next_run_at TEXT NOT NULL,
      last_error TEXT,
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_imessage_scheduled_tasks_due
      ON imessage_scheduled_tasks(enabled, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_imessage_scheduled_tasks_handle
      ON imessage_scheduled_tasks(handle);
  `)
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

function formatLocalDateTime(date: Date): string {
  return [
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`,
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`,
  ].join(' ')
}

function computeNextDailyRun(timeOfDay: string, from = new Date()): string {
  const [hourRaw, minuteRaw] = timeOfDay.split(':')
  const hour = Math.max(0, Math.min(23, Number(hourRaw) || 0))
  const minute = Math.max(0, Math.min(59, Number(minuteRaw) || 0))
  const next = new Date(from)
  next.setHours(hour, minute, 0, 0)
  if (next.getTime() <= from.getTime()) {
    next.setDate(next.getDate() + 1)
  }
  return formatLocalDateTime(next)
}

function mapScheduledTask(row: any): ScheduledTaskRow {
  return {
    id: Number(row.id),
    contactName: row.contact_name ?? null,
    handle: String(row.handle ?? ''),
    prompt: String(row.prompt ?? ''),
    scheduleType: row.schedule_type === 'daily' ? 'daily' : 'daily',
    timeOfDay: String(row.time_of_day ?? '09:00'),
    enabled: Number(row.enabled ?? 0),
    lastRunAt: row.last_run_at ?? null,
    nextRunAt: String(row.next_run_at ?? ''),
    lastError: row.last_error ?? null,
    createdAt: String(row.created_at ?? ''),
    updatedAt: String(row.updated_at ?? ''),
  }
}

function stripDailyTaskPrefix(value: string): string {
  return value.replace(/^(每天|每日|天天)\s*/, '').trim()
}

function extractTaskTime(args: string): { timeOfDay: string; text: string } {
  const body = stripDailyTaskPrefix(args)
  const match = body.match(/^(凌晨|早上|上午|中午|下午|晚上)?\s*(\d{1,2})(?:(?:[:：](\d{1,2}))|(?:点(?:(\d{1,2})分?)?))/)
    ?? body.match(/^(凌晨|早上|上午|中午|下午|晚上)\s*(\d{1,2})(?:\s|$)/)
  if (!match) return { timeOfDay: '09:00', text: args }

  const period = match[1]
  let hour = Number(match[2])
  const minute = Number(match[3] ?? match[4] ?? 0)
  if ((period === '下午' || period === '晚上') && hour < 12) hour += 12
  if (period === '凌晨' && hour === 12) hour = 0
  if (period === '中午' && hour < 11) hour += 12

  const timeOfDay = `${pad2(Math.max(0, Math.min(23, hour)))}:${pad2(Math.max(0, Math.min(59, minute)))}`
  const text = `${body.slice(0, match.index)} ${body.slice((match.index ?? 0) + match[0].length)}`
    .replace(/\s+/g, ' ')
    .trim()
  return { timeOfDay, text }
}

function normalizeTaskPrompt(value: string): string {
  return stripDailyTaskPrefix(value)
    .replace(/^给我\s*/, '')
    .trim()
}

function parseTaskCreateArgs(args: string): { prompt: string; timeOfDay: string } {
  const trimmed = args.trim()
  if (!trimmed) throw new Error('请写定时任务内容，例如：/t 每天 09:00 给我推荐10条国际新闻')
  if (!/^(每天|每日|天天)\b/.test(trimmed) && !/^(每天|每日|天天)/.test(trimmed)) {
    throw new Error('当前基础版本只支持每天任务，例如：/t 每天 09:00 给我推荐10条国际新闻')
  }
  const parsed = extractTaskTime(trimmed)
  const prompt = normalizeTaskPrompt(parsed.text)
  if (!prompt) throw new Error('请写清楚每天要做什么，例如：/t 每天 09:00 给我推荐10条国际新闻')
  return { prompt, timeOfDay: parsed.timeOfDay }
}

function createScheduledTask(input: {
  contactName?: string
  handle: string
  prompt: string
  timeOfDay: string
}): ScheduledTaskRow {
  const nextRunAt = computeNextDailyRun(input.timeOfDay)
  const result = appDb.prepare(`
    INSERT INTO imessage_scheduled_tasks (
      contact_name, handle, prompt, schedule_type, time_of_day, next_run_at
    ) VALUES (?, ?, ?, 'daily', ?, ?)
  `).run(input.contactName ?? null, input.handle, input.prompt, input.timeOfDay, nextRunAt)
  const row = appDb.prepare('SELECT * FROM imessage_scheduled_tasks WHERE id = ?').get(result.lastInsertRowid)
  return mapScheduledTask(row)
}

function listScheduledTasksForMessage(message: MatchedRuntimeMessage): ScheduledTaskRow[] {
  const handle = message.handle?.trim()
  const contactName = message.contactName?.trim()
  const rows = appDb.prepare(`
    SELECT * FROM imessage_scheduled_tasks
    WHERE enabled = 1
      AND (
        (? IS NOT NULL AND handle = ?)
        OR (? IS NOT NULL AND contact_name = ?)
      )
    ORDER BY next_run_at ASC
    LIMIT 20
  `).all(handle || null, handle || null, contactName || null, contactName || null)
  return rows.map(mapScheduledTask)
}

function cancelScheduledTaskForMessage(message: MatchedRuntimeMessage, taskId: number): boolean {
  const handle = message.handle?.trim()
  const contactName = message.contactName?.trim()
  const result = appDb.prepare(`
    UPDATE imessage_scheduled_tasks
    SET enabled = 0, updated_at = datetime('now', 'localtime')
    WHERE id = ?
      AND enabled = 1
      AND (
        (? IS NOT NULL AND handle = ?)
        OR (? IS NOT NULL AND contact_name = ?)
      )
  `).run(taskId, handle || null, handle || null, contactName || null, contactName || null)
  return result.changes > 0
}

function formatScheduledTask(task: ScheduledTaskRow): string {
  return `#${task.id} 每天 ${task.timeOfDay}：${task.prompt}\n下次：${task.nextRunAt}`
}

function buildScheduledTaskPrompt(task: ScheduledTaskRow): string {
  const now = new Date()
  const today = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`
  return [
    `今天是 ${today}。`,
    `这是 iMessage 定时任务：${task.prompt}`,
    '请直接生成要发送给用户的内容，不要解释任务调度本身。',
  ].join('\n')
}

async function runScheduledTask(task: ScheduledTaskRow): Promise<void> {
  if (runningScheduledTaskIds.has(task.id)) return
  runningScheduledTaskIds.add(task.id)
  const startedAt = new Date()
  const nextRunAt = computeNextDailyRun(task.timeOfDay, startedAt)

  try {
    const config = loadConfig()
    const target = resolveSendHandle({ handle: task.handle, contactName: task.contactName }, config)
    const text = (await generateDraft({
      text: buildScheduledTaskPrompt(task),
      contact: task.contactName || task.handle,
      webSearchMode: 'auto',
    })).trim()
    if (!text) throw new Error('定时任务没有生成可发送内容')

    const registry = runtime.recordSentMessage({ handle: target.handle, text })
    try {
      await sendIMessage({ handle: target.handle, text })
      runtime.reconcileSentEchoes()
    } catch (err) {
      runtime.expireSentRegistryEntry(registry.id)
      throw err
    }

    appDb.prepare(`
      UPDATE imessage_scheduled_tasks
      SET last_run_at = ?, next_run_at = ?, last_error = NULL, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(formatLocalDateTime(startedAt), nextRunAt, task.id)
    process.stdout.write(`[iMessage:ScheduledTask] sent id=${task.id}, next=${nextRunAt}\n`)
  } catch (err: any) {
    appDb.prepare(`
      UPDATE imessage_scheduled_tasks
      SET last_run_at = ?, next_run_at = ?, last_error = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(formatLocalDateTime(startedAt), nextRunAt, String(err?.message ?? '定时任务执行失败').slice(0, 500), task.id)
    process.stdout.write(`[iMessage:ScheduledTask] failed id=${task.id}: ${err?.message ?? 'unknown error'}\n`)
  } finally {
    runningScheduledTaskIds.delete(task.id)
  }
}

async function runDueScheduledTasks(): Promise<void> {
  const now = formatLocalDateTime(new Date())
  const rows = appDb.prepare(`
    SELECT * FROM imessage_scheduled_tasks
    WHERE enabled = 1 AND next_run_at <= ?
    ORDER BY next_run_at ASC
    LIMIT 5
  `).all(now).map(mapScheduledTask)

  for (const task of rows) {
    void runScheduledTask(task)
  }
}

function startScheduledTaskRunner(): void {
  if (scheduledTaskTimer) return
  scheduledTaskTimer = setInterval(() => {
    void runDueScheduledTasks()
  }, 60_000)
  void runDueScheduledTasks()
}

function normalizeModelText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[_:/\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function compactModelText(value: string): string {
  return normalizeModelText(value).replace(/[^a-z0-9.]+/g, '')
}

function expandModelToken(token: string): string[] {
  const values = new Set<string>([token])
  const wordNumber = token.match(/^([a-z]+)(\d+(?:\.\d+)?)$/)
  if (wordNumber) {
    values.add(wordNumber[1])
    values.add(wordNumber[2])
    values.add(`${wordNumber[1][0]}${wordNumber[2]}`)
  }
  const numberWord = token.match(/^(\d+(?:\.\d+)?)([a-z]+)$/)
  if (numberWord) {
    values.add(numberWord[1])
    values.add(numberWord[2])
  }
  return Array.from(values).filter(Boolean)
}

function modelTokens(...values: string[]): Set<string> {
  const tokens = new Set<string>()
  for (const value of values) {
    const normalized = normalizeModelText(value)
    const matches = normalized.match(/[a-z]+\d+(?:\.\d+)?|\d+(?:\.\d+)?[a-z]*|[a-z]+/g) ?? []
    for (const token of matches) {
      for (const expanded of expandModelToken(token)) {
        tokens.add(expanded)
      }
    }
  }
  return tokens
}

function listModelOptions(config: RovenConfig): ModelOption[] {
  const localNames = new Set<string>()
  try {
    const rows = appDb.prepare('SELECT name FROM ollama_models ORDER BY modified_at DESC').all() as Array<{ name: string }>
    rows.forEach(row => {
      if (row.name?.trim()) localNames.add(row.name.trim())
    })
  } catch {
    // cached Ollama models are optional; fall back to config below.
  }
  if (config.localModel?.trim()) localNames.add(config.localModel.trim())
  if (config.activeModel?.source === 'local' && config.activeModel.ref?.trim()) {
    localNames.add(config.activeModel.ref.trim())
  }

  const options: ModelOption[] = Array.from(localNames).map(name => ({
    source: 'local',
    ref: name,
    label: name,
    modelName: name,
    tokens: modelTokens(name),
    compact: compactModelText(name),
  }))

  for (const entry of config.onlineModels ?? []) {
    const provider = entry.provider
    const label = entry.label || entry.modelName
    options.push({
      source: 'online',
      ref: entry.id,
      label,
      modelName: entry.modelName,
      provider,
      tokens: modelTokens(label, entry.modelName, provider),
      compact: compactModelText(`${label} ${entry.modelName} ${provider}`),
    })
  }

  return options
}

function describeModel(active: ActiveModel | undefined, fallbackLocalModel: string | undefined, options: ModelOption[] = []): string {
  if (!active) return '未设置'
  const option = options.find(item => item.source === active.source && item.ref === active.ref)
  if (option) return `${option.label}${option.source === 'local' ? '（本地）' : '（线上）'}`
  return active.source === 'local'
    ? `${active.ref || fallbackLocalModel || '未选择'}（本地）`
    : `${active.ref || '未选择'}（线上）`
}

function formatModelList(config: RovenConfig, options = listModelOptions(config)): string {
  if (options.length === 0) return '当前没有可切换模型。请先在 Roven 里扫描本地模型或添加线上模型。'
  const imessageActive = config.imessage?.activeModel ?? config.activeModel
  const lines = options.slice(0, 12).map((option, index) => {
    const current = option.source === imessageActive.source && option.ref === imessageActive.ref ? ' *' : ''
    const prefix = option.source === 'local' ? '本地' : `线上/${option.provider || 'provider'}`
    return `${index + 1}. ${option.label}（${prefix}）${current}`
  })
  return [
    `iMessage 当前模型：${describeModel(imessageActive, config.localModel, options)}`,
    `Roven App 当前模型：${describeModel(config.activeModel, config.localModel, options)}`,
    '可用模型：',
    ...lines,
    '切换示例：/m 12b、/m 26b、/m 5.5',
  ].join('\n')
}

function scoreModelOption(option: ModelOption, query: string): number {
  const normalized = normalizeModelText(query)
  const compact = compactModelText(query)
  const queryTokens = Array.from(modelTokens(query))
  if (!normalized || queryTokens.length === 0) return 0

  let score = 0
  if (normalizeModelText(option.label) === normalized || normalizeModelText(option.modelName) === normalized) score += 120
  if (option.compact === compact) score += 110
  if (queryTokens.every(token => option.tokens.has(token))) score += 90 + queryTokens.length
  if (queryTokens.length === 1 && option.tokens.has(queryTokens[0])) score += 40
  if (compact && option.compact.includes(compact)) score += 35
  if (normalizeModelText(`${option.label} ${option.modelName}`).includes(normalized)) score += 25
  return score
}

function modelSelectionKey(message: MatchedRuntimeMessage): string {
  return normalizeContactName(message.contactName || message.handle || 'unknown') || 'unknown'
}

function switchModel(config: RovenConfig, option: ModelOption): void {
  config.imessage = {
    ...(config.imessage ?? {}),
    activeModel: { source: option.source, ref: option.ref },
  }
  saveConfig(config)
}

function resolveModelCommand(message: MatchedRuntimeMessage, config: RovenConfig): string | null {
  const raw = message.text.trim()
  const match = raw.match(/^\/(m|models)(?:\s+([\s\S]*))?$/i)
  if (!match) return null

  const command = match[1].toLowerCase()
  const query = (match[2] ?? '').trim()
  const options = listModelOptions(config)
  const key = modelSelectionKey(message)

  if (command === 'models' || !query || query === 'list' || query === 'ls') {
    pendingModelSelections.delete(key)
    return formatModelList(config, options)
  }

  const pendingIndex = Number(query)
  const pending = pendingModelSelections.get(key)
  if (Number.isInteger(pendingIndex) && pending && pending[pendingIndex - 1]) {
    const option = pending[pendingIndex - 1]
    switchModel(config, option)
    pendingModelSelections.delete(key)
    return `已切换 iMessage 模型：${option.label}${option.source === 'local' ? '（本地）' : '（线上）'}`
  }

  const scored = options
    .map(option => ({ option, score: scoreModelOption(option, query) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)

  if (scored.length === 0) {
    pendingModelSelections.delete(key)
    return `没有找到匹配 “${query}” 的模型。\n\n${formatModelList(config, options)}`
  }

  const topScore = scored[0].score
  const top = scored.filter(item => item.score === topScore).map(item => item.option)
  if (top.length === 1) {
    switchModel(config, top[0])
    pendingModelSelections.delete(key)
    return `已切换 iMessage 模型：${top[0].label}${top[0].source === 'local' ? '（本地）' : '（线上）'}`
  }

  pendingModelSelections.set(key, top)
  const lines = top.slice(0, 8).map((option, index) => {
    const prefix = option.source === 'local' ? '本地' : `线上/${option.provider || 'provider'}`
    return `${index + 1}. ${option.label}（${prefix}）`
  })
  return [`找到多个匹配 “${query}” 的模型：`, ...lines, '请回复 /m 1、/m 2，或输入更具体的名称，比如 /m g4 12。'].join('\n')
}

function formatCommandHelp(): string {
  return [
    'iMessage 命令：',
    '/help 或 /h 查看命令',
    '/status 或 /st 查看当前状态',
    '/pause 或 /p 暂停自动回复',
    '/resume 或 /r 恢复自动回复',
    '/search 或 /s 关键词 强制联网搜索后回复',
    '/task 或 /t 每天 09:00 任务 创建定时任务',
    '/tl 或 /t list 查看定时任务',
    '/tc 任务ID 或 /t cancel 任务ID 取消定时任务',
    '/models 或 /m 查看模型；/m 模型名 切换 iMessage 模型',
    '/tm 命令 远程运行 tmux 命令',
    '/tms 查看远程终端状态',
    '/exit、/bye、/exc 断开 iMessage 终端桥接',
    '/tmk 结束远程 tmux session',
  ].join('\n')
}

function formatBoolean(value: boolean | undefined): string {
  return value ? '开启' : '关闭'
}

function formatIMessageCommandStatus(config: RovenConfig): string {
  const options = listModelOptions(config)
  const imessage = config.imessage ?? {}
  const active = imessage.activeModel ?? config.activeModel
  return [
    'iMessage 状态：',
    `监听：${formatBoolean(imessage.enabled)}`,
    `自动回复：${formatBoolean(imessage.autoReply)}`,
    `草稿：${formatBoolean(imessage.draftReply)}`,
    `频率：${Math.max(1, Math.min(60, Number(imessage.frequencySec ?? 5)))} 秒`,
    `联系人：${Array.isArray(imessage.contactProfiles) ? imessage.contactProfiles.length : 0} 个`,
    `模型：${describeModel(active, config.localModel, options)}`,
    `联网搜索：${config.tavily?.apiKey ? '已配置' : '未配置'}`,
  ].join('\n')
}

async function resolveIMessageCommand(message: MatchedRuntimeMessage, config: RovenConfig): Promise<string | null> {
  const raw = message.text.trim()
  const match = raw.match(/^\/([a-z]+)(?:\s+([\s\S]*))?$/i)
  if (!match) return null

  const command = match[1].toLowerCase()
  const args = (match[2] ?? '').trim()
  const terminalIdentity = buildMessageTerminalIdentity({ contactName: message.contactName, handle: message.handle }, config)

  if (command === 'help' || command === 'h') {
    return formatCommandHelp()
  }

  if (command === 'status' || command === 'st') {
    return formatIMessageCommandStatus(config)
  }

  if (command === 'pause' || command === 'p') {
    config.imessage = { ...(config.imessage ?? {}), autoReply: false }
    saveConfig(config)
    pendingModelSelections.delete(modelSelectionKey(message))
    return '已暂停 iMessage 自动回复。发送 /resume 可以恢复；斜杠命令仍会响应。'
  }

  if (command === 'resume' || command === 'r') {
    config.imessage = { ...(config.imessage ?? {}), enabled: true, autoReply: true }
    saveConfig(config)
    pendingModelSelections.delete(modelSelectionKey(message))
    return '已恢复 iMessage 自动回复。'
  }

  if (command === 's' || command === 'search') {
    if (!args) return '请在 /s 后面加搜索内容，例如：/s 今天的 AI 新闻'
    try {
      return await generateDraft({
        text: args,
        contact: message.contactName || message.handle,
        webSearchMode: 'force',
        searchQuery: args,
      })
    } catch (err: any) {
      return `搜索回复失败：${err?.message || '未知错误'}`
    }
  }

  if (command === 'tm') {
    if (!args) return '请在 /tm 后面加命令，例如：/tm codex'
    try {
      const result = await terminalRuntime.run(terminalIdentity, args)
      persistIMessageConversationMessage({
        conversationKey: message.contactName || message.handle || '未知联系人',
        role: 'user',
        content: `/tm ${args}`,
        prefix: 'imsg-terminal-in',
      })
      return result.message
    } catch (err: any) {
      return `远程终端启动失败：${err?.message || '未知错误'}`
    }
  }

  if (command === 'tms') {
    const status = await terminalRuntime.status(terminalIdentity)
    if (!status) return '当前没有 iMessage 远程终端 session。'
    return [
      'iMessage 远程终端：',
      `session：${status.tmuxName}`,
      `tmux：${status.active ? '运行中' : '不存在'}`,
      `桥接：${status.bridgeActive ? '已连接' : '已断开'}`,
      `最近命令：${status.lastCommand || '无'}`,
      `接管：${status.attachCommand}`,
    ].join('\n')
  }

  if (command === 'exit' || command === 'bye' || command === 'exc') {
    const status = await terminalRuntime.disconnect(terminalIdentity)
    if (!status) return '当前没有 iMessage 远程终端 session。'
    return [
      '已断开 iMessage 终端桥接，tmux session 仍保留。',
      `接管：${status.attachCommand}`,
      '如需结束 session，发送 /tmk。',
    ].join('\n')
  }

  if (command === 'tmk') {
    const killed = await terminalRuntime.kill(terminalIdentity)
    return killed ? '已结束 iMessage 远程 tmux session。' : '当前没有可结束的 iMessage 远程终端 session。'
  }

  if (command === 'tl') {
    const tasks = listScheduledTasksForMessage(message)
    if (tasks.length === 0) return '当前没有启用的 iMessage 定时任务。'
    return ['当前 iMessage 定时任务：', ...tasks.map(formatScheduledTask)].join('\n')
  }

  if (command === 'tc') {
    const taskId = Number(args || raw.match(/\d+/)?.[0])
    if (!Number.isInteger(taskId) || taskId <= 0) return '请指定要取消的任务 ID，例如：/tc 3'
    const cancelled = cancelScheduledTaskForMessage(message, taskId)
    return cancelled ? `已取消定时任务 #${taskId}。` : `没有找到可取消的定时任务 #${taskId}。`
  }

  if (command === 't' || command === 'task') {
    const action = args.match(/^(\S+)(?:\s+([\s\S]*))?$/)
    const actionName = action?.[1]?.toLowerCase()
    const actionArgs = (action?.[2] ?? '').trim()

    if (!args || actionName === 'help') {
      return [
        '定时任务：',
        '/t 每天 09:00 给我推荐10条国际新闻',
        '/t 每天给我推荐10条国际新闻（默认 09:00）',
        '/tl 或 /t list',
        '/tc 任务ID 或 /t cancel 任务ID',
      ].join('\n')
    }

    if (actionName === 'list' || actionName === 'ls' || actionName === 'l') {
      const tasks = listScheduledTasksForMessage(message)
      if (tasks.length === 0) return '当前没有启用的 iMessage 定时任务。'
      return ['当前 iMessage 定时任务：', ...tasks.map(formatScheduledTask)].join('\n')
    }

    if (actionName === 'cancel' || actionName === 'c' || actionName === 'delete' || actionName === 'del' || actionName === 'rm') {
      const taskId = Number(actionArgs || args.match(/\d+/)?.[0])
      if (!Number.isInteger(taskId) || taskId <= 0) return '请指定要取消的任务 ID，例如：/tc 3'
      const cancelled = cancelScheduledTaskForMessage(message, taskId)
      return cancelled ? `已取消定时任务 #${taskId}。` : `没有找到可取消的定时任务 #${taskId}。`
    }

    try {
      const target = resolveSendHandle({
        handle: message.handle,
        contactName: message.contactName || message.handle,
      }, config)
      const parsed = parseTaskCreateArgs(args)
      const task = createScheduledTask({
        contactName: target.contactName || message.contactName || undefined,
        handle: target.handle,
        prompt: parsed.prompt,
        timeOfDay: parsed.timeOfDay,
      })
      return `已创建定时任务：\n${formatScheduledTask(task)}`
    } catch (err: any) {
      return `创建定时任务失败：${err?.message || '未知错误'}`
    }
  }

  const modelCommandReply = resolveModelCommand(message, config)
  if (modelCommandReply) return modelCommandReply

  return `未知命令：/${command}\n发送 /help 查看可用命令。`
}

async function sendGeneratedReply(message: MatchedRuntimeMessage, config: RovenConfig): Promise<AutoReplyResult> {
  const contactName = message.contactName || message.handle || undefined
  const resultBase = {
    messageId: message.id,
    sourceRowId: message.sourceRowId,
    contactName,
    handle: message.handle,
  }

  try {
    const commandReply = await resolveIMessageCommand(message, config)
    if (!commandReply) {
      const terminalIdentity = buildMessageTerminalIdentity({ contactName, handle: message.handle }, config)
      if (terminalRuntime.hasActiveBridge(terminalIdentity)) {
        const forwarded = await terminalRuntime.write(terminalIdentity, message.text)
        if (forwarded) {
          persistIMessageConversationMessage({
            conversationKey: contactName || message.handle || '未知联系人',
            role: 'user',
            content: message.text,
            prefix: 'imsg-terminal-in',
          })
          return {
            ...resultBase,
            text: '',
            success: true,
            transport: 'imsg',
          }
        }
      }
    }
    const text = (commandReply ?? await generateDraft({
      text: message.text,
      contact: contactName,
    })).trim()
    if (!text) throw new Error('模型未生成可发送回复')

    const target = resolveSendHandle({ handle: message.handle, contactName, text }, config)
    const registry = runtime.recordSentMessage({ handle: target.handle, text })
    try {
      const sent = await sendIMessage({ handle: target.handle, text })
      runtime.reconcileSentEchoes()
      return {
        ...resultBase,
        handle: target.handle,
        contactName: target.contactName || contactName,
        text,
        success: true,
        transport: sent.transport,
        sendResult: sent.json,
      }
    } catch (err) {
      runtime.expireSentRegistryEntry(registry.id)
      throw err
    }
  } catch (err: any) {
    return {
      ...resultBase,
      text: '',
      success: false,
      error: err?.message ?? '自动回复失败',
    }
  }
}

function shouldAutoReply(message: MatchedRuntimeMessage): boolean {
  return message.direction === 'inbound' && message.status === 'new'
}

router.get('/status', (_req, res) => {
  try {
    res.json({ success: true, status: runtime.status() })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage status failed' })
  }
})

router.get('/recent', (req, res) => {
  try {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 10
    res.json({ success: true, messages: runtime.recent(limit).map(toApiMessage) })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage recent failed' })
  }
})

router.post('/test', (_req, res) => {
  try {
    const status = runtime.status()
    const latestId = status.ok ? runtime.primeCursor() : 0
    const messages: ReturnType<typeof toApiMessage>[] = []
    res.json({ success: status.ok, status, messages, latestId, error: status.ok ? undefined : status.error })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage test failed' })
  }
})

router.get('/cursor', (_req, res) => {
  try {
    const status = runtime.status()
    const latestId = status.ok ? runtime.primeCursor() : 0
    res.json({ success: status.ok, status, latestId, error: status.ok ? undefined : status.error })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage cursor failed' })
  }
})

router.get('/poll', async (req, res) => {
  try {
    const fullConfig = loadConfig()
    const config = fullConfig.imessage ?? {}
    if (!config.enabled) {
      res.json({
        success: true,
        enabled: false,
        messages: [],
        autoReplies: [],
        filteredCandidates: [],
        latestId: 0,
        scannedCount: 0,
        extractedCount: 0,
        backfilledCount: 0,
        filteredCount: 0,
        insertedCount: 0,
        sentEchoCount: 0,
        candidateCount: 0,
        autoReplyEnabled: false,
        autoReplyCandidateCount: 0,
        outboundEchoCount: runtime.debugStats().outboundEchoCount,
      })
      return
    }

    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 20

    // 优先用前端传入的 contactProfiles，否则用 config 里的
    let contactProfiles: typeof config.contactProfiles = []
    if (req.query.contactProfiles && typeof req.query.contactProfiles === 'string') {
      try {
        contactProfiles = JSON.parse(req.query.contactProfiles as string)
      } catch {}
    }
    if (!Array.isArray(contactProfiles) || contactProfiles.length === 0) {
      contactProfiles = Array.isArray(config.contactProfiles) ? config.contactProfiles : []
    }

    const result = runtime.poll({ limit, contactProfiles })
    const autoReplyCandidateCount = config.autoReply
      ? result.messages.filter(shouldAutoReply).length
      : 0
    runtime.markSeen(result.messages.map(message => message.id))

    res.json({
      success: true,
      enabled: Boolean(config.enabled),
      messages: result.messages.map(toApiMessage),
      autoReplies: [],
      filteredCandidates: result.filteredCandidates.map(toApiMessage),
      latestId: result.latestId,
      scannedCount: result.scannedCount,
      extractedCount: result.extractedCount,
      backfilledCount: result.backfilledCount,
      filteredCount: result.filteredCount,
      insertedCount: result.insertedCount,
      sentEchoCount: result.sentEchoCount ?? 0,
      candidateCount: result.candidateCount,
      autoReplyEnabled: Boolean(config.autoReply),
      autoReplyCandidateCount,
      outboundEchoCount: result.outboundEchoCount,
    })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage poll failed' })
  }
})

router.post('/scan', (req, res) => {
  try {
    const limit = typeof req.body?.limit === 'number' ? req.body.limit : 100
    const config = loadConfig().imessage ?? {}
    const contactProfiles = Array.isArray(config.contactProfiles) ? config.contactProfiles : []
    const result = runtime.scan(limit, contactProfiles)
    res.json({ success: true, result })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage scan failed' })
  }
})

// 调试端点：查看源 DB 中最新消息的原始数据
router.get('/debug-raw', (req, res) => {
  try {
    const scanner = runtime.scanner
    const status = scanner.status()
    if (!status.ok) {
      res.status(500).json({ success: false, error: status.error })
      return
    }

    const db = new Database(status.sourcePath, { readonly: true })
    try {
      const rows = db.prepare(`
        SELECT
          m.ROWID AS id,
          m.guid AS guid,
          m.text AS text,
          m.attributedBody AS attributedBody,
          m.date AS date,
          m.is_from_me AS is_from_me,
          m.service AS service,
          h.id AS handle
        FROM message m
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE (
          (m.text IS NOT NULL AND TRIM(m.text) != '')
          OR m.attributedBody IS NOT NULL
        )
        ORDER BY m.ROWID DESC
        LIMIT 10
      `).all() as any[]

      const rawDebug = rows.map(row => ({
        sourceRowId: row.id,
        guid: row.guid,
        handle: row.handle,
        text: row.text,
        attributedBodyLen: row.attributedBody ? row.attributedBody.length : 0,
        attributedBodyHex: row.attributedBody ? row.attributedBody.slice(0, 64).toString('hex') : 'NULL',
        is_from_me: row.is_from_me,
        date: row.date,
      }))
      res.json({ success: true, messages: rawDebug })
    } finally {
      db.close()
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'debug-raw failed' })
  }
})

router.get('/debug', (req, res) => {
  try {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 10
    const debug = runtime.debug(limit)
    res.json({
      success: true,
      cursor: debug.cursor,
      sourceLatestRowId: debug.sourceLatestRowId,
      cursorGap: debug.sourceLatestRowId - debug.cursor,
      stats: runtime.debugStats(),
      sentRegistry: runtime.sentRegistry(10),
      sentRegistryDebug: runtime.sentRegistryDebug(10),
      sourceRecent: debug.sourceRecent.map(item => ({
        sourceRowId: item.sourceRowId,
        guid: item.sourceGuid,
        handle: item.handle,
        text: item.text,
        textSource: item.raw?.text_source,
        service: item.service,
        isFromMe: item.isFromMe,
        date: item.messageDate,
      })),
      sourceOutboundRecent: debug.sourceOutboundRecent,
      mirrorRecent: debug.mirrorRecent.map(toApiMessage),
    })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage debug failed' })
  }
})

router.post('/draft', async (req, res) => {
  try {
    const draft = await generateDraft(req.body as DraftBody)
    const messageId = Number((req.body as any)?.messageId)
    if (Number.isFinite(messageId) && messageId > 0) {
      runtime.markDraft(messageId, draft)
    }
    res.json({ success: true, draft })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage draft failed' })
  }
})

router.post('/send', async (req, res) => {
  try {
    const body = req.body as SendBody
    const text = (body.text ?? '').trim()
    if (!text) throw new Error('消息内容为空，无法发送')

    const config = loadConfig()
    const target = resolveSendHandle(body, config)
    const registry = runtime.recordSentMessage({ handle: target.handle, text })
    try {
      const sent = await sendIMessage({ handle: target.handle, text })
      const reconciledEchoes = runtime.reconcileSentEchoes()

      res.json({
        success: true,
        handle: target.handle,
        contactName: target.contactName,
        registry,
        reconciledEchoes,
        transport: sent.transport,
        sendResult: sent.json,
        stdout: sent.stdout,
        stderr: sent.stderr,
      })
    } catch (err) {
      runtime.expireSentRegistryEntry(registry.id)
      throw err
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage send failed' })
  }
})

router.post('/reply', async (req, res) => {
  const body = req.body as {
    id?: number
    messageId?: number
    sourceRowId?: number
    guid?: string
    text?: string
    handle?: string | null
    contactName?: string | null
    isFromMe?: boolean
    date?: string | null
  }
  const messageId = Number(body.messageId ?? body.id)
  try {
    const text = body.text?.trim()
    if (!text) throw new Error('消息内容为空，无法生成回复')
    if (!Number.isFinite(messageId) || messageId <= 0) throw new Error('messageId is required')

    const message: MatchedRuntimeMessage = {
      id: messageId,
      source: 'imessage',
      sourceRowId: Number(body.sourceRowId ?? messageId),
      sourceGuid: body.guid || `manual-reply-${messageId}`,
      handle: body.handle ?? null,
      direction: body.isFromMe ? 'outbound' : 'inbound',
      text,
      service: null,
      messageDate: body.date ?? null,
      status: body.isFromMe ? 'outbound_echo' : 'new',
      draft: null,
      draftStatus: 'none',
      createdAt: '',
      updatedAt: '',
      contactName: body.contactName?.trim() || undefined,
    }

    const reply = await sendGeneratedReply(message, loadConfig())
    if (reply.success) {
      runtime.markSeen([messageId])
      res.json({ success: true, reply })
    } else {
      runtime.markFailed([messageId])
      res.json({ success: false, reply, error: reply.error || '自动回复失败' })
    }
  } catch (err: any) {
    if (Number.isFinite(messageId) && messageId > 0) runtime.markFailed([messageId])
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage reply failed' })
  }
})

router.post('/auto-reply-test', async (req, res) => {
  try {
    const body = req.body as { text?: string; handle?: string | null; contactName?: string | null }
    const inputText = body.text?.trim()
    if (!inputText) throw new Error('text is required')

    const config = loadConfig()
    const target = resolveSendHandle({
      handle: body.handle,
      contactName: body.contactName,
      text: inputText,
    }, config)
    const draft = (await generateDraft({
      text: inputText,
      contact: body.contactName?.trim() || target.contactName || target.handle,
    })).trim()
    if (!draft) throw new Error('模型未生成可发送回复')

    const registry = runtime.recordSentMessage({ handle: target.handle, text: draft })
    try {
      const sent = await sendIMessage({ handle: target.handle, text: draft })
      const reconciledEchoes = runtime.reconcileSentEchoes()

      res.json({
        success: true,
        handle: target.handle,
        contactName: target.contactName,
        draft,
        registry,
        reconciledEchoes,
        transport: sent.transport,
        sendResult: sent.json ?? sent.stdout.trim(),
        stdout: sent.stdout,
        stderr: sent.stderr,
      })
    } catch (err) {
      runtime.expireSentRegistryEntry(registry.id)
      throw err
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage auto reply test failed' })
  }
})

function toApiMessage(message: RuntimeMessage) {
  return {
    id: message.id,
    sourceRowId: message.sourceRowId,
    guid: message.sourceGuid,
    text: message.text,
    handle: message.handle,
    service: message.service,
    isFromMe: message.direction === 'outbound',
    date: message.messageDate,
    status: message.status,
    draft: message.draft,
    draftStatus: message.draftStatus,
    contactName: (message as any).contactName,
    contactMatchReason: (message as any).contactMatchReason,
  }
}

ensureScheduledTaskTable()
startScheduledTaskRunner()

export default router
