import { Router } from 'express'
import { MessageRuntime, type RuntimeMessage } from '../runtime/runtimes/message/index.js'
import { loadConfig, type RovenConfig } from '../config.js'
import { sendIMessage } from '../runtime/runtimes/message/imessageSender.js'

const router = Router()
const runtime = new MessageRuntime()
const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'

interface DraftBody {
  text?: string
  contact?: string | null
  recent?: Array<{ role?: string; content?: string }>
}

interface SendBody {
  text?: string
  contactName?: string | null
  handle?: string | null
}

function normalizeBaseUrl(url: string): string {
  return url
    .replace(/\/chat\/completions\/?$/i, '')
    .replace(/\/+$/, '')
}

function buildDraftMessages(input: { text: string; contact?: string | null; recent?: Array<{ role?: string; content?: string }> }) {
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

  return [
    {
      role: 'system',
      content: [
        '你是 Roven 的 iMessage 回复草稿助手。',
        '只生成一条可以直接发送的中文回复草稿。',
        '不要解释，不要加标题，不要使用 Markdown，不要编造用户没有提供的信息。',
        '如果消息不需要明确回复，输出一句自然的简短确认或稍后回复。',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `${context}联系人：${input.contact || '未知联系人'}\n对方消息：${input.text}\n\n请生成回复草稿：`,
    },
  ]
}

function resolveActiveModel(config: RovenConfig):
  | { kind: 'ollama'; model: string; host: string }
  | { kind: 'openai'; model: string; baseUrl: string; apiKey: string; endpoint: string } {
  if (config.activeModel?.source === 'online') {
    const entry = config.onlineModels.find(model => model.id === config.activeModel.ref)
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

  const model = config.activeModel?.ref || config.localModel
  if (!model) throw new Error('当前没有可用模型，请先在模型配置中选择模型')
  return { kind: 'ollama', model, host: DEFAULT_OLLAMA_HOST }
}

async function generateDraft(input: DraftBody): Promise<string> {
  const text = (input.text ?? '').trim()
  if (!text) throw new Error('消息内容为空，无法生成草稿')

  const config = loadConfig()
  const target = resolveActiveModel(config)
  const messages = buildDraftMessages({ text, contact: input.contact, recent: input.recent })

  if (target.kind === 'ollama') {
    const response = await fetch(`${target.host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: target.model,
        messages,
        stream: false,
        options: {
          temperature: 0.4,
          num_predict: 180,
        },
      }),
      signal: AbortSignal.timeout(60000),
    })
    if (!response.ok) throw new Error(`Ollama 返回 ${response.status}`)
    const data = await response.json() as any
    return String(data.message?.content ?? '').trim()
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
      temperature: 0.4,
      max_tokens: 180,
      stream: false,
    }),
    signal: AbortSignal.timeout(60000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`在线模型返回 ${response.status}: ${detail.slice(0, 120)}`)
  }
  const data = await response.json() as any
  return String(data.choices?.[0]?.message?.content ?? '').trim()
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
    const messages = status.ok ? runtime.recent(5).map(toApiMessage) : []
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

router.get('/poll', (req, res) => {
  try {
    const config = loadConfig().imessage ?? {}
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 20
    const contacts = typeof req.query.contacts === 'string'
      ? req.query.contacts.split(',').map(item => item.trim()).filter(Boolean)
      : config.contacts
    const contactProfiles = Array.isArray(config.contactProfiles) ? config.contactProfiles : []

    const result = runtime.poll({ limit, contacts, contactProfiles })

    res.json({
      success: true,
      enabled: Boolean(config.enabled),
      messages: result.messages.map(toApiMessage),
      latestId: result.latestId,
      scannedCount: result.scannedCount,
      filteredCount: result.filteredCount,
      insertedCount: result.insertedCount,
      sentEchoCount: result.sentEchoCount ?? 0,
      candidateCount: result.candidateCount,
      outboundEchoCount: result.outboundEchoCount,
    })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage poll failed' })
  }
})

router.post('/scan', (req, res) => {
  try {
    const limit = typeof req.body?.limit === 'number' ? req.body.limit : 100
    const result = runtime.scan(limit)
    res.json({ success: true, result })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err?.message ?? 'iMessage scan failed' })
  }
})

router.get('/debug', (req, res) => {
  try {
    const limit = typeof req.query.limit === 'string' ? Number(req.query.limit) : 10
    const debug = runtime.debug(limit)
    res.json({
      success: true,
      cursor: debug.cursor,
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
  }
}

export default router
