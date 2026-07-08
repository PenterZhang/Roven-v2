/**
 * Streaming Section Parser — 从 token 流中检测 section 分界线
 *
 * LLM 按 prompt 规定的格式输出：
 *   ## FACTS
 *   ...
 *   ## ROOT CAUSE
 *   ...
 *   ## FIX
 *   ...
 *
 * 本解析器逐 token 检测这些分界线，当一个 section 完成时
 * （即遇到下一个 section 标记或流结束），通知调用方进行校验。
 */

export type SectionType = 'HEADER' | 'FACTS' | 'ROOT' | 'FIX'

export interface SectionEvent {
  /** 刚完成的 section 类型 */
  type: SectionType
  /** 该 section 的完整内容 */
  content: string
}

/**
 * 流式 section 解析器
 *
 * 使用方式：
 *   const parser = new StreamingSectionParser()
 *   for (const token of stream) {
 *     const event = parser.feed(token)
 *     if (event) → event.content 是刚完成的 section
 *   }
 *   const final = parser.end() → 最后一个 section
 */
export class StreamingSectionParser {
  private buffer = ''
  private currentType: SectionType = 'HEADER'
  private currentContent = ''
  private pendingEvent: SectionEvent | null = null

  /**
   * 喂入一个 token，返回完成的 section 事件（如果有）
   *
   * 检测策略：在累积 buffer 中查找 section 标记。
   * 找到新标记时，前一个 section 视为完成。
   */
  feed(token: string): SectionEvent | null {
    this.buffer += token
    this.currentContent += token

    // 检测是否有新的 section 标记出现
    const newType = this.detectSectionBoundary()

    if (newType !== null && newType !== this.currentType) {
      // 前一个 section 完成
      // 从 currentContent 中去掉新标记的部分
      const markerIndex = this.findMarkerIndex(newType)
      const sectionContent = markerIndex >= 0
        ? this.currentContent.substring(0, markerIndex).trimEnd()
        : this.currentContent.trimEnd()

      const event: SectionEvent = {
        type: this.currentType,
        content: sectionContent,
      }

      // 开始新 section
      this.currentType = newType
      this.currentContent = markerIndex >= 0
        ? this.currentContent.substring(markerIndex)
        : ''

      return event
    }

    return null
  }

  /**
   * 流结束，返回最后一个 section
   */
  end(): SectionEvent | null {
    const content = this.currentContent.trim()
    if (!content) return null

    return {
      type: this.currentType,
      content,
    }
  }

  /**
   * 获取当前正在累积的 section 类型
   */
  get currentSectionType(): SectionType {
    return this.currentType
  }

  /**
   * 获取当前 section 已累积的内容（用于实时显示）
   */
  get currentSectionContent(): string {
    return this.currentContent
  }

  // ─── 内部方法 ──────────────────────────────────────────

  /**
   * 检测 buffer 末尾是否出现新的 section 标记
   *
   * 返回检测到的 section 类型，或 null
   */
  private detectSectionBoundary(): SectionType | null {
    // 从后往前检测，找最近的标记
    // 注意：标记可能跨 token 边界，所以要看 buffer
    const text = this.buffer

    // 检测顺序：FIX > ROOT > FACTS（长标记优先）
    const fixMatch = text.match(/\n\s*##\s*FIX\b/i)
    const rootMatch = text.match(/\n\s*##\s*ROOT\s*CAUSE\b/i)
    const factsMatch = text.match(/\n\s*##\s*FACTS?\b/i)

    // 找最近的标记（在 buffer 中位置最靠后的）
    const markers: Array<{ type: SectionType; index: number }> = []

    if (factsMatch?.index !== undefined) {
      markers.push({ type: 'FACTS', index: factsMatch.index })
    }
    if (rootMatch?.index !== undefined) {
      markers.push({ type: 'ROOT', index: rootMatch.index })
    }
    if (fixMatch?.index !== undefined) {
      markers.push({ type: 'FIX', index: fixMatch.index })
    }

    if (markers.length === 0) return null

    // 按位置排序，取最后出现的标记
    markers.sort((a, b) => a.index - b.index)
    const latest = markers[markers.length - 1]

    // 只有当这个标记是在当前 section 内容中新出现的才返回
    // （避免重复检测已处理过的标记）
    return latest.type
  }

  /**
   * 找到指定类型标记在 currentContent 中的位置
   */
  private findMarkerIndex(type: SectionType): number {
    const patterns: Record<SectionType, RegExp> = {
      FACTS: /\n\s*##\s*FACTS?\b/i,
      ROOT: /\n\s*##\s*ROOT\s*CAUSE\b/i,
      FIX: /\n\s*##\s*FIX\b/i,
      HEADER: /\n\s*##\s*FACTS?\b/i, // HEADER 结束 = FACTS 开始
    }

    const match = this.currentContent.match(patterns[type])
    return match?.index ?? -1
  }
}
