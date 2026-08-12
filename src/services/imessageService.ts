import { useChatStore } from '@/stores/chatStore'
import type { IMessageRecentMessage } from '@/components/SettingsPanel/SettingsPanel'

const SERVICE_CONFIG_KEY = 'roven-imessage-service-config'

interface IMessageConfig {
  enabled: boolean
  frequency: number
  contacts?: string[]
  contactProfiles?: Array<{ name: string; phones?: string[]; emails?: string[] }>
  draftReply: boolean
  autoReply: boolean
}

function loadConfig(): IMessageConfig {
  try {
    const saved = localStorage.getItem(SERVICE_CONFIG_KEY)
    if (saved) {
      return JSON.parse(saved)
    }
  } catch {}
  return { enabled: false, frequency: 5, draftReply: false, autoReply: false }
}

function saveConfig(config: IMessageConfig) {
  try {
    localStorage.setItem(SERVICE_CONFIG_KEY, JSON.stringify(config))
  } catch {}
}

let config = loadConfig()
let pollingTimer: ReturnType<typeof setInterval> | null = null
let disposed = false
let serviceRunId = 0
let statusCallback: ((status: { status: string; message?: string }) => void) | null = null
let uiUpdateCallback: (() => void) | null = null
const replyingMessageIds = new Set<number>()

function setStatus(status: string, message?: string) {
  statusCallback?.({ status, message })
}

function hasContactProfiles(): boolean {
  return (config.contactProfiles ?? []).some(profile => profile.name?.trim())
}

export function setIMessageServiceConfig(newConfig: Partial<IMessageConfig>) {
  config = { ...config, ...newConfig }
  saveConfig(config)
  restartIMessageService()
}

export function getIMessageServiceConfig(): IMessageConfig {
  return { ...config }
}

export function setIMessageStatusCallback(cb: typeof statusCallback) {
  statusCallback = cb
}

export function setIMessageUiUpdateCallback(cb: typeof uiUpdateCallback) {
  uiUpdateCallback = cb
}

async function refreshConfigFromServer(): Promise<void> {
  try {
    const resp = await fetch('http://localhost:3900/api/config')
    const data = await resp.json()
    if (!data.success) return
    const serverConfig = data.config?.imessage || {}
    config = {
      ...config,
      enabled: Boolean(serverConfig.enabled),
      frequency: typeof serverConfig.frequencySec === 'number' ? serverConfig.frequencySec : config.frequency,
      contactProfiles: Array.isArray(serverConfig.contactProfiles) ? serverConfig.contactProfiles : config.contactProfiles,
      contacts: Array.isArray(serverConfig.contacts) ? serverConfig.contacts : config.contacts,
      draftReply: Boolean(serverConfig.draftReply),
      autoReply: Boolean(serverConfig.autoReply),
    }
    saveConfig(config)
  } catch {
    // Keep the local fallback config when the backend is not reachable yet.
  }
}

async function primeCursor(): Promise<boolean> {
  try {
    const resp = await fetch('http://localhost:3900/api/imessage/cursor')
    const data = await resp.json()
    if (!data.success) {
      setStatus('error', data.status?.hint || 'iMessage 游标初始化失败')
      return false
    }
    setStatus('connected')
    return true
  } catch {
    setStatus('error', '无法连接到后端 iMessage 服务')
    return false
  }
}

async function generateDraft(message: IMessageRecentMessage): Promise<string | null> {
  try {
    const resp = await fetch('http://localhost:3900/api/imessage/draft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: message.text,
        contact: message.handle,
        messageId: message.id,
      }),
    })
    const data = await resp.json()
    if (!data.success) return null
    return data.draft || '好的，我稍后回复你。'
  } catch {
    return null
  }
}

async function requestAutoReply(message: IMessageRecentMessage): Promise<void> {
  const messageId = message.id
  if (replyingMessageIds.has(messageId)) return
  replyingMessageIds.add(messageId)
  try {
    const resp = await fetch('http://localhost:3900/api/imessage/reply', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: message.id,
        messageId: message.id,
        sourceRowId: message.sourceRowId,
        guid: (message as any).guid,
        text: message.text,
        handle: message.handle,
        contactName: message.contactName,
        isFromMe: message.isFromMe,
        date: message.date,
      }),
    })
    const data = await resp.json()
    if (!data.success || !data.reply?.success) {
      throw new Error(data.error || data.reply?.error || '自动回复失败')
    }

    const reply = data.reply as { contactName?: string; handle?: string | null; text?: string }
    if (reply.text) {
      await useChatStore.getState().appendIMessageOutgoing({
        handle: reply.contactName || reply.handle || message.contactName || message.handle || '未知联系人',
        text: reply.text,
        date: new Date().toISOString(),
      })
      setStatus('connected', `已自动回复：${message.contactName || message.handle || '未知联系人'}`)
      uiUpdateCallback?.()
    }
  } catch (err: any) {
    setStatus('error', `自动回复失败：${err?.message || '未知错误'}`)
  } finally {
    replyingMessageIds.delete(messageId)
  }
}

async function poll(): Promise<void> {
  if (!config.enabled) {
    setStatus('idle', 'iMessage 未启用')
    return
  }
  if (!hasContactProfiles()) {
    setStatus('connected', '未添加 iMessage 联系人，已暂停同步')
    return
  }

  try {
    const query = new URLSearchParams({ limit: '20' })

    // 传入 contactProfiles 让后端匹配 contactName
    if (config.contactProfiles && config.contactProfiles.length > 0) {
      query.set('contactProfiles', JSON.stringify(config.contactProfiles))
    }

    const resp = await fetch(`http://localhost:3900/api/imessage/poll?${query.toString()}`)
    const data = await resp.json()

    if (!data.success) {
      setStatus('error', data.error || 'iMessage 监听失败')
      return
    }

    const incoming: IMessageRecentMessage[] = Array.isArray(data.messages) ? data.messages : []
    const autoReplyEnabled = typeof data.autoReplyEnabled === 'boolean'
      ? data.autoReplyEnabled
      : config.autoReply
    if (typeof data.autoReplyEnabled === 'boolean' && config.autoReply !== data.autoReplyEnabled) {
      config = { ...config, autoReply: data.autoReplyEnabled }
      saveConfig(config)
    }

    // 始终写入消息到 chatStore（只有 contactName 匹配的消息才返回）
    if (incoming.length > 0) {
      const chatStore = useChatStore.getState()
      for (const message of incoming) {
        if (!message.contactName) continue
        // contactName 来自后端匹配（如果有 contactProfiles）
        chatStore.appendIMessageIncoming({
          id: message.sourceRowId || message.id,
          text: message.text,
          handle: message.handle,
          date: message.date,
        }, message.contactName)  // 传入 contactName 用于归类会话

        const isCommand = message.text.trim().startsWith('/')
        if (config.enabled && (autoReplyEnabled || isCommand)) {
          void requestAutoReply(message)
        } else if (config.enabled && config.draftReply) {
          const draft = await generateDraft(message)
          const targetContact = message.contactName || message.handle || '未知联系人'

          if (draft) {
            chatStore.pushIMessageDraft(targetContact, draft)
          }
        }
      }

      setStatus('connected', autoReplyEnabled ? `捕获到 ${incoming.length} 条新消息，自动回复处理中` : `捕获到 ${incoming.length} 条新消息`)
      uiUpdateCallback?.()
    } else if ((data.scannedCount ?? 0) > 0) {
      setStatus(config.enabled ? 'connected' : 'idle', config.enabled ? `扫描到 ${data.scannedCount} 条记录` : 'iMessage 未启用')
    } else {
      setStatus(config.enabled ? 'connected' : 'idle')
    }
  } catch {
    setStatus('error', '无法连接到后端 iMessage 监听服务')
  }
}

export function startIMessageService(): void {
  disposed = false
  const runId = ++serviceRunId
  if (pollingTimer) {
    clearInterval(pollingTimer)
    pollingTimer = null
  }

  const init = async () => {
    await refreshConfigFromServer()
    if (disposed || runId !== serviceRunId) return
    if (!config.enabled) {
      setStatus('idle', 'iMessage 未启用')
      return
    }

    const ready = await primeCursor()
    if (disposed || runId !== serviceRunId || !ready) return
    await poll()

    const intervalMs = Math.max(1, Math.min(60, config.frequency)) * 1000
    pollingTimer = setInterval(() => {
      if (!disposed && runId === serviceRunId) poll()
    }, intervalMs)
  }

  init()

  setStatus(config.enabled ? 'scanning' : 'idle', config.enabled ? 'iMessage 服务启动中...' : 'iMessage 未启用')
}

export function stopIMessageService(): void {
  disposed = true
  serviceRunId++
  if (pollingTimer) {
    clearInterval(pollingTimer)
    pollingTimer = null
  }
  setStatus('idle')
}

export function restartIMessageService(): void {
  stopIMessageService()
  startIMessageService()
}

export function isIMessageServiceRunning(): boolean {
  return pollingTimer !== null && !disposed
}
