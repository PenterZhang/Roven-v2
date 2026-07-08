/**
 * Vue SFC Parser
 *
 * 从 .vue 文件中提取 <script> 块，并支持替换
 */

export interface ScriptBlock {
  /** 脚本内容 */
  content: string
  /** 在原文件中的起始位置（包含 <script> 标签） */
  start: number
  /** 在原文件中的结束位置（包含 </script> 标签） */
  end: number
  /** 脚本内容的起始位置（<script> 标签之后） */
  contentStart: number
  /** 脚本内容的结束位置（</script> 标签之前） */
  contentEnd: number
  /** 是否是 <script setup> */
  isSetup: boolean
}

/**
 * 从 Vue SFC 中提取 <script> 块
 */
export function extractScript(vueContent: string): ScriptBlock | null {
  // 匹配 <script> 或 <script setup>
  const scriptRegex = /<script(\s+setup)?[^>]*>([\s\S]*?)<\/script>/
  const match = vueContent.match(scriptRegex)

  if (!match) return null

  const fullMatch = match[0]
  const isSetup = !!match[1]
  const content = match[2]

  const start = match.index!
  const end = start + fullMatch.length

  // 计算内容的精确位置
  const openTagEnd = vueContent.indexOf('>', start) + 1
  const closeTagStart = vueContent.lastIndexOf('</script>', end)

  return {
    content,
    start,
    end,
    contentStart: openTagEnd,
    contentEnd: closeTagStart,
    isSetup,
  }
}

/**
 * 替换 Vue SFC 中的 <script> 内容
 */
export function replaceScript(vueContent: string, script: ScriptBlock, newContent: string): string {
  return (
    vueContent.slice(0, script.contentStart) +
    newContent +
    vueContent.slice(script.contentEnd)
  )
}
