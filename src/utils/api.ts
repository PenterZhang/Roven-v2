import type { ActionState } from '@/types'

const API_BASE = 'http://localhost:3900/api'

// 对话相关接口
export interface ApiConversation {
  id: string
  title: string
  created_at: string
  updated_at: string
}

export interface ApiMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  thinking?: string | null
  action?: ActionState
  created_at: string
}

export interface ApiConversationDetail extends ApiConversation {
  messages: ApiMessage[]
}

export interface ApiDraft {
  input_text: string
  attached_files: Array<{ id: string; name: string; size: string }>
}

// 通用请求方法
async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(`${API_BASE}${url}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  })

  if (!resp.ok) {
    const error = await resp.json().catch(() => ({ error: 'Unknown error' }))
    throw new Error(error.error || `HTTP ${resp.status}`)
  }

  return resp.json()
}

// 对话 API
export const conversationApi = {
  // 获取所有对话
  list(): Promise<ApiConversation[]> {
    return request('/conversations')
  },

  // 获取单个对话及消息
  get(id: string): Promise<ApiConversationDetail> {
    return request(`/conversations/${id}`)
  },

  // 创建对话
  create(id: string, title?: string): Promise<ApiConversation> {
    return request('/conversations', {
      method: 'POST',
      body: JSON.stringify({ id, title }),
    })
  },

  // 更新对话标题
  update(id: string, title: string): Promise<ApiConversation> {
    return request(`/conversations/${id}`, {
      method: 'PUT',
      body: JSON.stringify({ title }),
    })
  },

  // 删除对话
  delete(id: string): Promise<{ success: boolean }> {
    return request(`/conversations/${id}`, {
      method: 'DELETE',
    })
  },

  mergeIMessageConversations(data: {
    targetId: string
    targetTitle: string
    sourceIds: string[]
  }): Promise<{ success: boolean; merged: number }> {
    return request('/conversations/imessage/merge', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },

  deleteIMessageContactConversations(data: {
    name: string
    phones?: string[]
    emails?: string[]
  }): Promise<{ success: boolean; deletedIds: string[]; requestedIds?: string[] }> {
    return request('/conversations/imessage/contact', {
      method: 'DELETE',
      body: JSON.stringify(data),
    })
  },

  // 添加消息
  addMessage(
    conversationId: string,
    message: { messageId: string; role: string; content: string; thinking?: string; action?: ActionState | null }
  ): Promise<ApiMessage> {
    return request(`/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: JSON.stringify(message),
    })
  },

  // 更新消息（用于流式更新完成后）
  updateMessage(
    conversationId: string,
    messageId: string,
    data: { content?: string; thinking?: string; action?: ActionState | null }
  ): Promise<ApiMessage> {
    return request(`/conversations/${conversationId}/messages/${messageId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  },

  // 删除对话的所有消息
  clearMessages(conversationId: string): Promise<{ success: boolean }> {
    return request(`/conversations/${conversationId}/messages`, {
      method: 'DELETE',
    })
  },

  // 删除单条消息
  deleteMessage(conversationId: string, messageId: string): Promise<{ success: boolean }> {
    return request(`/conversations/${conversationId}/messages/${messageId}`, {
      method: 'DELETE',
    })
  },

  // 获取草稿
  getDraft(conversationId: string): Promise<ApiDraft> {
    return request(`/conversations/${conversationId}/draft`)
  },

  // 保存草稿
  saveDraft(
    conversationId: string,
    draft: { input_text: string; attached_files?: Array<{ id: string; name: string; size: string }> }
  ): Promise<{ success: boolean }> {
    return request(`/conversations/${conversationId}/draft`, {
      method: 'PUT',
      body: JSON.stringify(draft),
    })
  },

  // 删除草稿
  deleteDraft(conversationId: string): Promise<{ success: boolean }> {
    return request(`/conversations/${conversationId}/draft`, {
      method: 'DELETE',
    })
  },
}

// Action Layer API（代码修改 v2）

export interface FilePatch {
  filePath: string
  originalContent: string
  modifiedContent: string
  edits: Array<{ oldText: string; newText: string }>
}

export interface PatchPlan {
  id: string
  source: 'runtime' | 'llm'
  patches: FilePatch[]
  risk: 'low' | 'medium' | 'high'
  impact: {
    files: string[]
    referenceCount: number
    definitions: number
    references: number
    riskReasons: string[]
  }
  snapshotId?: string
  status: 'pending' | 'applied' | 'rolled_back'
  createdAt: number
}

export interface ConfidenceResult {
  type: 'query' | 'rename' | 'ambiguous' | 'ai_edit' | 'runtime_refactor'
  confidence: number
  oldName?: string
  newName?: string
  symbolId?: number
  symbolFile?: string
  symbolLine?: number
  ambiguousSymbols?: Array<{ id: number; name: string; kind: string; file: string; line: number }>
  reason?: string
}

export const actionApi = {
  /** 提议修改（合并 classify + rename） */
  propose(rootPath: string, message: string): Promise<{
    success: boolean
    data?: { intent: ConfidenceResult; plan?: PatchPlan }
    error?: string
  }> {
    return request('/action/propose', {
      method: 'POST',
      body: JSON.stringify({ rootPath, message }),
    })
  },

  /** 歧义选择后执行 rename */
  selectSymbol(rootPath: string, symbolFile: string, symbolLine: number, newName: string): Promise<{
    success: boolean
    data?: { plan: PatchPlan }
    error?: string
  }> {
    return request('/action/select-symbol', {
      method: 'POST',
      body: JSON.stringify({ rootPath, symbolFile, symbolLine, newName }),
    })
  },

  /** 执行修改 */
  apply(rootPath: string, planId: string): Promise<{ success: boolean; errors: string[]; snapshotId?: string }> {
    return request('/action/apply', {
      method: 'POST',
      body: JSON.stringify({ rootPath, planId }),
    })
  },

  /** 回滚修改 */
  rollback(rootPath: string, planId: string): Promise<{ success: boolean; errors: string[] }> {
    return request('/action/rollback', {
      method: 'POST',
      body: JSON.stringify({ rootPath, planId }),
    })
  },

  /** 获取 diff 预览 */
  diff(planId: string): Promise<{
    success: boolean
    data?: Array<{ filePath: string; before: string; after: string }>
  }> {
    return request('/action/diff', {
      method: 'POST',
      body: JSON.stringify({ planId }),
    })
  },

  /** 直接应用 patches（CodeEdit 精确替换，不重写整个文件） */
  applyPatches(rootPath: string, patches: Array<{ filePath: string; edits: Array<{ oldText: string; newText: string }> }>): Promise<{ success: boolean; errors: string[] }> {
    return request('/action/apply-patches', {
      method: 'POST',
      body: JSON.stringify({ rootPath, patches }),
    })
  },

  /** 回滚 patches（传原始 edits；服务端负责反转撤销） */
  rollbackPatches(rootPath: string, patches: Array<{ filePath: string; edits: Array<{ oldText: string; newText: string }> }>): Promise<{ success: boolean; errors: string[] }> {
    return request('/action/rollback-patches', {
      method: 'POST',
      body: JSON.stringify({ rootPath, patches }),
    })
  },
}

// Runtime API（代码智能）
export const runtimeApi = {
  /** 异步索引项目（不等待完成） */
  index(rootPath: string): Promise<{ success: boolean; message: string }> {
    return request('/runtime/index', {
      method: 'POST',
      body: JSON.stringify({ rootPath }),
    })
  },

  /** 同步索引项目（等待完成） */
  indexSync(rootPath: string): Promise<{ success: boolean; message: string }> {
    return request('/runtime/index-sync', {
      method: 'POST',
      body: JSON.stringify({ rootPath }),
    })
  },

  /** 查询代码 */
  query(type: string, params: Record<string, unknown> = {}): Promise<{ success: boolean; data?: unknown; error?: string }> {
    return request('/runtime/query', {
      method: 'POST',
      body: JSON.stringify({ type, ...params }),
    })
  },

  /** 获取 Runtime 状态 */
  status(): Promise<{ status: string; capabilities: unknown }> {
    return request('/runtime/status')
  },
}

export const imessageApi = {
  send(data: { contactName?: string; handle?: string; text: string }): Promise<{
    success: boolean
    handle: string
    contactName?: string
  }> {
    return request('/imessage/send', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  },
}
