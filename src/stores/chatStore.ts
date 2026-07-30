import { create } from 'zustand'
import type { Conversation, Message, MessageContent, ContentPart, ActionState, DiffRejection } from '@/types'
import { streamChat } from '@/utils/streamChat'
import { conversationApi, actionApi } from '@/utils/api'
import { saveImageToServer, saveMediaToServer, getMediaUrl, isImageFile, generateMedia, detectImageIntent, detectVideoIntent } from '@/utils/media'
import { useModelStore } from './modelStore'
import { useDraftStore } from './draftStore'

let nextId = 1
const uid = () => `id-${nextId++}-${Date.now()}`
const IMESSAGE_CONVERSATION_PREFIX = 'imessage-'

function encodeIMessageHandle(handle: string): string {
  const normalized = handle.trim() || 'unknown'
  return btoa(unescape(encodeURIComponent(normalized)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

export function isIMessageConversationId(id: string): boolean {
  return id.startsWith(IMESSAGE_CONVERSATION_PREFIX)
}

export function imessageConversationId(handle: string): string {
  return `${IMESSAGE_CONVERSATION_PREFIX}${encodeIMessageHandle(handle)}`
}

// 用于取消正在进行的流式请求
let currentAbortController: AbortController | null = null

function stripActionProposalText(text: string, fallback = '已生成修改建议。'): string {
  const withoutFencedDiff = text.replace(/```diff\s*\n[\s\S]*?```/g, '').trim()
  const bareDiffStart = withoutFencedDiff.search(/^---\s+[^\n]+\n\+\+\+\s+[^\n]+\n@@/m)
  const withoutDiff = bareDiffStart >= 0 ? withoutFencedDiff.slice(0, bareDiffStart).trim() : withoutFencedDiff
  const cleaned = withoutDiff.replace(/```(?:json|roven-action)?\s*\{[\s\S]*?"action"\s*:\s*"replace"[\s\S]*?\}\s*```/g, '').trim()
    .replace(/^\s*\{[\s\S]*?"action"\s*:\s*"replace"[\s\S]*?\}\s*$/g, '')
    .trim()
  return cleaned || fallback
}

function containsActionProposalText(text: string): boolean {
  return /```diff\s*\n[\s\S]*?```/g.test(text)
    || /^---\s+[^\n]+\n\+\+\+\s+[^\n]+\n@@/m.test(text)
    || /^\s*\{[\s\S]*?"action"\s*:\s*"replace"[\s\S]*?\}\s*$/g.test(text)
}

function formatDiffRejection(rejection?: DiffRejection): string {
  if (!rejection?.errors?.length && !rejection?.diagnostics?.length) {
    return '生成的修改建议未通过校验，未创建可应用 diff。'
  }

  const reasonLabel = {
    'parse-failed': '解析失败',
    'validation-failed': '安全校验失败',
    'detection-error': '检测失败',
  }[rejection.reason] ?? '校验失败'
  const details = rejection.diagnostics?.length
    ? rejection.diagnostics.slice(0, 4).map((diagnostic) => {
        const location = diagnostic.filePath ? `${diagnostic.filePath}: ` : ''
        const hint = diagnostic.hint ? `\n  建议：${diagnostic.hint}` : ''
        return `- [${diagnostic.code}] ${location}${diagnostic.message}${hint}`
      }).join('\n')
    : rejection.errors.slice(0, 4).map(error => `- ${error}`).join('\n')

  return `生成的修改建议未通过校验，未创建可应用 diff。\n\n原因：${reasonLabel}\n${details}`
}

function normalizeIMessageRole(role: Message['role'], content: MessageContent): Message['role'] {
  if (typeof content !== 'string') return role
  return content.trim().startsWith('📩') ? 'user' : 'assistant'
}

interface ChatState {
  conversations: Conversation[]
  currentId: string | null
  isStreaming: boolean
  isLoading: boolean

  // derived
  currentConversation: () => Conversation | undefined

  // actions
  loadConversations: () => Promise<void>
  createConversation: () => Promise<void>
  switchConversation: (id: string) => void
  deleteConversation: (id: string) => Promise<void>
  sendMessage: (content: string, options?: { webSearchMode?: 'off' | 'force' | 'auto' }) => Promise<void>
  stopConversation: () => void
  updateMessageAction: (messageId: string, action: ActionState | undefined) => void
  ensureIMessageConversation: (handle: string) => Promise<string>
  appendIMessageIncoming: (message: { id: number; text: string; handle: string | null; date: string | null }, contactName?: string) => Promise<string>
  appendIMessageOutgoing: (message: { text: string; handle: string | null; date?: string | null }) => Promise<string>
  pushIMessageDraft: (handle: string, draft: string) => Promise<void>
  clearIMessageDraft: (handle: string) => Promise<void>
  mergeIMessageContactConversations: (contact: { name: string; phones?: string[]; emails?: string[] }) => Promise<void>
  deleteIMessageContactConversations: (contact: { name: string; phones?: string[]; emails?: string[] }) => Promise<void>
}

export const useChatStore = create<ChatState>((set, get) => ({
  conversations: [],
  currentId: null,
  isStreaming: false,
  isLoading: false,

  currentConversation: () => {
    const { conversations, currentId } = get()
    return conversations.find((c) => c.id === currentId)
  },

  loadConversations: async () => {
    set({ isLoading: true })
    try {
      // 获取所有对话列表
      const apiConversations = await conversationApi.list()

      // 为每个对话加载消息
      const conversations: Conversation[] = await Promise.all(
        apiConversations.map(async (conv) => {
          try {
            const detail = await conversationApi.get(conv.id)
            const isIMessageConversation = isIMessageConversationId(detail.id)
            return {
              id: detail.id,
              title: detail.title,
              messages: detail.messages.map((m) => ({
                id: m.id,
                role: isIMessageConversation ? normalizeIMessageRole(m.role, m.content) : m.role,
                content: m.content,
                thinking: m.thinking || undefined,
                action: m.action,
                timestamp: new Date(m.created_at).getTime(),
              })),
              kind: isIMessageConversation ? 'imessage' : 'chat',
              createdAt: new Date(conv.created_at).getTime(),
              updatedAt: new Date(conv.updated_at).getTime(),
            }
          } catch {
            // 如果加载失败，返回空消息的对话
            return {
              id: conv.id,
              title: conv.title,
              messages: [],
              kind: isIMessageConversationId(conv.id) ? 'imessage' : 'chat',
              createdAt: new Date(conv.created_at).getTime(),
              updatedAt: new Date(conv.updated_at).getTime(),
            }
          }
        })
      )

      set({
        conversations,
        currentId: conversations[0]?.id ?? null,
        isLoading: false,
      })
    } catch (err) {
      console.error('Failed to load conversations:', err)
      set({ isLoading: false })
    }
  },

  createConversation: async () => {
    const id = uid()
    const conv: Conversation = {
      id,
      title: '新对话',
      messages: [],
      kind: 'chat',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    // 先更新本地状态
    set((s) => ({
      conversations: [conv, ...s.conversations],
      currentId: id,
    }))

    // 同步到后端
    try {
      await conversationApi.create(id, '新对话')
    } catch (err) {
      console.error('Failed to create conversation:', err)
    }
  },

  switchConversation: (id) => {
    set({ currentId: id })
  },

  deleteConversation: async (id) => {
    if (isIMessageConversationId(id)) return

    const { currentId, conversations } = get()
    const filtered = conversations.filter((c) => c.id !== id)
    const nextCurrentId = currentId === id ? filtered[0]?.id ?? null : currentId

    // 先更新本地状态
    set({
      conversations: filtered,
      currentId: nextCurrentId,
    })

    const draftStore = useDraftStore.getState()
    draftStore.removeConversationDraft(id)
    if (currentId === id) {
      draftStore.setCurrentDraft(nextCurrentId)
    }

    // 同步到后端
    try {
      await conversationApi.delete(id)
    } catch (err) {
      console.error('Failed to delete conversation:', err)
    }
  },

  sendMessage: async (content, sendOptions) => {
    let { currentId, conversations } = get()

    // 没有会话时自动创建
    if (!currentId) {
      const id = uid()
      const conv: Conversation = {
        id,
        title: '新对话',
        messages: [],
        kind: 'chat',
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      set((s) => ({
        conversations: [conv, ...s.conversations],
        currentId: id,
      }))
      currentId = id
      conversations = get().conversations

      // 同步创建对话到后端
      try {
        await conversationApi.create(id, '新对话')
      } catch (err) {
        console.error('Failed to create conversation:', err)
      }
    }

    // 检查图片附件，构建多模态内容
    const { currentAttachedFiles } = useDraftStore.getState()
    const imageFiles = currentAttachedFiles.filter(f => isImageFile(f.name) && f.dataUrl)
    let userContent: MessageContent = content

    if (imageFiles.length > 0) {
      const parts: ContentPart[] = []
      // 先加图片
      for (const img of imageFiles) {
        parts.push({ type: 'image_url', image_url: { url: img.dataUrl! } })
      }
      // 再加文字（如果有）
      if (content.trim()) {
        parts.push({ type: 'text', text: content })
      }
      userContent = parts

      // 异步保存图片到服务器（不阻塞发送）
      for (const img of imageFiles) {
        saveImageToServer(img.dataUrl!, img.name).catch(err => {
          console.error('[chatStore] failed to save image:', err)
        })
      }
    }

    const userMsg: Message = {
      id: uid(),
      role: 'user',
      content: userContent,
      timestamp: Date.now(),
    }

    const assistantMsg: Message = {
      id: uid(),
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
    }

    const title = conversations.find((c) => c.id === currentId)?.messages.length === 0
      ? content.slice(0, 30) || '新对话'
      : undefined

    // append user msg + placeholder assistant msg
    set({
      isStreaming: true,
      conversations: conversations
        .map((c) =>
          c.id === currentId
            ? {
                ...c,
                title: title ?? c.title,
                messages: [...c.messages, userMsg, assistantMsg],
                updatedAt: Date.now(),
              }
            : c
        )
        .sort((a, b) => b.updatedAt - a.updatedAt),
    })

    // 同步用户消息到后端
    try {
      await conversationApi.addMessage(currentId!, {
        messageId: userMsg.id,
        role: 'user',
        content,
      })

      // 同步助手占位消息
      await conversationApi.addMessage(currentId!, {
        messageId: assistantMsg.id,
        role: 'assistant',
        content: '',
      })

      // 如果标题更新了，同步到后端
      if (title) {
        await conversationApi.update(currentId!, title)
      }
    } catch (err) {
      console.error('Failed to sync messages:', err)
    }

    // ─── Action 意图检测 ───
    const { projectFolder } = useDraftStore.getState()
    if (projectFolder?.folderPath) {
      try {
        const actionRes = await actionApi.propose(projectFolder.folderPath, content)
        if (actionRes.success && actionRes.data) {
          const { intent, plan } = actionRes.data

          if (intent.type === 'ambiguous' && intent.ambiguousSymbols) {
            // 歧义：让用户选择
            const actionState: ActionState = {
              type: 'ambiguous',
              oldName: intent.oldName!,
              newName: intent.newName!,
              symbols: intent.ambiguousSymbols,
              status: 'pending',
            }
            set((s) => ({
              isStreaming: false,
              conversations: s.conversations.map((c) =>
                c.id === currentId
                  ? {
                      ...c,
                      messages: c.messages.map((m) =>
                        m.id === assistantMsg.id ? { ...m, content: `找到 ${intent.ambiguousSymbols!.length} 个同名符号 "${intent.oldName}"`, action: actionState } : m
                      ),
                    }
                  : c
              ),
            }))
            conversationApi.updateMessage(currentId!, assistantMsg.id, {
              content: `找到 ${intent.ambiguousSymbols!.length} 个同名符号 "${intent.oldName}"`,
              action: actionState,
            }).catch(err => console.error('Failed to persist ambiguous action:', err))
            return
          }

          if (intent.type === 'rename' && plan) {
            // Rename：展示 proposal
            const actionState: ActionState = {
              type: 'proposal',
              source: 'rename',
              planId: plan.id,
              oldName: intent.oldName!,
              newName: intent.newName!,
              risk: plan.risk,
              riskReasons: plan.impact.riskReasons || [],
              definitions: plan.impact.definitions || 0,
              references: plan.impact.references || 0,
              files: plan.impact.files,
              diffs: plan.patches.map((p) => ({
                filePath: p.filePath,
                before: p.originalContent,
                after: p.modifiedContent,
                edits: p.edits,
              })),
              status: 'pending',
            }
            set((s) => ({
              isStreaming: false,
              conversations: s.conversations.map((c) =>
                c.id === currentId
                  ? {
                      ...c,
                      messages: c.messages.map((m) =>
                        m.id === assistantMsg.id ? { ...m, content: `重命名 ${intent.oldName} → ${intent.newName}`, action: actionState } : m
                      ),
                    }
                  : c
              ),
            }))
            conversationApi.updateMessage(currentId!, assistantMsg.id, {
              content: `重命名 ${intent.oldName} → ${intent.newName}`,
              action: actionState,
            }).catch(err => console.error('Failed to persist rename action:', err))
            return
          }

          // query 或 ai_edit → 继续走普通聊天
        }
      } catch (err) {
        // Action API 失败时降级到普通聊天
        console.warn('[Action] Propose failed, falling back to chat:', err)
      }
    }

    // 创建 AbortController 用于取消请求
    const abortController = new AbortController()
    currentAbortController = abortController

    // 获取当前模型配置
    const { localModel, localModels, activeModel, onlineModels, providers } = useModelStore.getState()

    console.log(`[chatStore] ActiveModel:`, activeModel)
    console.log(`[chatStore] OnlineModels:`, onlineModels.map(m => ({ id: m.id, provider: m.provider, modelName: m.modelName })))
    console.log(`[chatStore] Providers:`, Object.keys(providers))

    const onlineEntry = activeModel.source === 'online'
      ? onlineModels.find(m => m.id === activeModel.ref)
      : undefined
    const provider = onlineEntry ? providers[onlineEntry.provider] : undefined
    const isOnline = !!onlineEntry && !!provider && !!provider.baseUrl

    // 本地模型：优先使用 localModel，如果为空则从 localModels 中获取第一个
    const defaultLocalModel = localModels.length > 0 ? localModels[0].name : 'gemma4:26b'
    const model = isOnline ? onlineEntry!.modelName : (localModel || defaultLocalModel)

    console.log(`[chatStore] Model selection: isOnline=${isOnline}, onlineEntry=${onlineEntry ? 'found' : 'not found'}, provider=${provider ? 'found' : 'not found'}, selectedModel="${model}"`)

    // 构建消息历史（不含当前 assistant 占位）
    // 限制历史长度，避免 Prefill 过慢
    const MAX_HISTORY_MESSAGES = 6  // 最多保留最近 6 条消息（3 轮对话）
    const MAX_HISTORY_CHARS = 4000  // 最多 4000 字符
    const conv = get().conversations.find((c) => c.id === currentId)
    const allMessages = (conv?.messages ?? [])
      .filter((m) => m.id !== assistantMsg.id)
      .map((m) => ({ role: m.role, content: m.content }))

    // 截断历史：保留最近的消息，但不超过字符限制
    let historyMessages = allMessages.slice(-MAX_HISTORY_MESSAGES)
    let totalChars = historyMessages.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0)
    while (totalChars > MAX_HISTORY_CHARS && historyMessages.length > 2) {
      // 移除最旧的消息（保留第一条 user 消息作为上下文）
      historyMessages = [historyMessages[0], ...historyMessages.slice(2)]
      totalChars = historyMessages.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0)
    }

    // 获取项目路径（如果有关联项目，上面已声明 projectFolder）
    const projectPath = projectFolder?.folderPath

    // ─── 图片/视频生成意图检测 ───
    const isImageGen = isOnline && detectImageIntent(content) && provider!.endpoints?.images
    const isVideoGen = isOnline && detectVideoIntent(content) && provider!.endpoints?.videos

    // 在 if/else 之前声明，两个分支都需要
    let finalContent = ''
    let finalThinking = ''

    if (isImageGen || isVideoGen) {
      const endpoint = isImageGen ? provider!.endpoints!.images! : provider!.endpoints!.videos!
      const genModel = isImageGen
        ? (provider!.endpointModels?.images || model)
        : (provider!.endpointModels?.videos || model)

      // 先显示等待提示
      const waitingMsg = isImageGen ? '🎨 正在生成图片...' : '🎬 正在生成视频，请稍候（可能需要几分钟）...'
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === currentId
            ? {
                ...c,
                messages: c.messages.map((m) =>
                  m.id === assistantMsg.id ? { ...m, content: waitingMsg } : m
                ),
              }
            : c
        ),
      }))

      try {
        const genSettings = useDraftStore.getState().genSettings
        // 视频生成：num_frames 必须 ≤441 且满足 8n+1 规则
        const frameRate = genSettings.frameRate
        const rawFrames = (genSettings.duration ?? 5) * frameRate
        // 对齐到 8n+1 且 ≤441
        const numFrames = Math.min(441, Math.round(rawFrames / 8) * 8 + 1)
        const results = await generateMedia({
          type: isImageGen ? 'images' : 'videos',
          prompt: content,
          model: genModel,
          baseUrl: provider!.baseUrl,
          apiKey: provider!.apiKey || '',
          endpoint,
          size: genSettings.quality,
          ratio: genSettings.aspectRatio,
          numFrames: isVideoGen ? numFrames : undefined,
          frameRate: isVideoGen ? frameRate : undefined,
        })

        // 构建助手回复：保存到本地 ~/.roven/files/images|videos
        let generatedContent = ''
        for (const result of results) {
          const url = result.url || ''
          if (!url) continue
          try {
            // 下载远程 URL 并保存到本地 images 或 videos 目录
            const localPath = await saveMediaToServer({ url })
            const displayUrl = getMediaUrl(localPath)
            generatedContent += isImageGen
              ? `![generated](${displayUrl})\n\n`
              : `![video](${displayUrl})\n\n`
          } catch (err) {
            console.warn('[chatStore] Failed to save media locally, using URL:', err)
            // 下载失败时降级为线上 URL
            generatedContent += isImageGen
              ? `![generated](${url})\n\n`
              : `![video](${url})\n\n`
          }
        }

        finalContent = generatedContent || '生成完成，但未返回结果。'
        finalThinking = ''

        // 更新 UI
        set((s) => ({
          isStreaming: false,
          conversations: s.conversations.map((c) =>
            c.id === currentId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsg.id ? { ...m, content: finalContent } : m
                  ),
                }
              : c
          ),
        }))

        // 持久化到数据库
        try {
          await conversationApi.updateMessage(currentId!, assistantMsg.id, {
            content: finalContent,
          })
        } catch (err) {
          console.error('[chatStore] Failed to persist generated content:', err)
        }
      } catch (err: any) {
        finalContent = `⚠️ 生成失败：${err?.message ?? '未知错误'}`
        set((s) => ({
          isStreaming: false,
          conversations: s.conversations.map((c) =>
            c.id === currentId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsg.id ? { ...m, content: finalContent } : m
                  ),
                }
              : c
          ),
        }))
      }
    } else {
    // ─── 普通聊天：流式读取 ───
    let sseAction: ActionState | undefined
    let sseDiffRejection: DiffRejection | undefined

    try {
      const streamOptions = isOnline
        ? { provider: 'openai' as const, baseUrl: provider!.baseUrl, apiKey: provider!.apiKey, endpoint: provider!.endpoints?.chat || '/chat/completions', webSearchMode: sendOptions?.webSearchMode }
        : { provider: 'ollama' as const, webSearchMode: sendOptions?.webSearchMode }

      // 用 rAF 合并高频 chunk，每帧只更新一次 UI
      let pendingContent = ''
      let pendingThinking = ''
      let rafId: number | null = null

      const flushUpdate = () => {
        if (!pendingContent && !pendingThinking) return
        const addContent = pendingContent
        const addThinking = pendingThinking
        pendingContent = ''
        pendingThinking = ''
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === currentId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsg.id
                      ? {
                          ...m,
                          content: m.content + addContent,
                          thinking: (m.thinking ?? '') + addThinking,
                          status: undefined,
                        }
                      : m
                  ),
                  updatedAt: Date.now(),
                }
              : c
          ),
        }))
      }

      for await (const chunk of streamChat(historyMessages, model, streamOptions, abortController.signal, projectPath)) {
        if (chunk.status) {
          set((s) => ({
            conversations: s.conversations.map((c) =>
              c.id === currentId
                ? {
                    ...c,
                    messages: c.messages.map((m) =>
                      m.id === assistantMsg.id ? { ...m, status: chunk.status } : m
                    ),
                    updatedAt: Date.now(),
                  }
                : c
            ),
          }))
        }
        if (chunk.content) {
          finalContent += chunk.content
          pendingContent += chunk.content
        }
        if (chunk.thinking) {
          finalThinking += chunk.thinking
          pendingThinking += chunk.thinking
        }
        if (chunk.action) {
          sseAction = chunk.action
        }
        if (chunk.diffRejection) {
          sseDiffRejection = chunk.diffRejection
        }

        if (rafId === null) {
          rafId = requestAnimationFrame(() => {
            rafId = null
            flushUpdate()
          })
        }
      }
      // 流结束后 flush 剩余内容
      if (rafId !== null) cancelAnimationFrame(rafId)
      flushUpdate()

      // 如果 SSE 携带了 action（investigate diff 提案），设置到消息上
      if (sseAction) {
        const displayContent =
          sseAction.type === 'proposal' && sseAction.source === 'fix' && typeof finalContent === 'string'
            ? stripActionProposalText(finalContent)
            : finalContent
        finalContent = displayContent
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === currentId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsg.id
                      ? {
                          ...m,
                          content: displayContent,
                          action: sseAction,
                        }
                      : m
                  ),
                }
              : c
          ),
        }))
      } else if (projectPath && containsActionProposalText(finalContent)) {
        finalContent = stripActionProposalText(finalContent, formatDiffRejection(sseDiffRejection))
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === currentId
              ? {
                  ...c,
                  messages: c.messages.map((m) =>
                    m.id === assistantMsg.id
                      ? { ...m, content: finalContent }
                      : m
                  ),
                }
              : c
          ),
        }))
      }
    } catch (err: any) {
      // 如果是用户主动取消，不显示错误
      if (err.name === 'AbortError') {
        // 取消时删除助手占位消息
        set((s) => ({
          conversations: s.conversations.map((c) =>
            c.id === currentId
              ? {
                  ...c,
                  messages: c.messages.filter((m) => m.id !== assistantMsg.id),
                }
              : c
          ),
        }))

        // 只删除当前这条助手消息，保留历史
        try {
          await conversationApi.deleteMessage(currentId!, assistantMsg.id)
        } catch (e) {
          console.error('Failed to cleanup after abort:', e)
        }

        return
      }
      // 错误时在 assistant 消息中显示错误信息
      const errorMsg = err?.message ?? '通信失败'
      finalContent = `⚠️ ${errorMsg}`
      set((s) => ({
        conversations: s.conversations.map((c) =>
          c.id === currentId
            ? {
                ...c,
                messages: c.messages.map((m) =>
                  m.id === assistantMsg.id
                    ? { ...m, content: finalContent }
                    : m
                ),
              }
            : c
        ),
      }))
    } finally {
      currentAbortController = null
      set({ isStreaming: false })

      // 流式完成后，更新后端的助手消息
      if (finalContent || finalThinking) {
        try {
          await conversationApi.updateMessage(currentId!, assistantMsg.id, {
            content: finalContent,
            thinking: finalThinking || undefined,
            action: sseAction ?? undefined,
          })
        } catch (err) {
          console.error('Failed to update assistant message:', err)
        }
      }
    }
    } // end else (normal chat)
  },

  ensureIMessageConversation: async (handle) => {
    const title = `iMessage · ${handle || '未知联系人'}`
    const id = imessageConversationId(handle || 'unknown')
    const existing = get().conversations.find((c) => c.id === id)
    if (existing) return id

    const conv: Conversation = {
      id,
      title,
      messages: [],
      kind: 'imessage',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    set((s) => ({
      conversations: [conv, ...s.conversations],
      currentId: id,
    }))
    useDraftStore.getState().setCurrentDraft(id)

    try {
      await conversationApi.create(id, title)
    } catch (err) {
      // 如果后端已存在但前端尚未加载到，继续按本地会话处理。
      console.error('Failed to create iMessage conversation:', err)
    }
    return id
  },

  appendIMessageIncoming: async (message, contactName?: string) => {
    if (/^(NSAttributedString|NSString|NSObject|NSDictionary|NSKeyedArchiver)$/i.test(message.text.trim())) {
      return get().ensureIMessageConversation(message.handle || '未知联系人')
    }

    // 用 contactName 归类会话（如果提供），否则用 handle
    const conversationKey = contactName || message.handle || '未知联系人'
    const handle = message.handle || '未知联系人'
    const conversationId = await get().ensureIMessageConversation(conversationKey)

    const msgId = `imsg-${message.id}`
    // 显示：如果是 contactName，显示 "contactName (handle)"；否则显示 "handle"
    const displayName = contactName && contactName !== handle ? `${contactName} (${handle})` : handle
    const content = `📩 ${displayName}: ${message.text}`
    const timestamp = message.date ? new Date(message.date).getTime() : Date.now()

    set((s) => ({
      currentId: conversationId,
      conversations: s.conversations.map((c) => {
        if (c.id !== conversationId) return c
        if (c.messages.some((m) => m.id === msgId)) return c
        return {
          ...c,
          updatedAt: Date.now(),
          messages: [
            ...c.messages,
            {
              id: msgId,
              role: 'user',
              content,
              timestamp,
            },
          ],
        }
      }),
    }))
    useDraftStore.getState().setCurrentDraft(conversationId)

    try {
      await conversationApi.addMessage(conversationId, {
        messageId: msgId,
        role: 'user',
        content,
      })
    } catch (err) {
      console.error('Failed to persist iMessage incoming message:', err)
    }

    return conversationId
  },

  appendIMessageOutgoing: async (message) => {
    const handle = message.handle || '未知联系人'
    const conversationId = await get().ensureIMessageConversation(handle)
    const msgId = `imsg-out-${Date.now()}-${Math.random().toString(36).slice(2)}`
    const timestamp = message.date ? new Date(message.date).getTime() : Date.now()

    set((s) => ({
      currentId: conversationId,
      conversations: s.conversations.map((c) => {
        if (c.id !== conversationId) return c
        return {
          ...c,
          updatedAt: Date.now(),
          messages: [
            ...c.messages,
            {
              id: msgId,
              role: 'assistant',
              content: message.text,
              timestamp,
            },
          ],
        }
      }),
    }))
    useDraftStore.getState().setCurrentDraft(conversationId)

    try {
      await conversationApi.addMessage(conversationId, {
        messageId: msgId,
        role: 'assistant',
        content: message.text,
      })
    } catch (err) {
      console.error('Failed to persist iMessage outgoing message:', err)
    }

    return conversationId
  },

  pushIMessageDraft: async (handle, draft) => {
    const conversationId = await get().ensureIMessageConversation(handle || 'unknown')
    set({ currentId: conversationId })
    const draftStore = useDraftStore.getState()
    draftStore.setCurrentDraft(conversationId)
    draftStore.updateInputText(draft)
    await draftStore.saveDraftImmediate()
  },

  clearIMessageDraft: async (handle) => {
    const conversationId = await get().ensureIMessageConversation(handle || 'unknown')
    const draftStore = useDraftStore.getState()
    draftStore.setCurrentDraft(conversationId)
    draftStore.updateInputText('')
    await draftStore.saveDraftImmediate()
  },

  mergeIMessageContactConversations: async (contact) => {
    const name = contact.name.trim()
    if (!name) return
    const targetId = imessageConversationId(name)
    const aliases = [name, ...(contact.phones ?? []), ...(contact.emails ?? [])]
      .map(item => item.trim())
      .filter(Boolean)
    const sourceIds = Array.from(new Set(aliases.map(imessageConversationId)))
      .filter(id => id !== targetId)
    if (sourceIds.length === 0) return

    try {
      await conversationApi.mergeIMessageConversations({
        targetId,
        targetTitle: `iMessage · ${name}`,
        sourceIds,
      })

      set((s) => {
        const target = s.conversations.find(c => c.id === targetId)
        const sources = s.conversations.filter(c => sourceIds.includes(c.id))
        const mergedMessages = sources.flatMap(c => c.messages)
        const filtered = s.conversations.filter(c => !sourceIds.includes(c.id))
        if (target) {
          return {
            conversations: filtered.map(c => c.id === targetId
              ? {
                  ...c,
                  title: `iMessage · ${name}`,
                  messages: [...c.messages, ...mergedMessages]
                    .filter((message, index, arr) => arr.findIndex(item => item.id === message.id) === index)
                    .sort((a, b) => a.timestamp - b.timestamp),
                  updatedAt: Date.now(),
                }
              : c),
            currentId: s.currentId && sourceIds.includes(s.currentId) ? targetId : s.currentId,
          }
        }

        return {
          conversations: [
            {
              id: targetId,
              title: `iMessage · ${name}`,
              messages: mergedMessages.sort((a, b) => a.timestamp - b.timestamp),
              kind: 'imessage',
              createdAt: Date.now(),
              updatedAt: Date.now(),
            },
            ...filtered,
          ],
          currentId: s.currentId && sourceIds.includes(s.currentId) ? targetId : s.currentId,
        }
      })
    } catch (err) {
      console.error('Failed to merge iMessage conversations:', err)
    }
  },

  deleteIMessageContactConversations: async (contact) => {
    const name = contact.name.trim()
    if (!name) return

    const aliases = [name, ...(contact.phones ?? []), ...(contact.emails ?? [])]
      .map(item => item.trim())
      .filter(Boolean)
    const localIds = Array.from(new Set(aliases.map(imessageConversationId)))
    let idsToRemove = localIds

    try {
      const result = await conversationApi.deleteIMessageContactConversations(contact)
      idsToRemove = Array.from(new Set([
        ...localIds,
        ...(result.requestedIds ?? []),
        ...(result.deletedIds ?? []),
      ]))
    } catch (err) {
      console.error('Failed to delete iMessage contact conversations:', err)
      throw err
    }

    const idSet = new Set(idsToRemove)
    const { currentId } = get()
    set((s) => {
      const conversations = s.conversations.filter(c => !idSet.has(c.id))
      return {
        conversations,
        currentId: s.currentId && idSet.has(s.currentId) ? conversations[0]?.id ?? null : s.currentId,
      }
    })

    const nextCurrentId = currentId && idSet.has(currentId)
      ? get().conversations[0]?.id ?? null
      : currentId
    const draftStore = useDraftStore.getState()
    idsToRemove.forEach(id => draftStore.removeConversationDraft(id))
    if (currentId && idSet.has(currentId)) {
      draftStore.setCurrentDraft(nextCurrentId)
    }
  },

  stopConversation: () => {
    // 只需取消正在进行的请求
    // sendMessage 的 AbortError catch 和 finally 块会处理后续清理：
    // - 移除助手占位消息
    // - 重新同步用户消息到后端
    // - 设置 isStreaming = false
    if (currentAbortController) {
      currentAbortController.abort()
      currentAbortController = null
    }
  },

  updateMessageAction: (messageId, action) => {
    const currentMessage = get().conversations
      .find((c) => c.id === get().currentId)
      ?.messages.find((m) => m.id === messageId)

    set((s) => ({
      conversations: s.conversations.map((c) =>
        c.id === s.currentId
          ? {
              ...c,
              messages: c.messages.map((m) =>
                m.id === messageId ? { ...m, action } : m
              ),
            }
          : c
      ),
    }))

    if (get().currentId && currentMessage && typeof currentMessage.content === 'string') {
      conversationApi.updateMessage(get().currentId!, messageId, {
        content: currentMessage.content,
        thinking: currentMessage.thinking,
        action: action ?? null,
      }).catch(err => console.error('Failed to persist message action:', err))
    }
  },
}))
