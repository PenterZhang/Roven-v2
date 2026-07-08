/**
 * Planner 类型系统
 *
 * 三层结构：
 *   IntentClassifier → 输出意图（What）
 *   ToolExecutor → 映射到工具（How）
 *   ContextBuilder → 组装结构化上下文（Context）
 *   PromptBuilder → 转换为 Markdown（Presentation）
 */

// ─── Intent ──────────────────────────────────────────────

/** 查询子类型 */
export type QueryIntent = 'lookup' | 'investigate' | 'search' | 'compare' | 'verify' | 'explain'

/** 实体类型 */
export type EntityType = 'symbol' | 'component' | 'file' | 'unknown'

/** 提取的实体 */
export interface Entity {
  type: EntityType
  name: string
  /** 原始文本中的位置 */
  raw?: string
}

/** IntentClassifier 输出 */
export interface IntentResult {
  intent: QueryIntent
  confidence: number
  entity?: Entity
  /** 多实体追踪（investigate 意图） */
  entities?: Entity[]
  /** 分类依据（调试用） */
  reason?: string
}

// ─── Tool Executor ───────────────────────────────────────

/** Tool 类型 */
export type ToolType = 'runtime' | 'git' | 'rg' | 'compare' | 'verify'

/** Tool 请求（Planner → Executor） */
export interface ToolRequest {
  tool: ToolType
  intent: string
  payload: Record<string, unknown>
}

/** Tool 执行结果 */
export interface ToolResult {
  tool: ToolType
  success: boolean
  data?: unknown
  error?: string
}

// ─── Context ─────────────────────────────────────────────

/** 符号查找结果 */
export interface LookupSymbolResult {
  name: string
  kind: string
  file: string
  line: number
  card?: {
    text: string
    totalRefs: number
    refFiles: number
    consumers: Array<{ module: string; refs: number }>
    exported: boolean
    risk: string
  }
  usages?: Array<{
    file: string
    line: number
    kind: string
  }>
  callers?: Array<{
    name: string
    file: string
    line: number
  }>
  /** 函数体预览（P1.5: 定义位置起前 20 行） */
  bodyPreview?: string
  /** 代表性调用（P1: 从不同模块各挑一个，含代码片段） */
  representativeUsages?: Array<{
    file: string
    line: number
    code?: string
  }>
}

/** 组件查找结果 */
export interface LookupComponentResult {
  name: string
  source: 'local' | 'framework'
  file?: string
  line?: number
  package?: string
  card?: {
    text: string
  }
}

/** 变量追踪结果 */
export interface TraceResult {
  name: string
  kind: string
  definition: { file: string; line: number }
  assignments: Array<{
    file: string
    line: number
    kind: string
    sourceExpr?: string
    enclosingSymbol?: string
    code?: string
  }>
  usageCount: number
}

/** 函数解析状态 — 用于 closure contract */
export type ResolutionStatus = 'RESOLVED' | 'PARTIAL' | 'UNRESOLVED'

/** 双链路证据节点 */
export interface EvidenceFlowNode {
  /** 节点在链路中的语义角色 */
  role: 'definition' | 'source' | 'assignment' | 'transform' | 'consumer' | 'display' | 'symptom'
  /** 文件路径 */
  file?: string
  /** 行号 */
  line?: number
  /** 赋值表达式、调用表达式或可见文本 */
  expr?: string
  /** 调用/读取上下文，如 call/read/enclosing symbol */
  context?: string
  /** 原始代码片段，只作为证据，不作为分析结论 */
  code?: string
  /** 面向 compiler 的短说明 */
  note?: string
  /** 函数解析状态（仅 transform 角色有意义） */
  resolution?: ResolutionStatus
}

/** 双链路闭环缺口，供 Feedback / Retrieval 使用 */
export interface EvidenceGap {
  target: string
  kind: 'missing-data-source' | 'missing-transform' | 'missing-semantic' | 'missing-evidence'
  reason: string
  retrievalHint: string
}

/**
 * 变量知识对象（Runtime 输出，PromptBuilder 消费）
 *
 * 不是原始数据的平铺，而是经过排序/分层的结构化知识。
 * Runtime 负责排序，Evidence Compiler 负责编译上下文，LLM 负责推理。
 */
export interface VariableKnowledge {
  name: string
  kind: string
  definition: { file: string; line: number }

  /** 最高优先级：值的真正来源（API、配置、prop 等） */
  origin?: {
    file: string
    line: number
    expr: string
    enclosingSymbol?: string
    code?: string
  }

  /** 高优先级：最关键的赋值点（通常是从外部数据源赋值的那个） */
  primaryAssignment?: {
    file: string
    line: number
    expr: string
    enclosingSymbol?: string
    code?: string
  }

  /** 高优先级：最关键的读取点（函数调用、模板使用等） */
  primaryReads?: Array<{
    file: string
    line: number
    context?: string
    code?: string
  }>

  /** 补充信息：其他赋值点 */
  otherAssignments?: Array<{
    file: string
    line: number
    expr: string
    enclosingSymbol?: string
  }>

  /** 补充信息：其他读取点数量 */
  otherReadsCount?: number

  /** Data Flow Chain：代码/变量真实执行路径 */
  dataFlow?: EvidenceFlowNode[]

  /** Semantic Flow Chain：UI / 用户感知 / 症状路径 */
  semanticFlow?: EvidenceFlowNode[]

  /** 当前证据无法闭环时的检索缺口 */
  gaps?: EvidenceGap[]
}

/** rg 搜索结果 */
export interface SearchHit {
  file: string
  line: number
  content: string
}

/** 结构化上下文（ContextBuilder 输出） */
export interface Context {
  /** 符号查找结果 */
  symbols: LookupSymbolResult[]
  /** 组件查找结果 */
  components: LookupComponentResult[]
  /** 文件查找结果 */
  files: Array<{ path: string; info?: string }>
  /** rg 搜索命中 */
  searchHits: SearchHit[]
  /** Git 信息 */
  git: Array<{ file: string; entries: Array<{ hash: string; date: string; author: string; message: string }> }>
  /** 变量知识对象（investigate 意图） */
  variableKnowledge?: VariableKnowledge
  /** 多变量知识对象（investigate 意图，多变量追踪） */
  multiKnowledge?: VariableKnowledge[]
}

// ─── Reasoning Protocol ──────────────────────────────────

/** 证据层级 */
export type EvidenceLayer = 'DATA' | 'TRANSFORM' | 'DISPLAY' | 'BUSINESS' | 'CONFIG'

/** 提取的事实 */
export interface ExtractedFact {
  id: string
  layer: EvidenceLayer
  content: string
  file: string
  line: number
  code?: string
}

/** Stage 1 输出：结构化事实 */
export interface ExtractedFacts {
  facts: ExtractedFact[]
  unknowns: string[]
  contractStatus: 'DEFINED' | 'UNDEFINED' | 'PARTIAL'
}

/** 校验结果 */
export interface ValidationResult {
  valid: boolean
  reason?: string
  violations?: string[]
}

/** Reasoning Protocol 最终结果 */
export interface ReasoningResult {
  rejected: boolean
  reason?: string
  facts?: ExtractedFacts
  rootCause?: {
    type: 'frontend' | 'backend' | 'contract_undefined'
    conclusion: string
    evidence: string[]
  }
  fix?: {
    filePath: string
    oldText: string
    newText: string
  }
}

// ─── Convergence Engine ──────────────────────────────────

/** 候选原因的强度标记（定性，非数值） */
export type CandidateStrength = 'strong' | 'medium' | 'weak' | 'unsupported'

/** 因果互斥边界 — 说明为什么其他候选不成立 */
export interface CausalBoundary {
  /** 排除哪个候选（用候选名标识） */
  excludes: string
  /** 为什么排除 — 基于具体证据 */
  rationale: string
  /** 支撑这个排除判断的证据编号 */
  evidenceRefs: string[]
}

/** 收敛引擎产出的单个竞争因果候选 */
export interface ConvergenceCandidate {
  /** 候选标识（简短描述，如 "convertBs bug"） */
  id: string
  /** 根因描述 */
  hypothesis: string
  /** 支持证据编号（指向 D*/S* 证据） */
  evidenceRefs: string[]
  /** 定性强度（不做数值打分） */
  strength: CandidateStrength
  /** 缺口 — 如果这个候选是根因，还缺什么证据 */
  gaps: string[]
  /** 因果边界 — 为什么排除其他候选 */
  boundaries: CausalBoundary[]
  /** 如果被证明不成立，什么条件下会反转 */
  falsifiableCondition?: string
}

/** ConvergenceEngine 输出 — 竞争因果空间 */
export interface ConvergenceResult {
  /** 按强度排序的候选列表 */
  candidates: ConvergenceCandidate[]
  /** 是否有足够证据做确定性判断 */
  sufficientEvidence: boolean
  /** 主要缺口 — 阻止收敛的原因 */
  blockingGaps: string[]
}

// ─── Unified Evidence Graph ──────────────────────────────

/** 证据节点类型（全局统一） */
export type EvidenceNodeType =
  | 'variable_definition'  // 变量定义
  | 'variable_assignment'  // 变量赋值
  | 'data_source'          // 数据来源
  | 'transform_call'       // 转换函数调用
  | 'transform_blackbox'   // 有调用点但无实现
  | 'display'              // UI 展示
  | 'symptom'              // 用户症状
  | 'consumer'             // 消费/读取
  | 'gap_missing'          // 缺失证据
  | 'gap_blackbox'         // 黑盒缺口（有调用无实现）

/** 证据边类型（变量之间的关系） */
export type EvidenceEdgeType = 'defines' | 'assigns' | 'calls' | 'transforms' | 'displays' | 'depends_on'

/** 全局统一证据节点（E-xxx） */
export interface EvidenceNode {
  /** 全局唯一 ID（E-001, E-002...） */
  id: string
  /** 节点类型 */
  type: EvidenceNodeType
  /** 所属变量名 */
  variable: string
  /** 文件:行号 */
  location: { file: string; line: number }
  /** 表达式/代码 */
  expr?: string
  /** 原始代码片段 */
  code?: string
  /** 说明 */
  note?: string
  /** 原始 D*/S* 编号（如果有） */
  originalRef?: string
}

/** 全局统一证据边 */
export interface EvidenceEdge {
  from: string  // EvidenceNode.id
  to: string    // EvidenceNode.id
  type: EvidenceEdgeType
  /** 为什么连这两条 — 基于什么代码逻辑 */
  rationale?: string
}

/** 全局证据图 */
export interface MergedEvidence {
  /** 所有证据节点（跨变量合并） */
  nodes: EvidenceNode[]
  /** 证据之间的关联边 */
  edges: EvidenceEdge[]
  /** 涉及的变量列表 */
  variables: string[]
  /** 黑盒函数（有调用点但无实现） */
  blackBoxes: Array<{ name: string; callSites: EvidenceNode[] }>
  /** 缺口汇总 */
  gaps: EvidenceGap[]
}
