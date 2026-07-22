import path from 'node:path'
import fs from 'node:fs'
import { Project, SourceFile, SyntaxKind } from 'ts-morph'
import type { Runtime, Capability, Query, Action, Result, Event, EventHandler } from '../../types.js'
import { normalizeProjectPath, workspace } from '../../storage/workspace.js'
import { ProjectStore } from '../../storage/projectStore.js'
import { scanProject } from './scanner.js'
import { buildIndex } from '../../core/symbolIndexer.js'
import { QueryEngine } from './queryEngine.js'
import { buildSymbolCard, buildCardsBatch } from './symbolCardBuilder.js'
import type { SymbolCard } from './symbolCardBuilder.js'
import { resolveUsage } from './usageResolver.js'
import type { UsageResolution } from './usageResolver.js'
import { resolveComponent, resolveComponents, detectFrameworks } from './componentRegistry.js'
import type { ComponentInfo, FrameworkInfo } from './componentRegistry.js'
import { buildCodeEditContext } from './edit/index.js'
import type { EditContextResult } from './edit/index.js'
import { TraversalEngine } from '../../core/traversal.js'
import type { Entity, EvidenceFlowNode, EvidenceGap, LookupSymbolResult, LookupComponentResult, VariableKnowledge, ResolutionStatus } from '../../planner/types.js'
import type { EvidenceRequirementPlan } from '../../planner/evidenceRequirements.js'

/**
 * Code Runtime
 *
 * 职责：理解项目代码结构
 *
 * 内部管道：
 *   Scanner → Parser → SymbolIndexer → QueryEngine
 *
 * v0.1 只做 Symbol + Reference，不做 CallGraph
 */
export class CodeRuntime implements Runtime {
  readonly name = 'code'
  status: 'idle' | 'initializing' | 'ready' | 'error' = 'idle'

  private rootPath: string | null = null
  private store: ProjectStore | null = null
  private queryEngine: QueryEngine | null = null
  private indexSource: 'none' | 'fresh-index' | 'restored-cache' | 'stale-cache' | 'index-failed' = 'none'
  private lastIndexError: string | null = null
  private eventHandlers = new Map<string, Set<EventHandler>>()
  /** Lazy-initialized ts-morph project，用于按需解析文件 */
  private _astProject: Project | null = null

  /** 获取 QueryEngine 实例（供 TraversalEngine 使用） */
  getQueryEngine(): QueryEngine | null {
    return this.queryEngine
  }

  getIndexState(): {
    status: typeof this.status
    source: typeof this.indexSource
    stats?: ReturnType<ProjectStore['getStats']>
    error?: string
  } {
    return {
      status: this.status,
      source: this.indexSource,
      stats: this.store?.getStats(),
      error: this.lastIndexError ?? undefined,
    }
  }

  /** 获取 lazy AST project */
  private getAstProject(): Project {
    if (!this._astProject) {
      this._astProject = new Project({
        compilerOptions: {
          allowJs: true,
          jsx: 4,
          skipAddingFilesFromTsConfig: true,
        },
      })
    }
    return this._astProject
  }

  getCapabilities(): Capability {
    return {
      name: this.name,
      description: '代码智能：符号索引、引用追踪',
      queryTypes: ['findSymbol', 'findReferences', 'findCallers', 'findDependencies', 'getSymbolCard', 'getSymbolCardsBatch', 'resolveUsage', 'resolveComponent', 'resolveComponents', 'detectFrameworks', 'locateEditTargets'],
      actionTypes: ['reindex'],
    }
  }

  async initialize(): Promise<void> {
    this.status = 'initializing'
    // ts-morph 在 parseFile 时懒初始化
    this.status = 'ready'
  }

  async index(rootPath: string): Promise<void> {
    const normalizedRootPath = normalizeProjectPath(rootPath)
    this.rootPath = normalizedRootPath
    this.status = 'initializing'
    this.indexSource = 'none'
    this.lastIndexError = null
    this.store?.close()
    this.store = new ProjectStore(normalizedRootPath)
    this.queryEngine = null
    workspace.registerProject(normalizedRootPath)

    try {
      this.emit({ type: 'index:start', payload: { rootPath: normalizedRootPath } })

      // 1. Scanner：发现文件
      const files = scanProject(normalizedRootPath)
      this.emit({ type: 'index:scanned', payload: { count: files.length } })

      // 2. 增量 diff：检测新增、修改、删除的文件
      const existingFiles = this.store.getFileMetadata()
      const currentPaths = new Set(files.map(f => f.path))
      const skipFiles = new Set<string>()

      for (const file of files) {
        const existing = existingFiles.get(file.path)
        if (existing && existing.hash === file.hash && existing.symbolHash) {
          skipFiles.add(file.path)
        }
      }

      // 删除磁盘上已不存在的文件
      for (const [path] of existingFiles) {
        if (!currentPaths.has(path)) {
          this.store.deleteFile(path)
        }
      }

      const skipped = skipFiles.size
      const changed = files.length - skipped
      if (skipped > 0) {
        console.log(`[CodeRuntime] Incremental: ${changed} changed, ${skipped} unchanged`)
      }

      // 3. SymbolIndexer：解析 + 提取 + 写入（跳过未变化的文件）
      const result = buildIndex(files, normalizedRootPath, this.store, (progress) => {
        this.emit({ type: 'index:progress', payload: progress })
      }, skipFiles)

      // 4. 更新增量字段（mtime, prev_hash, symbol_hash）
      // 只更新实际变化的文件，跳过的文件保留原有 symbol_hash
      for (const file of files) {
        if (skipFiles.has(file.path)) continue
        const existing = existingFiles.get(file.path)
        const symHash = result.symbolHashes.get(file.path) ?? ''
        this.store.updateFile(file.path, file.hash, existing?.hash ?? file.hash, file.mtime, symHash)
      }

      const stats = this.store.getStats()
      console.log(`[CodeRuntime] Indexed delta: ${result.totalFiles} files, ${result.totalSymbols} symbols, ${result.totalReferences} refs, ${result.totalCallEdges} call edges, ${result.totalDependencies} deps, ${result.totalAssignments} assignments`)
      console.log(`[CodeRuntime] Query store ready (${changed} changed, ${skipped} restored): ${stats.files} files, ${stats.symbols} symbols, ${stats.references} refs, ${stats.callEdges} call edges, ${stats.dependencies} deps, ${stats.assignments} assignments`)

      // 5. 初始化查询引擎
      this.queryEngine = new QueryEngine(this.store)

      workspace.markIndexed(normalizedRootPath)
      this.indexSource = 'fresh-index'
      this.status = 'ready'
      this.emit({ type: 'index:complete', payload: { ...result, finalStats: stats } })
    } catch (err: any) {
      this.queryEngine = null
      this.indexSource = 'index-failed'
      this.lastIndexError = err.message
      this.status = 'error'
      this.emit({ type: 'index:error', payload: { error: err.message } })
      throw err
    }
  }

  async destroy(): Promise<void> {
    this.store?.close()
    this.store = null
    this.queryEngine = null
    this.rootPath = null
    this.eventHandlers.clear()
    if (this._astProject) {
      this._astProject = null
    }
    this.indexSource = 'none'
    this.lastIndexError = null
    this.status = 'idle'
  }

  // ─── 查询 ─────────────────────────────────────────────

  /**
   * 设置项目路径并尝试从 SQLite 恢复索引
   * 用于服务器重启后恢复状态
   */
  setRootPath(rootPath: string): void {
    const normalizedRootPath = normalizeProjectPath(rootPath)
    if (this.rootPath === normalizedRootPath && this.queryEngine) return

    this.store?.close()
    this.rootPath = normalizedRootPath
    this.store = new ProjectStore(normalizedRootPath)
    this.queryEngine = null
    const count = (this.store as any).db.prepare('SELECT COUNT(*) as c FROM symbols').get() as any
    if (count && count.c > 0) {
      this.queryEngine = new QueryEngine(this.store)
      this.status = 'ready'
      this.indexSource = 'restored-cache'
      this.lastIndexError = null
      const stats = this.store.getStats()
      console.log(`[CodeRuntime] Restored query store from SQLite: ${stats.files} files, ${stats.symbols} symbols, ${stats.references} refs, ${stats.callEdges} call edges, ${stats.dependencies} deps, ${stats.assignments} assignments`)
    } else {
      // initialize() 只表示 Runtime 本身已初始化，不代表当前项目已有可查询索引。
      // 必须显式回到 idle，让 chat 路由触发并等待项目索引完成。
      this.status = 'idle'
      this.indexSource = 'none'
      // DB 为空但 files 表可能有残留数据，清空以确保下次索引不会被跳过
      const fileCount = (this.store as any).db.prepare('SELECT COUNT(*) as c FROM files').get() as any
      if (fileCount && fileCount.c > 0) {
        console.log(`[CodeRuntime] DB has ${fileCount.c} files but 0 symbols, clearing stale data`)
        this.store.clearAll()
        this.indexSource = 'stale-cache'
      }
    }
  }


  async search(query: Query): Promise<Result> {
    if (!this.queryEngine) return { success: false, error: 'Not indexed. Call index() first.' }

    switch (query.type) {
      case 'findSymbol':
        return { success: true, data: this.queryEngine.findSymbol(query.name as string, query.kind as string | undefined) }
      case 'findReferences':
        return { success: true, data: this.queryEngine.findReferences(Number(query.symbolId)) }
      case 'findCallers':
        return { success: true, data: this.queryEngine.findCallers(Number(query.symbolId)) }
      case 'findDependencies':
        return { success: true, data: this.queryEngine.findDependencies(query.target as string) }
      case 'getSymbolCard': {
        const card = buildSymbolCard(this.store!, query.name as string, query.kind as string | undefined)
        return { success: true, data: card }
      }
      case 'getSymbolCardsBatch': {
        const names = query.names as string[]
        const cards = buildCardsBatch(this.store!, names)
        return { success: true, data: cards }
      }
      case 'resolveUsage': {
        const file = query.file as string
        const name = query.name as string
        if (!file || !name) return { success: false, error: 'file and name are required' }
        const result = resolveUsage(this.store!, file, name, this.rootPath!)
        return { success: true, data: result }
      }
      case 'resolveComponent': {
        const name = query.name as string
        if (!name) return { success: false, error: 'name is required' }
        const result = resolveComponent(name, this.store!, this.rootPath!)
        return { success: true, data: result }
      }
      case 'resolveComponents': {
        const names = query.names as string[]
        if (!names) return { success: false, error: 'names is required' }
        const result = resolveComponents(names, this.store!, this.rootPath!)
        return { success: true, data: result }
      }
      case 'detectFrameworks': {
        const result = detectFrameworks(this.rootPath!)
        return { success: true, data: result }
      }
      case 'locateEditTargets': {
        const message = query.message as string
        if (!message) return { success: false, error: 'message is required' }
        const result = await this.buildEditContext(message)
        return { success: true, data: result }
      }
      default:
        return { success: false, error: `Unknown query type: ${query.type}` }
    }
  }

  async buildEditContext(message: string): Promise<EditContextResult> {
    if (!this.rootPath) {
      return { mentionedFiles: [], targets: [], prompt: '' }
    }
    return buildCodeEditContext(this.rootPath, message)
  }

  /**
   * 高层 lookup 接口
   *
   * 内部自行判断 entity 类型，编排 findSymbol → getSymbolCard → usageResolver
   * 外部不需要知道内部 API
   */
  async lookup(entity: Entity): Promise<{ success: boolean; data?: LookupSymbolResult | LookupComponentResult; error?: string }> {
    if (!this.queryEngine || !this.store) {
      return { success: false, error: 'Not indexed' }
    }

    // 组件查找
    if (entity.type === 'component') {
      const comp = resolveComponent(entity.name, this.store, this.rootPath!)
      if (!comp) {
        return { success: false, error: `Component "${entity.name}" not found` }
      }

      const result: LookupComponentResult = {
        name: entity.name,
        source: comp.source as 'local' | 'framework',
      }

      if (comp.source === 'local') {
        result.file = (comp as any).definitionFile
        result.line = (comp as any).definitionLine
        // 尝试获取 symbol card
        const card = buildSymbolCard(this.store, entity.name)
        if (card) result.card = { text: card.text }
      } else {
        result.package = (comp as any).package
      }

      return { success: true, data: result }
    }

    // 符号 / 文件查找
    const name = entity.name

    // 1. findSymbol
    const symbols = this.queryEngine.findSymbol(name)
    if (!symbols || symbols.length === 0) {
      // 文件类型直接返回路径信息
      if (entity.type === 'file') {
        return { success: true, data: { name, kind: 'file', file: name, line: 0 } as LookupSymbolResult }
      }
      return { success: false, error: `Symbol "${name}" not found` }
    }

    const sym = symbols[0]

    // 2. getSymbolCard
    const card = buildSymbolCard(this.store, name)

    // 3. findReferences (用于 usages)
    const refs = this.queryEngine.findReferences(sym.id)

    // 4. findCallers
    const callers = this.queryEngine.findCallers(sym.id)

    const result: LookupSymbolResult = {
      name: sym.name,
      kind: sym.kind,
      file: sym.file_path,
      line: sym.line,
      card: card ? {
        text: card.text,
        totalRefs: card.totalRefs,
        refFiles: card.refFiles,
        consumers: card.consumers,
        exported: card.exported,
        risk: card.risk,
      } : undefined,
      usages: refs?.slice(0, 20).map((r: any) => ({
        file: r.file_path,
        line: r.line,
        kind: r.kind,
      })),
      callers: callers?.slice(0, 10).map((c: any) => ({
        name: c.name,
        file: c.file_path,
        line: c.line,
      })),
    }

    // P1.5: 函数体预览（定义位置起前 20 行）
    result.bodyPreview = this.readBodyPreview(sym.file_path, sym.line, 20)

    // P1: 代表性调用（从不同模块各挑一个，读 ±3 行代码）
    if (refs && refs.length > 0) {
      result.representativeUsages = this.pickRepresentativeUsages(refs, 3)
    }

    return { success: true, data: result }
  }

  /**
   * 读取函数体预览（P1.5）
   * 从定义行开始，读取指定行数
   */
  private readBodyPreview(filePath: string, startLine: number, maxLines: number): string | undefined {
    try {
      const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.rootPath!, filePath)
      const content = fs.readFileSync(absPath, 'utf-8')
      const lines = content.split('\n')
      // startLine 是 1-based，转为 0-based
      const start = Math.max(0, startLine - 1)
      const end = Math.min(lines.length, start + maxLines)
      const snippet = lines.slice(start, end).join('\n').trim()
      return snippet || undefined
    } catch {
      return undefined
    }
  }

  /**
   * 用 ts-morph AST 解析函数，提取完整函数体
   * 比 readBodyPreview 可靠：不靠行数猜测，直接从 AST 提取
   */
  private resolveFunctionBody(filePath: string, definitionLine: number): string | undefined {
    try {
      const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.rootPath!, filePath)
      if (!fs.existsSync(absPath)) return undefined

      const ast = this.getAstProject()
      const sourceFile = ast.createSourceFile(`temp_${filePath}`, fs.readFileSync(absPath, 'utf-8'), { overwrite: true })

      // 找到定义行附近的函数声明
      let foundBody: string | undefined
      sourceFile.getFunctions().forEach(fn => {
        const fnLine = fn.getStartLineNumber()
        // 容差 ±2 行（因为 Vue SFC 的 <script> 偏移可能不准）
        if (Math.abs(fnLine - definitionLine) <= 2) {
          const body = fn.getBody()?.getText()
          if (body) {
            foundBody = body.trim()
          }
        }
      })

      // 如果没找到函数，尝试箭头函数 / const fn = () => { ... }
      if (!foundBody) {
        sourceFile.getVariableDeclarations().forEach(varDecl => {
          const varLine = varDecl.getInitializer()
            ? varDecl.getInitializer()!.getStartLineNumber()
            : varDecl.getStartLineNumber()
          if (Math.abs(varLine - definitionLine) <= 2) {
            const init = varDecl.getInitializer()
            if (init && (init.isKind(SyntaxKind.ArrowFunction) || init.isKind(SyntaxKind.FunctionExpression))) {
              const body = init.getText()
              if (body) foundBody = body.trim()
            }
          }
        })
      }

      ast.removeSourceFile(sourceFile)
      return foundBody
    } catch {
      return undefined
    }
  }

  /**
   * 挑选代表性调用（P1）
   * 从不同模块各挑一个，读 ±3 行代码
   */
  private pickRepresentativeUsages(refs: any[], maxCount: number): Array<{ file: string; line: number; code?: string }> {
    const result: Array<{ file: string; line: number; code?: string }> = []
    const seenModules = new Set<string>()

    for (const ref of refs) {
      if (result.length >= maxCount) break

      // 按目录前缀去重，确保来自不同模块
      const mod = ref.file_path.split('/').slice(0, 3).join('/')
      if (seenModules.has(mod)) continue
      seenModules.add(mod)

      // 读取 ±3 行代码
      const code = this.readSnippet(ref.file_path, ref.line, 3)
      result.push({ file: ref.file_path, line: ref.line, code })
    }

    // 如果去重后不够，从剩余的补充
    if (result.length < maxCount) {
      for (const ref of refs) {
        if (result.length >= maxCount) break
        if (result.some(r => r.file === ref.file_path && r.line === ref.line)) continue
        const code = this.readSnippet(ref.file_path, ref.line, 3)
        result.push({ file: ref.file_path, line: ref.line, code })
      }
    }

    return result
  }

  /**
   * 读取指定行号 ±N 行的代码片段
   */
  private readSnippet(filePath: string, centerLine: number, context: number): string | undefined {
    try {
      const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.rootPath!, filePath)
      const content = fs.readFileSync(absPath, 'utf-8')
      const lines = content.split('\n')
      const start = Math.max(0, centerLine - 1 - context)
      const end = Math.min(lines.length, centerLine + context)
      const snippet = lines.slice(start, end).map((l, i) => {
        const lineNum = start + i + 1
        const marker = lineNum === centerLine ? '>' : ' '
        return `${marker} ${lineNum}: ${l}`
      }).join('\n')
      return snippet.trim() || undefined
    } catch {
      return undefined
    }
  }

  async execute(action: Action): Promise<Result> {
    switch (action.type) {
      case 'reindex':
        if (!this.rootPath) return { success: false, error: 'No root path set' }
        await this.index(this.rootPath)
        return { success: true }
      default:
        return { success: false, error: `Unknown action type: ${action.type}` }
    }
  }

  // ─── 变量追踪 ─────────────────────────────────────────

  /**
   * 追踪变量的赋值链
   *
   * 返回：定义信息 + 所有赋值点（含来源表达式和所在函数）
   */
  async traceVariable(entity: Entity): Promise<{ success: boolean; data?: VariableKnowledge; error?: string }> {
    if (!this.queryEngine || !this.store) {
      return { success: false, error: 'Not indexed' }
    }

    // 1. findSymbol
    const symbols = this.queryEngine.findSymbol(entity.name)
    if (!symbols || symbols.length === 0) {
      return { success: false, error: `Symbol "${entity.name}" not found` }
    }

    const sym = symbols[0]

    // 2. findAssignments
    const assignments = this.queryEngine.findAssignments(sym.id)

    // 3. findReferences（读取点）
    const refs = this.queryEngine.findReferences(sym.id)

    // 4. 排序 + 构建 VariableKnowledge
    const knowledge = this.buildVariableKnowledge(sym, assignments, refs)

    return { success: true, data: knowledge }
  }

  fillInvestigationRequirements(
    requirementPlan: EvidenceRequirementPlan,
    seedKnowledge: VariableKnowledge[],
  ): {
    entities: Entity[]
    notes: Array<{ slot: string; entity: string; reason: string; from?: string }>
  } {
    const entities: Entity[] = []
    const notes: Array<{ slot: string; entity: string; reason: string; from?: string }> = []
    const seen = new Set(requirementPlan.explicitEntities.map(entity => entity.name))
    const anchorNames = requirementPlan.explicitEntities
      .filter(entity => entity.type === 'symbol')
      .map(entity => entity.name)

    if (anchorNames.length === 0) return { entities, notes }

    const shouldExpandValueSide = requirementPlan.slots.some(
      slot => slot.strategy === 'expand-from-anchor-usage' || slot.kind === 'value-side-flow',
    )
    if (!shouldExpandValueSide) return { entities, notes }

    for (const knowledge of seedKnowledge) {
      for (const text of this.collectEvidenceTexts(knowledge)) {
        for (const target of this.findAssignmentTargetRoots(text, anchorNames)) {
          if (seen.has(target)) continue
          seen.add(target)

          entities.push({ type: 'symbol', name: target, raw: target })
          notes.push({
            slot: 'value-side-flow',
            entity: target,
            reason: 'assignment target found in explicit anchor usage',
            from: this.compactOneLine(text),
          })
        }
      }
    }

    return { entities, notes }
  }

  /**
   * 构建 VariableKnowledge（排序后的结构化知识）
   *
   * 排序逻辑：
   * - origin: init 赋值（ref() / reactive() 的初始值）
   * - primaryAssignment: 从外部数据源赋值（API、params、config 等）
   * - primaryReads: 函数调用（transform）或关键模板使用
   * - otherAssignments: 其他赋值
   */
  private buildVariableKnowledge(sym: any, assignments: any[], refs: any[]): VariableKnowledge {
    const knowledge: VariableKnowledge = {
      name: sym.name,
      kind: sym.kind,
      definition: { file: sym.file_path, line: sym.line },
    }

    // ─── 排序 assignments ───────────────────────────────

    let origin: any = null
    let primary: any = null
    const others: any[] = []

    for (const a of assignments) {
      const enriched = {
        file: a.file_path,
        line: a.line,
        expr: a.source_expr || '',
        enclosingSymbol: a.enclosing_symbol,
        code: this.readSnippet(a.file_path, a.line, 50),
      }

      if (a.kind === 'init') {
        // init 是 origin（值的真正来源）
        origin = enriched
      } else if (this.isExternalSource(a.source_expr)) {
        // 第一条外部赋值作为 primary，其余外部赋值也必须保留。
        // reactive 对象的多个属性通常会分别赋值；反复覆盖 primary 会导致
        // high/low 等关键链路只剩最后一个属性。
        if (!primary) primary = enriched
        else others.push(enriched)
      } else {
        others.push(enriched)
      }
    }

    knowledge.origin = origin
    knowledge.primaryAssignment = primary
    if (others.length > 0) {
      knowledge.otherAssignments = others
    }

    // ─── 排序 references（reads）─────────────────────────

    const primaryReads: VariableKnowledge['primaryReads'] = []

    // 收集函数调用类引用（transform 了变量的值）
    const callRefs = refs.filter((r: any) => r.context === 'call')
    const otherRefs = refs.filter((r: any) => r.context !== 'call')

    // 函数调用 → primary reads（最重要，展示了变量怎么被使用/转换）
    for (const r of callRefs.slice(0, 3)) {
      primaryReads!.push({
        file: r.file_path,
        line: r.line,
        context: r.context,
        code: this.readSnippet(r.file_path, r.line, 2),
      })
    }

    // 从非 call 引用中挑一个有代表性的（如 template 使用）
    if (otherRefs.length > 0 && primaryReads!.length < 3) {
      // 按文件去重，挑不同模块的
      const seenFiles = new Set(primaryReads!.map(r => r.file))
      for (const r of otherRefs) {
        if (seenFiles.has(r.file_path)) continue
        primaryReads!.push({
          file: r.file_path,
          line: r.line,
          context: r.context,
          code: this.readSnippet(r.file_path, r.line, 2),
        })
        seenFiles.add(r.file_path)
        break
      }
    }

    const otherReadsCount = refs.length - primaryReads!.length

    if (primaryReads!.length > 0) {
      knowledge.primaryReads = primaryReads
    }
    if (otherReadsCount > 0) {
      knowledge.otherReadsCount = otherReadsCount
    }

    // ─── Dual-chain evidence ───────────────────────────

    const dataFlow: EvidenceFlowNode[] = [
      {
        role: 'definition',
        file: sym.file_path,
        line: sym.line,
        note: `${sym.name} (${sym.kind})`,
      },
    ]

    if (origin) {
      dataFlow.push({
        role: primary ? 'assignment' : 'source',
        file: origin.file,
        line: origin.line,
        expr: origin.expr,
        context: origin.enclosingSymbol,
        code: origin.code,
        note: primary ? '初始化值，不一定是运行时真实来源' : '当前可见的数据来源',
      })
    }

    if (primary) {
      dataFlow.push({
        role: 'source',
        file: primary.file,
        line: primary.line,
        expr: primary.expr,
        context: primary.enclosingSymbol,
        code: primary.code,
        note: '外部数据/API/配置/props/store 进入变量的位置',
      })
    }

    for (const item of others.slice(0, 4)) {
      dataFlow.push({
        role: 'assignment',
        file: item.file,
        line: item.line,
        expr: item.expr,
        context: item.enclosingSymbol,
        code: item.code,
      })
    }

    const transformKeys = new Set<string>()

    const addResolvedTransforms = (text: string | undefined, file: string, line: number, context?: string) => {
      if (!text) return

      // 引用索引把 `obj.high = convertBs(...)` 记录为属性 read，而不是 call。
      // 因此必须同时从赋值表达式/代码片段中发现调用，不能只依赖 callRefs。
      const callPattern = /\b([A-Za-z_$][\w$]*)\s*\(/g
      const ignored = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'ref', 'reactive'])
      let match: RegExpExecArray | null
      while ((match = callPattern.exec(text)) !== null) {
        const funcName = match[1]
        if (ignored.has(funcName)) continue

        const symbol = this.queryEngine!.findSymbol(funcName)
        const functionSymbol = symbol?.find((candidate: any) =>
          candidate.kind === 'function' || candidate.kind === 'method'
        )
        if (!functionSymbol) continue

        const key = `${funcName}:${functionSymbol.file_path}:${functionSymbol.line}`
        if (transformKeys.has(key)) continue

        const funcBody = this.resolveFunctionBody(functionSymbol.file_path, functionSymbol.line)
        if (!funcBody) continue

        transformKeys.add(key)
        dataFlow.push({
          role: 'transform',
          file,
          line,
          expr: text,
          context: context || `${funcName}(...)`,
          code: this.readSnippet(file, line, 4),
          functionBody: funcBody,
          note: `变量进入函数 ${funcName}() — 已解析函数体`,
          resolution: 'RESOLVED',
          transformName: funcName,
        })
      }
    }

    // 先从赋值链发现转换函数。这是 reactive 属性赋值最可靠的入口。
    for (const item of [primary, ...others].filter(Boolean)) {
      addResolvedTransforms(item.expr, item.file, item.line, item.expr)
    }

    // 变量作为参数传入函数时，引用本身通常只是 read；再从代表性读取代码发现调用。
    for (const r of otherRefs.slice(0, 8)) {
      addResolvedTransforms(this.readSnippet(r.file_path, r.line, 2), r.file_path, r.line, r.context)
    }

    for (const r of callRefs.slice(0, 4)) {
      // 尝试解析被调用函数的实现
      const funcName = this.extractFuncName(r.context)
      let resolution: ResolutionStatus = 'UNRESOLVED'
      let funcBody: string | undefined

      if (funcName) {
        const symbol = this.queryEngine!.findSymbol(funcName)
        if (symbol && symbol.length > 0) {
          // 函数在索引中存在 → 尝试读取函数体
          resolution = 'PARTIAL'
          funcBody = this.resolveFunctionBody(symbol[0].file_path, symbol[0].line)
          if (funcBody) resolution = 'RESOLVED'
        }
      }

      const node: EvidenceFlowNode = {
        role: 'transform',
        file: r.file_path,
        line: r.line,
        context: r.context,
        code: this.readSnippet(r.file_path, r.line, 4),
        note: '变量进入函数调用/计算路径',
        resolution,
      }
      if (funcBody) {
        const resolvedSymbol = this.queryEngine!.findSymbol(funcName!)?.[0]
        const key = resolvedSymbol
          ? `${funcName}:${resolvedSymbol.file_path}:${resolvedSymbol.line}`
          : `${funcName}:${r.file_path}:${r.line}`
        if (transformKeys.has(key)) continue
        transformKeys.add(key)
        // 完整函数体只交给 Semantic Kernel；Prompt 中的 D* 节点保留调用点片段。
        node.functionBody = funcBody
        node.note = `变量进入函数 ${funcName}() — 已解析函数体`
        node.transformName = funcName!
      }
      dataFlow.push(node)
    }

    const semanticFlow: EvidenceFlowNode[] = []
    for (const r of otherRefs.slice(0, 5)) {
      semanticFlow.push({
        role: this.isLikelyDisplayRef(r) ? 'display' : 'consumer',
        file: r.file_path,
        line: r.line,
        context: r.context,
        code: this.readSnippet(r.file_path, r.line, 4),
        note: this.isLikelyDisplayRef(r) ? '可能影响 UI 展示/用户感知' : '非调用读取/消费位置',
      })
    }

    const gaps: EvidenceGap[] = []
    if (!primary && !origin) {
      gaps.push({
        target: sym.name,
        kind: 'missing-data-source',
        reason: '没有找到初始化、API、配置、props 或 store 写入证据。',
        retrievalHint: `查找 ${sym.name} 的赋值点、接口返回字段、props/store 来源`,
      })
    }
    if (semanticFlow.length === 0) {
      gaps.push({
        target: sym.name,
        kind: 'missing-semantic',
        reason: '没有找到该变量对应的 UI 展示或用户感知位置。',
        retrievalHint: `查找模板/组件中读取或展示 ${sym.name} 的位置`,
      })
    }

    knowledge.dataFlow = dataFlow
    knowledge.semanticFlow = semanticFlow
    if (gaps.length > 0) {
      knowledge.gaps = gaps
    }

    return knowledge
  }

  /**
   * 判断赋值来源是否是外部数据源
   * 检查整个表达式中是否包含外部数据源引用
   */
  private isExternalSource(sourceExpr?: string): boolean {
    if (!sourceExpr) return false
    const externalPatterns = [
      /report\./, /res\./, /response\./,
      /params?\./, /query\./,
      /api\./, /fetch\./, /request\./,
      /config\./, /props?\./, /store\./,
      /localStorage/, /sessionStorage/,
      /cookie/, /env\./,
    ]
    return externalPatterns.some(p => p.test(sourceExpr))
  }

  private isLikelyDisplayRef(ref: any): boolean {
    const file = String(ref.file_path ?? '')
    if (file.endsWith('.vue') || file.endsWith('.tsx') || file.endsWith('.jsx')) return true
    const context = String(ref.context ?? '')
    return context.includes('template') || context.includes('render') || context === 'read'
  }

  /** 从调用表达式中提取函数名 */
  private extractFuncName(context: string): string | null {
    if (!context) return null
    const match = context.match(/^(\w+)\s*\(/)
    return match ? match[1] : null
  }

  private collectEvidenceTexts(knowledge: VariableKnowledge): string[] {
    const texts: string[] = []
    const add = (text?: string) => {
      if (!text) return
      const compacted = text.trim()
      if (compacted) texts.push(compacted)
    }

    add(knowledge.origin?.expr)
    add(knowledge.origin?.code)
    add(knowledge.primaryAssignment?.expr)
    add(knowledge.primaryAssignment?.code)

    for (const item of knowledge.otherAssignments ?? []) {
      add(item.expr)
      add(item.code)
    }

    for (const item of knowledge.primaryReads ?? []) {
      add(item.context)
      add(item.code)
    }

    for (const item of knowledge.dataFlow ?? []) {
      add(item.expr)
      add(item.context)
      add(item.code)
    }

    for (const item of knowledge.semanticFlow ?? []) {
      add(item.context)
      add(item.code)
    }

    return [...new Set(texts)]
  }

  private findAssignmentTargetRoots(text: string, anchorNames: string[]): string[] {
    const targets: string[] = []
    const seen = new Set<string>()
    const ignoredTargets = new Set([
      'const', 'let', 'var', 'if', 'for', 'while', 'switch', 'return', 'function',
      'this', 'report', 'res', 'response', 'params', 'query', 'props', 'store',
      'console',
    ])

    for (const line of text.split('\n')) {
      if (!anchorNames.some(anchor => new RegExp(`\\b${this.escapeRegExp(anchor)}\\b`).test(line))) continue
      if (!/[A-Za-z_$][\w$]*\s*\(/.test(line)) continue

      const matches = line.matchAll(/\b([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)*\s*=\s*[^=\n]/g)
      for (const match of matches) {
        const target = match[1]
        if (!target || target.length < 3) continue
        if (ignoredTargets.has(target)) continue
        if (anchorNames.includes(target)) continue
        if (seen.has(target)) continue

        seen.add(target)
        targets.push(target)
      }
    }

    return targets
  }

  private compactOneLine(text: string): string {
    const compacted = text.replace(/\s+/g, ' ').trim()
    return compacted.length > 180 ? `${compacted.slice(0, 180)}...` : compacted
  }

  private escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  // ─── 事件系统 ─────────────────────────────────────────

  subscribe(eventType: string, handler: EventHandler): void {
    if (!this.eventHandlers.has(eventType)) this.eventHandlers.set(eventType, new Set())
    this.eventHandlers.get(eventType)!.add(handler)
  }

  unsubscribe(eventType: string, handler: EventHandler): void {
    this.eventHandlers.get(eventType)?.delete(handler)
  }

  private emit(event: Event): void {
    this.eventHandlers.get(event.type)?.forEach((h) => h(event))
  }
}
