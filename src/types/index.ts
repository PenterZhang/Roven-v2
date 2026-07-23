// ─── 多模态消息内容 ───

export interface TextPart {
  type: 'text'
  text: string
}

export interface ImagePart {
  type: 'image_url'
  image_url: { url: string }  // data:image/...;base64,... 或 https://... 或本地文件路径
}

export type ContentPart = TextPart | ImagePart
export type MessageContent = string | ContentPart[]

// ─── Action 状态 ───

/** 精确编辑操作 */
export interface CodeEdit {
  oldText: string
  newText: string
}

export interface ActionProposal {
  type: 'proposal'
  /** 来源：rename（符号重命名）或 fix（investigate 修复建议） */
  source: 'rename' | 'fix'
  planId: string
  /** rename 时有值 */
  oldName?: string
  newName?: string
  risk: 'low' | 'medium' | 'high'
  riskReasons: string[]
  /** rename 时有值 */
  definitions?: number
  references?: number
  files: string[]
  diffs: Array<{ filePath: string; before: string; after: string; edits: CodeEdit[] }>
  status: 'pending' | 'applied' | 'rolled_back'
  /** fix 时有值：问题摘要 */
  summary?: string
}

export interface ActionAmbiguous {
  type: 'ambiguous'
  oldName: string
  newName: string
  symbols: Array<{ id: number; name: string; kind: string; file: string; line: number }>
  status: 'pending' | 'selected'
}

export type ActionState = ActionProposal | ActionAmbiguous

export type DiffDiagnosticCode =
  | 'NO_DIFF_BLOCK'
  | 'NO_FILE_HUNKS'
  | 'FILE_NOT_FOUND'
  | 'NO_APPLICABLE_EDITS'
  | 'INSERTION_ONLY_WITHOUT_CONTEXT'
  | 'EMPTY_OLD_TEXT'
  | 'OLD_TEXT_NOT_FOUND'
  | 'HUNK_UNMATCHED'
  | 'PATCH_TOO_LARGE'
  | 'PATCH_RATIO_TOO_HIGH'
  | 'EDIT_TOO_LARGE'

export interface DiffDiagnostic {
  code: DiffDiagnosticCode
  message: string
  severity: 'error' | 'warning'
  filePath?: string
  hint?: string
  oldStart?: number
  details?: Record<string, string | number | boolean | null | undefined>
}

export interface DiffRejection {
  reason: 'parse-failed' | 'validation-failed' | 'detection-error'
  errors: string[]
  diagnostics?: DiffDiagnostic[]
}

// ─── 消息 & 对话 ───

export interface Message {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: MessageContent
  thinking?: string
  status?: 'checking_sources' | 'searching' | 'waiting_model'
  action?: ActionState
  timestamp: number
}

export interface Conversation {
  id: string
  title: string
  messages: Message[]
  createdAt: number
  updatedAt: number
  kind?: 'chat' | 'imessage'
}
