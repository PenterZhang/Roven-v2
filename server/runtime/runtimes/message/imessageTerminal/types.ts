export interface TerminalSessionIdentity {
  key: string
  label: string
  handle: string | null
  conversationKey?: string
  sendHandle?: string | null
}

export interface TerminalSessionStatus {
  key: string
  label: string
  tmuxName: string
  active: boolean
  bridgeActive: boolean
  attachCommand: string
  lastCommand: string | null
  lastOutputAt: string | null
  startedAt: string
}

export interface TerminalCommandResult {
  status: TerminalSessionStatus
  message: string
}

export interface TerminalOutputChunk {
  key: string
  label: string
  handle: string | null
  conversationKey: string
  text: string
}
