import { spawn } from 'node:child_process'
import type { CodeRuntime } from '../runtimes/code/index.js'
import type { GitRuntime } from '../runtimes/git/index.js'
import { TraversalEngine } from '../core/traversal.js'
import type { TraversalResult } from '../core/traversal.js'
import type { ToolRequest, ToolResult, Entity, LookupSymbolResult, LookupComponentResult, SearchHit } from './types.js'

/**
 * ToolExecutor — 统一 Tool 入口
 *
 * 职责：
 *   1. 接收 ToolRequest，映射到具体 Runtime/OS Tool
 *   2. 处理 fallback（Runtime 失败 → rg）
 *   3. 返回统一 ToolResult
 *
 * 原则：
 *   - 所有外部能力统一走 ToolExecutor
 *   - Chat / Action 不直接调 Runtime
 */
export class ToolExecutor {
  private traversalEngine: TraversalEngine | null = null

  constructor(
    private codeRuntime: CodeRuntime | null,
    private gitRuntime: GitRuntime | null,
    private rootPath: string | null,
  ) {}

  setRootPath(rootPath: string) {
    this.rootPath = rootPath
    // 同步更新 TraversalEngine 的 rootPath
    if (this.traversalEngine) {
      this.traversalEngine.setRootPath(rootPath)
    }
  }

  /**
   * 获取 TraversalEngine 实例（lazy 初始化）
   */
  private getTraversal(): TraversalEngine | null {
    if (!this.codeRuntime || this.codeRuntime.status !== 'ready') return null
    const query = this.codeRuntime.getQueryEngine()
    if (!query) return null
    if (!this.traversalEngine) {
      this.traversalEngine = new TraversalEngine(query)
      // 设置 rootPath（如果已有）
      if (this.rootPath) {
        this.traversalEngine.setRootPath(this.rootPath)
      }
    }
    return this.traversalEngine
  }

  /**
   * 执行 Tool 请求
   */
  async execute(request: ToolRequest): Promise<ToolResult> {
    try {
      switch (request.tool) {
        case 'runtime':
          return await this.executeRuntime(request)
        case 'rg':
          return await this.executeRg(request)
        case 'git':
          return await this.executeGit(request)
        default:
          return { tool: request.tool, success: false, error: `Unknown tool: ${request.tool}` }
      }
    } catch (err: any) {
      return { tool: request.tool, success: false, error: err.message }
    }
  }

  /**
   * 执行 lookup（V1 主入口）
   *
   * 自动判断 entity 类型，调用对应的 Runtime 方法
   * 失败时 fallback 到 rg
   */
  async lookup(entity: Entity): Promise<ToolResult> {
    if (!this.codeRuntime || this.codeRuntime.status !== 'ready') {
      return this.fallbackToRg(entity.name)
    }

    // 确保 rootPath 已设置
    if (this.rootPath) {
      this.codeRuntime.setRootPath(this.rootPath)
    }

    const result = await this.codeRuntime.lookup(entity)

    // Runtime 找到了
    if (result.success && result.data) {
      return { tool: 'runtime', success: true, data: result.data }
    }

    // Runtime 没找到 → fallback 到 rg
    return this.fallbackToRg(entity.name)
  }

  /**
   * 变量追踪（investigate 意图）
   *
   * 追踪变量的赋值链：定义 → 赋值点 → 来源表达式
   */
  async trace(entity: Entity): Promise<ToolResult> {
    if (!this.codeRuntime || this.codeRuntime.status !== 'ready') {
      return this.fallbackToRg(entity.name)
    }

    if (this.rootPath) {
      this.codeRuntime.setRootPath(this.rootPath)
    }

    const result = await this.codeRuntime.traceVariable(entity)

    if (result.success && result.data) {
      return { tool: 'runtime', success: true, data: result.data }
    }

    // trace 失败 → fallback 到 lookup
    return this.lookup(entity)
  }

  /**
   * 局部路径展开（Traversal Engine — 执行引擎，不是建议引擎）
   *
   * 自动展开依赖链：读取函数体、追踪赋值来源、继续展开
   * LLM 只需要总结，不需要决定下一步
   */
  traverse(name: string, depth: number = 3): {
    success: boolean
    data?: {
      nodes: Array<{
        name: string
        kind: string
        file: string
        line: number
        body?: string
        role: 'origin' | 'calls' | 'assigns' | 'reads'
      }>
      chain: TraversalResult[]
    }
    error?: string
  } {
    try {
      const traversal = this.getTraversal()
      if (!traversal) {
        return { success: false, error: 'TraversalEngine not available' }
      }

      // 使用 autoExpand 自动展开（执行引擎模式）
      const result = traversal.autoExpand(name, depth)

      if (result.nodes.length === 0) {
        return { success: false, error: `No traversal results for "${name}"` }
      }

      return { success: true, data: result }
    } catch (err: any) {
      return { success: false, error: err.message }
    }
  }

  /**
   * 带相关符号的路径展开
   *
   * 从起点出发，自动找到相关符号，并展开它们的依赖链
   * 用于 investigate 场景，自动找到相关代码
   */
  traverseWithRelated(name: string, depth: number = 3): {
    success: boolean
    data?: {
      nodes: Array<{
        name: string
        kind: string
        file: string
        line: number
        body?: string
        role: 'origin' | 'calls' | 'assigns' | 'reads' | 'context'
      }>
      chain: TraversalResult[]
    }
    error?: string
  } {
    try {
      const traversal = this.getTraversal()
      if (!traversal) {
        return { success: false, error: 'TraversalEngine not available' }
      }

      // 1. 先展开起点
      const result = traversal.autoExpand(name, depth)

      // 2. 找到相关符号
      const related = traversal.findRelatedSymbols(name)

      // 3. 展开相关符号（只展开 calls 和 assigns 类型的）
      const allNodes = [...result.nodes]
      const allChain = [...result.chain]
      const visited = new Set<string>([name])

      for (const rel of related) {
        if (visited.has(rel.name)) continue
        if (rel.relation === 'reads') continue // 跳过 reads，只关注 calls 和 assigns

        visited.add(rel.name)

        const relatedResult = traversal.autoExpand(rel.name, 1) // 相关符号只展开 1 层
        allNodes.push(...relatedResult.nodes.map(n => ({
          ...n,
          role: 'context' as const,
        })))
        allChain.push(...relatedResult.chain)
      }

      if (allNodes.length === 0) {
        console.log(`[ToolExecutor] traverseWithRelated: no nodes found for ${name}`)
        return { success: false, error: `No traversal results for "${name}"` }
      }

      console.log(`[ToolExecutor] traverseWithRelated: ${allNodes.length} nodes, ${allChain.length} hops`)
      return { success: true, data: { nodes: allNodes, chain: allChain } }
    } catch (err: any) {
      console.log(`[ToolExecutor] traverseWithRelated error: ${err.message}`)
      return { success: false, error: err.message }
    }
  }

  /**
   * 语义追踪（Phase 5.5）— 追踪字段的语义生命周期
   *
   * 给定一个字段，追踪：
   * 1. Source：数据从哪来
   * 2. Transform：经过什么转换
   * 3. Render：最终怎么显示
   * 4. Unit Assumption：代码假设的单位
   *
   * 用于定位"语义断点"（单位假设 vs 实际数据）
   */
  traceFieldSemantics(fieldName: string): {
    success: boolean
    data?: {
      field: string
      source: { expr: string; file: string; line: number; code?: string } | null
      transforms: Array<{ func: string; file: string; line: number; body?: string; args: string[] }>
      renders: Array<{ file: string; line: number; code: string }>
      unitAssumption: string | null
    }
    error?: string
  } {
    try {
      const traversal = this.getTraversal()
      if (!traversal) {
        return { success: false, error: 'TraversalEngine not available' }
      }

      const result = traversal.traceFieldSemantics(fieldName)
      return { success: true, data: result }
    } catch (err: any) {
      return { success: false, error: err.message }
    }
  }

  /**
   * Runtime 查询
   */
  private async executeRuntime(request: ToolRequest): Promise<ToolResult> {
    if (!this.codeRuntime) {
      return { tool: 'runtime', success: false, error: 'CodeRuntime not available' }
    }

    if (this.rootPath) {
      this.codeRuntime.setRootPath(this.rootPath)
    }

    const result = await this.codeRuntime.search({
      type: request.intent,
      ...request.payload,
    })

    return { tool: 'runtime', success: result.success, data: result.data, error: result.error }
  }

  /**
   * rg 搜索（V1.2 实现，目前 fallback 到空结果）
   */
  private async executeRg(request: ToolRequest): Promise<ToolResult> {
    const query = request.payload.query as string
    if (!query) {
      return { tool: 'rg', success: false, error: 'query is required' }
    }

    if (!this.rootPath) {
      return { tool: 'rg', success: false, error: 'No root path set' }
    }

    const hits = await this.spawnRg(query, this.rootPath)
    return { tool: 'rg', success: true, data: hits }
  }

  /**
   * Git 查询
   */
  private async executeGit(request: ToolRequest): Promise<ToolResult> {
    if (!this.gitRuntime) {
      return { tool: 'git', success: false, error: 'GitRuntime not available' }
    }

    if (this.rootPath) {
      this.gitRuntime.setRootPath(this.rootPath)
    }

    const result = await this.gitRuntime.search({
      type: request.intent,
      ...request.payload,
    })

    return { tool: 'git', success: result.success, data: result.data, error: result.error }
  }

  /**
   * Fallback: 用 rg 搜索文件内容
   */
  private async fallbackToRg(keyword: string): Promise<ToolResult> {
    if (!this.rootPath) {
      return { tool: 'rg', success: false, error: 'No root path set' }
    }

    const hits = await this.spawnRg(keyword, this.rootPath)
    if (hits.length === 0) {
      return { tool: 'rg', success: false, error: `No results for "${keyword}"` }
    }

    return { tool: 'rg', success: true, data: hits }
  }

  /**
   * 调用系统 rg 命令
   */
  private spawnRg(query: string, cwd: string): Promise<SearchHit[]> {
    return new Promise((resolve) => {
      const hits: SearchHit[] = []
      const proc = spawn('rg', [
        '--json',
        '--max-count', '20',
        '--type-add', 'web:*.{ts,tsx,js,jsx,vue,css,scss}',
        '-t', 'web',
        query,
        cwd,
      ])

      let stdout = ''
      proc.stdout.on('data', (data: Buffer) => {
        stdout += data.toString()
      })

      proc.on('close', () => {
        for (const line of stdout.split('\n')) {
          if (!line.trim()) continue
          try {
            const msg = JSON.parse(line)
            if (msg.type === 'match') {
              hits.push({
                file: msg.data.path.text,
                line: msg.data.line_number,
                content: msg.data.lines.text.trim(),
              })
            }
          } catch {
            // skip invalid JSON lines
          }
        }
        resolve(hits)
      })

      proc.on('error', () => {
        // rg not installed or other error
        resolve([])
      })
    })
  }
}
