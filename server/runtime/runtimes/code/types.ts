/**
 * Code Runtime 内部类型
 */

// ─── Symbol（核心数据模型）────────────────────────────

export type SymbolKind = 'function' | 'class' | 'interface' | 'enum' | 'variable' | 'component'

export interface Symbol {
  id: string
  name: string
  kind: SymbolKind
  file: string
  line: number
  column: number
  exported: boolean
  signature?: string
}

// ─── Reference ───────────────────────────────────────

export interface Reference {
  symbolId: string
  fromFile: string
  line: number
  column: number
  context?: string
}

// ─── Call Edge（v0.2+）──────────────────────────────

export interface CallEdge {
  callerId: string
  calleeId: string
  file: string
  line: number
}

// ─── Scan Result ─────────────────────────────────────

export interface FileInfo {
  path: string
  hash: string
  language: 'typescript' | 'javascript' | 'tsx' | 'jsx'
}
