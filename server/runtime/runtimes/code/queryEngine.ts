import type { ProjectStore } from '../../storage/projectStore.js'

/**
 * Query Engine
 *
 * 负责：对外暴露查询能力
 * 所有查询都是 Symbol 查询的变体
 */
export class QueryEngine {
  constructor(private store: ProjectStore) {}

  /**
   * 查找符号
   * time在哪？UserService在哪？这个组件在哪？
   */
  findSymbol(name: string, kind?: string) {
    return this.store.findSymbol(name, kind)
  }

  /**
   * 查找引用
   * 谁引用了 time？
   */
  findReferences(symbolId: number) {
    return this.store.findReferences(symbolId)
  }

  /**
   * 查找调用者
   * 谁调用了 login？
   */
  findCallers(symbolId: number) {
    return this.store.findCallers(symbolId)
  }

  /**
   * 查找被调用者
   * login 调用了什么？
   */
  findCallees(symbolId: number) {
    return this.store.findCallees(symbolId)
  }

  /**
   * 查找依赖
   * 这个文件依赖了什么？
   */
  findDependencies(sourceFile: string) {
    return this.store.findDependencies(sourceFile)
  }

  /**
   * 反向依赖
   * 谁依赖了这个文件？
   */
  findDependents(targetFile: string) {
    return this.store.findDependents(targetFile)
  }

  /**
   * 变量追踪
   * 这个变量从哪赋值的？
   */
  findAssignments(symbolId: number) {
    return this.store.findAssignments(symbolId)
  }
}
