import type { Context, ToolResult, LookupSymbolResult, LookupComponentResult, SearchHit, VariableKnowledge } from './types.js'

/**
 * ContextBuilder — 构建结构化上下文
 *
 * 职责：将 ToolResult[] 组装为统一的 Context 对象
 * 不负责格式化，不负责 Markdown
 *
 * 原则：
 *   - 输出结构化数据，供 PromptBuilder / IDE / ActionProposal 消费
 *   - 不耦合任何特定 Tool 的内部结构
 */
export class ContextBuilder {
  private context: Context = {
    symbols: [],
    components: [],
    files: [],
    searchHits: [],
    git: [],
  }

  /**
   * 添加 Tool 执行结果
   */
  addResult(result: ToolResult): this {
    if (!result.success || !result.data) return this

    switch (result.tool) {
      case 'runtime':
        this.addRuntimeResult(result.data)
        break
      case 'rg':
        this.addRgResults(result.data as SearchHit[])
        break
      case 'git':
        this.addGitResult(result.data)
        break
    }

    return this
  }

  /**
   * 批量添加结果
   */
  addResults(results: ToolResult[]): this {
    for (const r of results) this.addResult(r)
    return this
  }

  /**
   * 构建最终 Context
   */
  build(): Context {
    const variableCount = this.context.multiKnowledge?.length ?? (this.context.variableKnowledge ? 1 : 0)
    console.log(`[ContextBuilder] build: symbols=${this.context.symbols.length} components=${this.context.components.length} files=${this.context.files.length} searchHits=${this.context.searchHits.length} git=${this.context.git.length} variables=${variableCount}`)
    return { ...this.context }
  }

  addVariableKnowledge(knowledge: VariableKnowledge[]): this {
    if (knowledge.length === 0) return this
    this.context.variableKnowledge = knowledge[0]
    if (knowledge.length > 1) {
      this.context.multiKnowledge = knowledge
    }
    return this
  }

  /**
   * 是否有有效内容
   */
  isEmpty(): boolean {
    return (
      this.context.symbols.length === 0 &&
      this.context.components.length === 0 &&
      this.context.files.length === 0 &&
      this.context.searchHits.length === 0 &&
      this.context.git.length === 0
      && !this.context.variableKnowledge
      && (!this.context.multiKnowledge || this.context.multiKnowledge.length === 0)
    )
  }

  // ─── 内部方法 ─────────────────────────────────────────

  private addRuntimeResult(data: unknown) {
    const d = data as any

    // 通过字段判断是 symbol 还是 component
    if ('kind' in d && 'file' in d && 'line' in d) {
      // LookupSymbolResult
      this.context.symbols.push(d as LookupSymbolResult)
    } else if ('source' in d && ('file' in d || 'package' in d)) {
      // LookupComponentResult
      this.context.components.push(d as LookupComponentResult)
    }
  }

  private addRgResults(hits: SearchHit[]) {
    this.context.searchHits.push(...hits)
  }

  private addGitResult(data: unknown) {
    // Git 结果格式取决于查询类型，暂时直接存储
    if (Array.isArray(data)) {
      this.context.git.push(...data)
    }
  }
}
