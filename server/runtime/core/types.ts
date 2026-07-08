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

// ─── Pending Call Edge（Parser 产出，Indexer 解析）─────

export interface PendingCallEdge {
  /** 调用所在的文件 */
  filePath: string
  /** 调用所在行号（用于 Indexer 反查 enclosing symbol） */
  callerLine: number
  /** 被调用函数名 */
  calleeName: string
  /** obj.method() 中的 obj */
  calleeObject?: string
}

// ─── Dependency（文件级 import 关系）──────────────────

export interface Dependency {
  sourceFile: string
  targetFile: string
  importKind: 'default' | 'named' | 'namespace'
}

// ─── Assignment（赋值关系，语言无关）──────────────────

export interface Assignment {
  /** 被赋值的符号名（如 "someVar", "this.xxx" 中的 xxx） */
  targetSymbol: string
  /** 所在文件 */
  file: string
  line: number
  column: number
  /** init = 初始化(VariableDeclaration), assign = 赋值(Assignment/this.xxx=) */
  kind: 'init' | 'assign'
  /** 赋值来源表达式（如 "res.data.userUnit", "getUnit()", "0"） */
  sourceExpr?: string
  /** 所在函数/方法名（如 "created", "fetchConfig"，顶层则 undefined） */
  enclosingSymbol?: string
}

// ─── Parse Result ────────────────────────────────────

export interface ParseResult {
  symbols: Symbol[]
  references: Reference[]
  pendingCallEdges: PendingCallEdge[]
  dependencies: Dependency[]
  assignments: Assignment[]
}

// ─── Scan Result ─────────────────────────────────────

export interface FileInfo {
  path: string
  hash: string
  mtime: number
  language: 'typescript' | 'javascript' | 'tsx' | 'jsx'
}
