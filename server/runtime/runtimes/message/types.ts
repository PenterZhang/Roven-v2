export type MessageSourceType = 'imessage'
export type MessageDirection = 'inbound' | 'outbound'
export type MessageStatus = 'new' | 'seen' | 'ignored' | 'drafted' | 'sent' | 'failed' | 'outbound_echo'
export type DraftStatus = 'none' | 'generating' | 'ready' | 'failed'

export interface MessageRuntimeStatus {
  source: MessageSourceType
  platform: NodeJS.Platform
  sourcePath: string
  exists: boolean
  readable: boolean
  ok: boolean
  error?: string
  hint?: string
}

export interface SourceMessage {
  source: MessageSourceType
  sourceRowId: number
  sourceGuid: string
  handle: string | null
  text: string
  service: string | null
  isFromMe: boolean
  messageDate: string | null
  raw: Record<string, unknown>
}

export interface SourceScanResult {
  source: MessageSourceType
  messages: SourceMessage[]
  rawScannedCount: number
  scannedThroughRowId: number
}

export interface RuntimeMessage {
  id: number
  source: MessageSourceType
  sourceRowId: number
  sourceGuid: string
  handle: string | null
  direction: MessageDirection
  text: string
  service: string | null
  messageDate: string | null
  status: MessageStatus
  draft: string | null
  draftStatus: DraftStatus
  createdAt: string
  updatedAt: string
}

export interface MessageContactProfile {
  name: string
  phones?: string[]
  emails?: string[]
}

export interface MatchedRuntimeMessage extends RuntimeMessage {
  contactName?: string
  contactMatchReason?: 'profile'
}

export interface MessageScanResult {
  source: MessageSourceType
  scannedCount: number
  extractedCount?: number
  backfilledCount?: number
  insertedCount: number
  sentEchoCount?: number
  latestCursor: number
}

export interface SentMessageRegistryEntry {
  id: number
  source: MessageSourceType
  handle: string | null
  text: string
  sentAt: string
  expiresAt: string
  matchedSourceRowId: number | null
  status: 'pending' | 'matched' | 'expired'
  createdAt: string
  updatedAt: string
}
