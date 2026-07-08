/**
 * Roven Runtime 类型系统
 *
 * 核心理念：Runtime = 领域服务，不是工具函数
 * Planner 只需要知道每个 Runtime 有什么能力，不需要知道内部实现
 */

// ─── 查询与结果 ───────────────────────────────────────────

export interface Query {
  type: string
  [key: string]: unknown
}

export interface Result {
  success: boolean
  data?: unknown
  error?: string
}

// ─── 操作与事件 ───────────────────────────────────────────

export interface Action {
  type: string
  [key: string]: unknown
}

export interface Event {
  type: string
  payload?: unknown
}

export type EventHandler = (event: Event) => void

// ─── Runtime 能力描述（供 Planner 路由使用）────────────────

export interface Capability {
  name: string
  description: string
  queryTypes: string[]    // 支持的查询类型
  actionTypes: string[]   // 支持的操作类型
}

// ─── Runtime 统一接口 ─────────────────────────────────────

export interface Runtime {
  /** 运行时名称，如 "code"、"git"、"message" */
  readonly name: string

  /** 当前状态 */
  readonly status: 'idle' | 'initializing' | 'ready' | 'error'

  /** 返回此 Runtime 的能力描述，供 Planner 路由决策 */
  getCapabilities(): Capability

  /** 初始化：加载配置、建立连接等 */
  initialize(): Promise<void>

  /** 建立/更新索引 */
  index(rootPath: string): Promise<void>

  /** 查询 */
  search(query: Query): Promise<Result>

  /** 执行操作 */
  execute(action: Action): Promise<Result>

  /** 订阅事件 */
  subscribe(eventType: string, handler: EventHandler): void

  /** 取消订阅 */
  unsubscribe(eventType: string, handler: EventHandler): void

  /** 销毁：释放资源 */
  destroy(): Promise<void>
}
