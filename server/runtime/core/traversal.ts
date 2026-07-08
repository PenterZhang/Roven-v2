import fs from 'node:fs'
import path from 'node:path'
import type { QueryEngine } from '../runtimes/code/queryEngine.js'

/**
 * Traversal Engine — 局部路径展开
 *
 * 核心能力：给定一个点，自动展开依赖链
 * 不是 suggestion engine，是 execution engine
 */

// ─── 类型 ──────────────────────────────────────────────

export interface TraversalNode {
  id: string
  type: 'symbol' | 'value' | 'api' | 'ui' | 'file'
  name: string
  file?: string
  line?: number
  /** 函数体（自动展开时填充） */
  body?: string
  /** 额外元数据 */
  meta?: Record<string, unknown>
}

export interface TraversalEdge {
  from: TraversalNode
  to: TraversalNode
  relation: 'reads' | 'writes' | 'calls' | 'renders' | 'imports' | 'assigns'
  /** 关系的代码证据 */
  evidence?: {
    file: string
    line: number
    code?: string
  }
}

export interface TraversalResult {
  /** 起点节点 */
  origin: TraversalNode
  /** 下一跳边 */
  edges: TraversalEdge[]
  /** 展开深度 */
  depth: number
}

// ─── Traversal Engine ──────────────────────────────────

export class TraversalEngine {
  private rootPath: string | null = null

  constructor(private query: QueryEngine) {}

  setRootPath(rootPath: string) {
    this.rootPath = rootPath
  }

  /**
   * getNextHops — 给定符号名，返回所有"下一跳"
   *
   * 返回：该符号的调用目标、被谁调用、赋值来源、引用位置
   */
  getNextHops(name: string, file?: string): TraversalResult | null {
    const symbols = this.query.findSymbol(name)
    if (symbols.length === 0) return null

    // 取第一个匹配的符号（后续可支持歧义选择）
    const sym = symbols[0]
    const origin: TraversalNode = {
      id: `symbol:${sym.id}`,
      type: this.mapKind(sym.kind),
      name: sym.name,
      file: sym.file_path,
      line: sym.line,
      // 自动读取函数体
      body: this.readFunctionBody(sym.file_path, sym.line),
    }

    const edges: TraversalEdge[] = []

    // 1. 调用目标（我调用了谁）
    const callees = this.query.findCallees(sym.id)
    for (const c of callees) {
      edges.push({
        from: origin,
        to: {
          id: `symbol:${c.callee_id}`,
          type: this.mapKind(c.callee_kind),
          name: c.callee_name,
          file: c.file_path,
          line: c.line,
        },
        relation: 'calls',
        evidence: {
          file: c.file_path,
          line: c.line,
        },
      })
    }

    // 2. 调用者（谁调用了我）
    const callers = this.query.findCallers(sym.id)
    for (const c of callers) {
      edges.push({
        from: origin,
        to: {
          id: `symbol:${c.caller_id}`,
          type: this.mapKind(c.caller_kind),
          name: c.caller_name,
          file: c.file_path,
          line: c.line,
        },
        relation: 'reads',
        evidence: {
          file: c.file_path,
          line: c.line,
        },
      })
    }

    // 3. 赋值来源（这个变量从哪来的）
    const assignments = this.query.findAssignments(sym.id)
    for (const a of assignments) {
      edges.push({
        from: origin,
        to: {
          id: `assign:${a.id}`,
          type: 'value',
          name: a.source_expr || '?',
          file: a.file_path,
          line: a.line,
          meta: {
            kind: a.kind,
            enclosingSymbol: a.enclosing_symbol,
          },
        },
        relation: 'assigns',
        evidence: {
          file: a.file_path,
          line: a.line,
          code: a.source_expr,
        },
      })
    }

    // 4. 引用位置（谁在用我）
    const refs = this.query.findReferences(sym.id)
    // 按文件分组，每文件只取一个代表性引用
    const refsByFile = new Map<string, typeof refs[0]>()
    for (const r of refs) {
      if (!refsByFile.has(r.file_path)) {
        refsByFile.set(r.file_path, r)
      }
    }
    for (const [file, r] of refsByFile) {
      // 排除定义文件自身
      if (file === sym.file_path) continue
      edges.push({
        from: origin,
        to: {
          id: `ref:${r.file_path}:${r.line}`,
          type: 'file',
          name: file.split('/').pop() || file,
          file: r.file_path,
          line: r.line,
        },
        relation: 'reads',
        evidence: {
          file: r.file_path,
          line: r.line,
          code: r.context,
        },
      })
    }

    return { origin, edges, depth: 1 }
  }

  /**
   * traceBackward — 向前追踪数据来源
   *
   * 从赋值点出发，继续追踪 source_expr 中的符号
   */
  traceBackward(name: string, maxDepth: number = 3): TraversalResult[] {
    const results: TraversalResult[] = []
    const visited = new Set<string>()

    const expand = (symName: string, depth: number) => {
      if (depth > maxDepth) return
      if (visited.has(symName)) return
      visited.add(symName)

      const result = this.getNextHops(symName)
      if (!result) return

      results.push({ ...result, depth })

      // 继续追踪赋值来源中的符号
      for (const edge of result.edges) {
        if (edge.relation === 'assigns' && edge.to.name) {
          // 从 source_expr 中提取可能的符号名
          const expr = edge.to.name
          const candidates = this.extractSymbolNames(expr)
          for (const candidate of candidates) {
            if (!visited.has(candidate)) {
              expand(candidate, depth + 1)
            }
          }
        }
      }
    }

    expand(name, 1)
    return results
  }

  /**
   * expandUntilEvidence — 展开直到找到证据
   *
   * 沿着依赖链展开，直到达到指定深度或找到足够的证据
   */
  expandUntilEvidence(
    name: string,
    maxDepth: number = 3,
    predicate?: (node: TraversalNode) => boolean,
  ): {
    chain: TraversalResult[]
    found: TraversalNode[]
  } {
    const chain: TraversalResult[] = []
    const found: TraversalNode[] = []
    const visited = new Set<string>()

    const expand = (symName: string, depth: number) => {
      if (depth > maxDepth) return
      if (visited.has(symName)) return
      visited.add(symName)

      const result = this.getNextHops(symName)
      if (!result) return

      chain.push({ ...result, depth })

      for (const edge of result.edges) {
        // 检查是否满足 predicate
        if (predicate && predicate(edge.to)) {
          found.push(edge.to)
        }

        // 继续展开：沿 calls 和 assigns 方向
        if (edge.relation === 'calls' && edge.to.type === 'symbol') {
          expand(edge.to.name, depth + 1)
        }
        if (edge.relation === 'assigns') {
          const candidates = this.extractSymbolNames(edge.to.name)
          for (const c of candidates) {
            expand(c, depth + 1)
          }
        }
      }
    }

    expand(name, 1)
    return { chain, found }
  }

  /**
   * autoExpand — 自动展开（执行引擎，不是建议引擎）
   *
   * 给定起点，自动：
   * 1. 读取函数定义
   * 2. 追踪赋值来源
   * 3. 读取被调用函数的实现
   * 4. 继续展开，直到达到深度限制
   *
   * 返回完整的执行链，LLM 只需要总结，不需要决定下一步
   */
  autoExpand(
    name: string,
    maxDepth: number = 3,
  ): {
    nodes: Array<{
      name: string
      kind: string
      file: string
      line: number
      body?: string
      role: 'origin' | 'calls' | 'assigns' | 'reads'
    }>
    chain: TraversalResult[]
  } {
    const nodes: Array<{
      name: string
      kind: string
      file: string
      line: number
      body?: string
      role: 'origin' | 'calls' | 'assigns' | 'reads'
    }> = []
    const chain: TraversalResult[] = []
    const visited = new Set<string>()

    const expand = (symName: string, depth: number, role: 'origin' | 'calls' | 'assigns' | 'reads') => {
      if (depth > maxDepth) return
      if (visited.has(symName)) return
      visited.add(symName)

      const result = this.getNextHops(symName)
      if (!result) return

      chain.push({ ...result, depth })

      // 自动收集节点信息（包括函数体）
      nodes.push({
        name: result.origin.name,
        kind: result.origin.type,
        file: result.origin.file || '?',
        line: result.origin.line || 0,
        body: result.origin.body,
        role,
      })

      // 自动展开：沿 calls 方向（读取被调用函数的实现）
      for (const edge of result.edges) {
        if (edge.relation === 'calls' && edge.to.type === 'symbol') {
          expand(edge.to.name, depth + 1, 'calls')
        }
        // 自动展开：沿 assigns 方向（追踪数据来源）
        if (edge.relation === 'assigns' && edge.to.type === 'value') {
          const candidates = this.extractSymbolNames(edge.to.name)
          for (const c of candidates) {
            expand(c, depth + 1, 'assigns')
          }
        }
        // 自动展开：沿 reads 方向（追踪谁在使用）
        if (edge.relation === 'reads' && edge.to.type === 'symbol' && depth < 2) {
          expand(edge.to.name, depth + 1, 'reads')
        }
      }
    }

    expand(name, 0, 'origin')
    return { nodes, chain }
  }

  /**
   * autoExpandWithContext — 带上下文的自动展开
   *
   * 从起点出发，同时展开：
   * 1. 起点本身的依赖链
   * 2. 起点所在文件的相关符号（同文件的其他函数/变量）
   * 3. 赋值来源中的符号
   *
   * 用于 investigate 场景，自动找到相关代码
   */
  autoExpandWithContext(
    name: string,
    file?: string,
    maxDepth: number = 3,
  ): {
    nodes: Array<{
      name: string
      kind: string
      file: string
      line: number
      body?: string
      role: 'origin' | 'calls' | 'assigns' | 'reads' | 'context'
    }>
    chain: TraversalResult[]
  } {
    // 先做标准 autoExpand
    const result = this.autoExpand(name, maxDepth)

    // 如果指定了文件，找到同文件的其他符号作为上下文
    if (file) {
      const symbols = this.query.findSymbol(name)
      if (symbols.length > 0) {
        const sym = symbols[0]
        const fileId = sym.file_id

        // 查找同文件的其他符号（可能是相关函数）
        const allSymbols = this.query.findSymbol(name) // 先获取当前符号
        // 注意：这里需要一个方法来获取同文件的所有符号，但 QueryEngine 没有提供
        // 暂时跳过这个逻辑，依赖 autoExpand 的 calls/assigns 展开
      }
    }

    return result
  }

  /**
   * findRelatedSymbols — 从代码中找到相关符号
   *
   * 给定一个符号，读取其代码上下文，提取其中调用/引用的其他符号
   * 用于 investigate 场景，自动找到相关函数
   */
  findRelatedSymbols(name: string): Array<{
    name: string
    file: string
    line: number
    relation: 'calls' | 'reads' | 'assigns'
  }> {
    const related: Array<{
      name: string
      file: string
      line: number
      relation: 'calls' | 'reads' | 'assigns'
    }> = []

    const symbols = this.query.findSymbol(name)
    if (symbols.length === 0) {
      return related
    }

    const sym = symbols[0]

    // 1. 获取该符号调用的其他符号
    const callees = this.query.findCallees(sym.id)
    for (const c of callees) {
      related.push({
        name: c.callee_name,
        file: c.file_path,
        line: c.line,
        relation: 'calls',
      })
    }

    // 2. 获取该符号的赋值来源
    const assignments = this.query.findAssignments(sym.id)
    for (const a of assignments) {
      if (a.source_expr) {
        // 从 source_expr 中提取符号名
        const candidates = this.extractSymbolNames(a.source_expr)
        for (const candidate of candidates) {
          const candidateSymbols = this.query.findSymbol(candidate)
          if (candidateSymbols.length > 0) {
            related.push({
              name: candidate,
              file: candidateSymbols[0].file_path,
              line: candidateSymbols[0].line,
              relation: 'assigns',
            })
          }
        }
      }
    }

    // 3. 获取引用该符号的其他符号
    const refs = this.query.findReferences(sym.id)
    const seenFiles = new Set<string>()
    for (const r of refs) {
      if (r.file_path !== sym.file_path && !seenFiles.has(r.file_path)) {
        seenFiles.add(r.file_path)
        related.push({
          name: r.context || '?',
          file: r.file_path,
          line: r.line,
          relation: 'reads',
        })
      }
    }

    return related
  }

  // ─── 语义追踪（Phase 5.5）─────────────────────────────

  /**
   * traceFieldSemantics — 追踪字段的语义生命周期
   *
   * 给定一个字段，追踪：
   * 1. Source：数据从哪来（API / DB / config）
   * 2. Transform：经过什么转换
   * 3. Render：最终怎么显示（UI binding）
   * 4. Unit Assumption：代码假设的单位
   *
   * 返回完整的语义链，用于定位"语义断点"
   */
  traceFieldSemantics(fieldName: string): {
    field: string
    source: { expr: string; file: string; line: number; code?: string } | null
    transforms: Array<{ func: string; file: string; line: number; body?: string; args: string[] }>
    renders: Array<{ file: string; line: number; code: string }>
    unitAssumption: string | null
  } {
    const result = {
      field: fieldName,
      source: null as { expr: string; file: string; line: number; code?: string } | null,
      transforms: [] as Array<{ func: string; file: string; line: number; body?: string; args: string[] }>,
      renders: [] as Array<{ file: string; line: number; code: string }>,
      unitAssumption: null as string | null,
    }

    // 解析字段名（如 a.b.c → 提取 c）
    const parts = fieldName.split('.')
    const leafName = parts[parts.length - 1]

    // 1. 查找字段定义
    const symbols = this.query.findSymbol(leafName)
    if (symbols.length === 0) {
      return result
    }

    const sym = symbols[0]

    // 2. 查找赋值来源（Source）
    const assignments = this.query.findAssignments(sym.id)
    for (const a of assignments) {
      if (a.source_expr) {
        result.source = {
          expr: a.source_expr,
          file: a.file_path,
          line: a.line,
          code: a.source_expr,
        }
        break
      }
    }

    // 3. 查找函数调用（Transform）
    const callees = this.query.findCallees(sym.id)
    for (const c of callees) {
      const funcBody = this.readFunctionBody(c.file_path, c.line)
      result.transforms.push({
        func: c.callee_name,
        file: c.file_path,
        line: c.line,
        body: funcBody,
        args: [], // TODO: 从代码中提取参数
      })
    }

    // 4. 查找引用位置（Render）
    const refs = this.query.findReferences(sym.id)
    const seenRenders = new Set<string>()
    for (const r of refs) {
      // 检查是否是 UI 渲染（template 中的引用）
      if (r.file_path.endsWith('.vue') && r.context) {
        const key = `${r.file_path}:${r.line}`
        if (!seenRenders.has(key)) {
          seenRenders.add(key)
          result.renders.push({
            file: r.file_path,
            line: r.line,
            code: r.context,
          })
        }
      }
    }

    // 5. 推断单位假设
    // 检查是否有单位相关的代码
    for (const ref of refs) {
      if (ref.context && (ref.context.includes('unit') || ref.context.includes('Unit'))) {
        result.unitAssumption = ref.context
        break
      }
    }

    return result
  }

  // ─── 内部工具 ─────────────────────────────────────────

  /**
   * 从表达式中提取可能的符号名
   * 简单实现：提取标识符
   */
  private extractSymbolNames(expr: string): string[] {
    if (!expr) return []
    // 匹配标识符（排除关键字和字面量）
    const identifiers = expr.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g) || []
    const keywords = new Set([
      'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for',
      'while', 'do', 'switch', 'case', 'break', 'continue', 'new', 'this',
      'true', 'false', 'null', 'undefined', 'typeof', 'instanceof', 'void',
      'import', 'export', 'from', 'default', 'class', 'extends', 'super',
      'async', 'await', 'yield', 'throw', 'try', 'catch', 'finally',
    ])
    return [...new Set(identifiers.filter(id => !keywords.has(id) && id.length > 1))]
  }

  /**
   * 读取函数体（自动展开的核心）
   *
   * 从定义行开始，读取完整函数体（直到遇到 } 或超过 maxLines）
   */
  private readFunctionBody(filePath: string, startLine: number, maxLines: number = 30): string | undefined {
    try {
      const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.rootPath || '', filePath)
      const content = fs.readFileSync(absPath, 'utf-8')
      const lines = content.split('\n')
      const start = Math.max(0, startLine - 1)
      const end = Math.min(lines.length, start + maxLines)
      const snippet = lines.slice(start, end).join('\n').trim()
      return snippet || undefined
    } catch {
      return undefined
    }
  }

  /**
   * 符号 kind → TraversalNode type
   */
  private mapKind(kind: string): TraversalNode['type'] {
    switch (kind) {
      case 'component':
      case 'template':
        return 'ui'
      case 'function':
      case 'method':
      case 'arrow':
      case 'class':
      case 'variable':
      case 'const':
      case 'let':
      case 'prop':
      case 'interface':
      case 'type':
      case 'enum':
        return 'symbol'
      default:
        return 'symbol'
    }
  }
}
