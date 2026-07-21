import type { Runtime, Capability, Query, Action, Result, Event, EventHandler } from '../../types.js'
import { GitStore } from './gitStore.js'
import { isGitRepo, scanCommits, scanBranches } from './gitScanner.js'
import { QueryEngine } from './queryEngine.js'

/**
 * Git Runtime
 *
 * 职责：理解项目的版本历史和协作关系
 *
 * 内部管道：
 *   Scanner → Store → QueryEngine
 *
 * 能力：
 *   - log: 提交历史（可按文件过滤）
 *   - blame: 逐行归属
 *   - fileHistory: 文件修改历史
 *   - diff: 两个提交之间的变更概要
 *   - branch: 分支列表
 */
export class GitRuntime implements Runtime {
  readonly name = 'git'
  status: 'idle' | 'initializing' | 'ready' | 'error' = 'idle'

  private rootPath: string | null = null
  private store: GitStore | null = null
  private queryEngine: QueryEngine | null = null
  private availability: 'unknown' | 'ready' | 'unavailable' | 'failed' = 'unknown'
  private lastError: string | null = null
  private eventHandlers = new Map<string, Set<EventHandler>>()

  getCapabilities(): Capability {
    return {
      name: this.name,
      description: '版本控制：Commit 历史、Branch 关系、Diff 对比、Blame 追溯',
      queryTypes: ['log', 'findCommit', 'branch', 'fileHistory', 'blame', 'diff'],
      actionTypes: ['reindex'],
    }
  }

  async initialize(): Promise<void> {
    this.status = 'initializing'
    this.status = 'ready'
  }

  getIndexState(): {
    status: typeof this.status
    availability: typeof this.availability
    error?: string
  } {
    return {
      status: this.status,
      availability: this.availability,
      error: this.lastError ?? undefined,
    }
  }

  async index(rootPath: string): Promise<void> {
    this.rootPath = rootPath
    this.status = 'initializing'
    this.availability = 'unknown'
    this.lastError = null

    if (!isGitRepo(rootPath)) {
      const message = 'Not a git repository'
      this.queryEngine = null
      this.status = 'error'
      this.availability = 'unavailable'
      this.lastError = message
      this.emit({ type: 'index:error', payload: { error: message } })
      throw new Error(message)
    }

    try {
      this.store = new GitStore(rootPath)
      this.store.clearAll()

      this.emit({ type: 'index:start', payload: { rootPath } })

      // 1. 索引提交历史
      const commits = scanCommits(rootPath, 500)
      for (const commit of commits) {
        this.store.addCommit({
          hash: commit.hash,
          shortHash: commit.shortHash,
          author: commit.author,
          email: commit.email,
          date: commit.date,
          message: commit.message,
        })
        for (const file of commit.files) {
          this.store.addFileChange({
            commitHash: commit.hash,
            filePath: file.filePath,
            changeType: file.changeType,
            additions: file.additions,
            deletions: file.deletions,
          })
        }
      }

      this.emit({ type: 'index:commits', payload: { count: commits.length } })

      // 2. 索引分支
      const branches = scanBranches(rootPath)
      for (const branch of branches) {
        this.store.addBranch(branch)
      }

      this.emit({ type: 'index:branches', payload: { count: branches.length } })

      // 3. 初始化查询引擎
      this.queryEngine = new QueryEngine(this.store, rootPath)

      this.status = 'ready'
      this.availability = 'ready'
      this.emit({ type: 'index:complete', payload: { commits: commits.length, branches: branches.length } })
    } catch (err: any) {
      this.queryEngine = null
      this.status = 'error'
      this.availability = 'failed'
      this.lastError = err.message
      this.emit({ type: 'index:error', payload: { error: err.message } })
      throw err
    }
  }

  /**
   * 设置项目路径并尝试从 SQLite 恢复索引
   */
  setRootPath(rootPath: string): void {
    if (this.rootPath === rootPath && this.queryEngine) return
    this.rootPath = rootPath
    if (!isGitRepo(rootPath)) {
      this.store?.close()
      this.store = null
      this.queryEngine = null
      this.status = 'error'
      this.availability = 'unavailable'
      this.lastError = 'Not a git repository'
      console.log(`[GitRuntime] Unavailable: ${rootPath} is not a git repository`)
      return
    }
    this.store = new GitStore(rootPath)
    this.queryEngine = new QueryEngine(this.store, rootPath)
    this.status = 'ready'
    this.availability = 'ready'
    this.lastError = null
    console.log(`[GitRuntime] Restored from SQLite: ${rootPath}`)
  }

  async search(query: Query): Promise<Result> {
    if (!this.queryEngine) return { success: false, error: 'Not indexed. Call index() first.' }

    try {
      switch (query.type) {
        case 'log':
          return {
            success: true,
            data: this.queryEngine.log({
              filePath: query.filePath as string | undefined,
              limit: query.limit as number | undefined,
              since: query.since as string | undefined,
            }),
          }

        case 'findCommit':
          if (!query.hash) return { success: false, error: 'hash is required' }
          return { success: true, data: this.queryEngine.findCommit(query.hash as string) }

        case 'branch':
          return { success: true, data: this.queryEngine.getBranches() }

        case 'fileHistory':
          if (!query.filePath) return { success: false, error: 'filePath is required' }
          return {
            success: true,
            data: this.queryEngine.fileHistory(query.filePath as string, query.limit as number | undefined),
          }

        case 'blame':
          if (!query.filePath) return { success: false, error: 'filePath is required' }
          return { success: true, data: this.queryEngine.blame(query.filePath as string) }

        case 'diff':
          if (!query.hash1 || !query.hash2) return { success: false, error: 'hash1 and hash2 are required' }
          return { success: true, data: this.queryEngine.diff(query.hash1 as string, query.hash2 as string) }

        default:
          return { success: false, error: `Unknown query type: ${query.type}` }
      }
    } catch (err: any) {
      return { success: false, error: err.message }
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

  async destroy(): Promise<void> {
    this.store?.close()
    this.store = null
    this.queryEngine = null
    this.rootPath = null
    this.availability = 'unknown'
    this.lastError = null
    this.eventHandlers.clear()
    this.status = 'idle'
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
