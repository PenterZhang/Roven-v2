import type { Runtime, Capability, Query, Action, Result, Event, EventHandler } from './types.js'

/**
 * Runtime Manager
 *
 * 职责：
 * 1. 注册/注销 Runtime
 * 2. 根据 Planner 的请求路由到正确的 Runtime
 * 3. 管理所有 Runtime 的生命周期
 */
export class RuntimeManager {
  private runtimes = new Map<string, Runtime>()
  private eventHandlers = new Map<string, Map<string, Set<EventHandler>>>()

  // ─── 注册 ─────────────────────────────────────────────

  register(runtime: Runtime): void {
    if (this.runtimes.has(runtime.name)) {
      throw new Error(`Runtime "${runtime.name}" already registered`)
    }
    this.runtimes.set(runtime.name, runtime)
    console.log(`[RuntimeManager] Registered: ${runtime.name}`)
  }

  unregister(name: string): void {
    const runtime = this.runtimes.get(name)
    if (runtime) {
      runtime.destroy()
      this.runtimes.delete(name)
      console.log(`[RuntimeManager] Unregistered: ${name}`)
    }
  }

  // ─── 生命周期 ─────────────────────────────────────────

  async initializeAll(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      await runtime.initialize()
    }
  }

  async indexAll(rootPath: string): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      await runtime.index(rootPath)
    }
  }

  async destroyAll(): Promise<void> {
    for (const runtime of this.runtimes.values()) {
      await runtime.destroy()
    }
    this.runtimes.clear()
  }

  // ─── 查询路由 ─────────────────────────────────────────

  /**
   * 获取所有已注册 Runtime 的能力描述
   * Planner 用它来决定把请求发给谁
   */
  getCapabilities(): Capability[] {
    return Array.from(this.runtimes.values()).map((r) => r.getCapabilities())
  }

  /**
   * 获取单个 Runtime 实例
   */
  get(name: string): Runtime | undefined {
    return this.runtimes.get(name)
  }

  // ─── 便捷方法：Planner 直接调用 ─────────────────────

  async search(runtimeName: string, query: Query): Promise<Result> {
    const runtime = this.runtimes.get(runtimeName)
    if (!runtime) return { success: false, error: `Runtime "${runtimeName}" not found` }
    return runtime.search(query)
  }

  async execute(runtimeName: string, action: Action): Promise<Result> {
    const runtime = this.runtimes.get(runtimeName)
    if (!runtime) return { success: false, error: `Runtime "${runtimeName}" not found` }
    return runtime.execute(action)
  }
}
