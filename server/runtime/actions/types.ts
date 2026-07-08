/**
 * Action Layer 类型系统 v2
 *
 * 核心理念：Proposal → Review → Apply
 *
 * 流程：
 *   Intent Classification → Rename Engine → PatchPlan → Diff UI → Apply
 */

// ─── Intent Classification ──────────────────────────────────

/** 意图类型 */
export enum IntentType {
  /** 查询：不修改代码 */
  Query = 'query',
  /** 重命名：单个符号重命名（Route A） */
  Rename = 'rename',
  /** 歧义：多个同名符号，需要用户选择 */
  Ambiguous = 'ambiguous',
  /** AI 编辑：需要 LLM 参与（Route B） */
  AiEdit = 'ai_edit',
  /** 运行时重构：Move/Extract/Delete（未来） */
  RuntimeRefactor = 'runtime_refactor',
}

/** 分类结果 */
export interface ConfidenceResult {
  type: IntentType
  confidence: number
  /** 原符号名（Rename 时有值） */
  oldName?: string
  /** 目标符号名（Rename 时有值） */
  newName?: string
  /** 唯一符号 ID（Rename 且无歧义时有值） */
  symbolId?: number
  /** 符号定义位置（Rename 时有值） */
  symbolFile?: string
  symbolLine?: number
  /** 多个同名符号（Ambiguous 时有值） */
  ambiguousSymbols?: Array<{
    id: number
    name: string
    kind: string
    file: string
    line: number
  }>
  /** 分类依据（调试用） */
  reason?: string
}

// ─── File Patch ─────────────────────────────────────────────

/** 精确编辑操作：只替换变更行，不重写整个文件 */
export interface CodeEdit {
  /** 要删除的文本（原文件中的几行） */
  oldText: string
  /** 要插入的文本（新代码） */
  newText: string
}

/** 单个文件的修改 */
export interface FilePatch {
  /** 相对于项目根目录的路径 */
  filePath: string
  /** 修改前的文件内容（用于展示 diff） */
  originalContent: string
  /** 修改后的文件内容（用于展示 diff） */
  modifiedContent: string
  /** 精确编辑列表（用于 apply，只替换变更行） */
  edits: CodeEdit[]
}

// ─── Patch Plan ─────────────────────────────────────────────

/** 风险等级 */
export type RiskLevel = 'low' | 'medium' | 'high'

/** 影响分析 */
export interface ImpactAnalysis {
  /** 受影响的文件列表 */
  files: string[]
  /** 总引用数 */
  referenceCount: number
  /** 定义数 */
  definitions: number
  /** 引用数（不含定义） */
  references: number
  /** 风险原因 */
  riskReasons: string[]
}

/** 修改计划（统一结构，Runtime 和 LLM 都输出这个） */
export interface PatchPlan {
  /** 唯一标识 */
  id: string
  /** 来源：runtime（AST）或 llm（AI） */
  source: 'runtime' | 'llm'
  /** 文件修改列表 */
  patches: FilePatch[]
  /** 风险等级 */
  risk: RiskLevel
  /** 影响分析 */
  impact: ImpactAnalysis
  /** 快照 ID（Apply 时创建） */
  snapshotId?: string
  /** 状态 */
  status: 'pending' | 'applied' | 'rolled_back'
  /** 创建时间 */
  createdAt: number
}

// ─── Snapshot ───────────────────────────────────────────────

/** 编辑快照（用于回滚） */
export interface EditSnapshot {
  /** 快照 ID */
  id: string
  /** 关联的 PatchPlan ID */
  planId: string
  /** 每个文件的修改前内容 */
  files: Array<{
    filePath: string
    contentBefore: string
  }>
  /** 创建时间 */
  createdAt: number
}

// ─── API 请求/响应 ──────────────────────────────────────────

/** /api/action/propose 请求 */
export interface ProposeRequest {
  rootPath: string
  message: string
}

/** /api/action/propose 响应 */
export interface ProposeResponse {
  success: boolean
  data?: {
    intent: ConfidenceResult
    plan?: PatchPlan
  }
  error?: string
}

/** /api/action/apply 请求 */
export interface ApplyRequest {
  rootPath: string
  planId: string
}

/** /api/action/rollback 请求 */
export interface RollbackRequest {
  rootPath: string
  snapshotId: string
}
