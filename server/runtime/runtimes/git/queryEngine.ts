import type { GitStore } from './gitStore.js'
import { getBlame, getDiffStat, type BlameLine, type FileChange } from './gitScanner.js'

/**
 * Git Query Engine
 *
 * 负责：对外暴露 Git 查询能力
 */
export class QueryEngine {
  constructor(private store: GitStore, private rootPath: string) {}

  /**
   * 查询提交历史
   * 可选按文件过滤
   */
  log(options: { filePath?: string; limit?: number; since?: string }) {
    return this.store.getRecentCommits(options.limit ?? 50, options.filePath)
  }

  /**
   * 查找单个提交
   */
  findCommit(hash: string) {
    return this.store.findCommit(hash)
  }

  /**
   * 查询分支列表
   */
  getBranches() {
    return this.store.getBranches()
  }

  /**
   * 查询文件修改历史
   */
  fileHistory(filePath: string, limit: number = 20) {
    return this.store.getFileHistory(filePath, limit)
  }

  /**
   * 获取文件的 blame 信息（实时查询，不走缓存）
   */
  blame(filePath: string): BlameLine[] {
    return getBlame(this.rootPath, filePath)
  }

  /**
   * 获取两个提交之间的 diff 概要
   */
  diff(hash1: string, hash2: string): FileChange[] {
    // 先尝试从缓存查，没有则实时计算
    const changes1 = this.store.getCommitChanges(hash1)
    const changes2 = this.store.getCommitChanges(hash2)

    if (changes1.length > 0 || changes2.length > 0) {
      // 有缓存数据，但 diff 需要实时计算
    }

    return getDiffStat(this.rootPath, hash1, hash2)
  }
}
