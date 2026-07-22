import * as fs from 'fs/promises'
import * as path from 'path'
import { execSync } from 'child_process'
import { diffLines } from 'diff'
import type { FilePatch, CodeEdit } from './types.js'

interface Hunk {
  oldStart: number
  contextLines: string[]    // 前置上下文行（变更之前的行）
  removedLines: string[]    // 删除行
  addedLines: string[]      // 新增行
  trailingContext: string[] // 尾部上下文行（变更之后的行）
}

export interface DiffParseResult {
  patches: FilePatch[]
  errors: string[]
  diagnostics: DiffDiagnostic[]
}

export type DiffDiagnosticCode =
  | 'NO_DIFF_BLOCK'
  | 'NO_FILE_HUNKS'
  | 'FILE_NOT_FOUND'
  | 'NO_APPLICABLE_EDITS'
  | 'INSERTION_ONLY_WITHOUT_CONTEXT'
  | 'EMPTY_OLD_TEXT'
  | 'OLD_TEXT_NOT_FOUND'
  | 'HUNK_UNMATCHED'
  | 'PATCH_TOO_LARGE'
  | 'PATCH_RATIO_TOO_HIGH'
  | 'EDIT_TOO_LARGE'

export interface DiffDiagnostic {
  code: DiffDiagnosticCode
  message: string
  severity: 'error' | 'warning'
  filePath?: string
  hint?: string
  oldStart?: number
  details?: Record<string, string | number | boolean | null | undefined>
}

export interface DiffValidationResult {
  ok: boolean
  errors: string[]
  diagnostics: DiffDiagnostic[]
}

/** 内部用：带行号提示的 CodeEdit */
interface InternalEdit extends CodeEdit {
  lineHint: number
}

function formatDiagnostic(diagnostic: DiffDiagnostic): string {
  return diagnostic.filePath
    ? `${diagnostic.filePath}: ${diagnostic.message}`
    : diagnostic.message
}

function pushDiagnostic(
  diagnostics: DiffDiagnostic[] | undefined,
  errors: string[] | undefined,
  diagnostic: DiffDiagnostic,
) {
  diagnostics?.push(diagnostic)
  errors?.push(formatDiagnostic(diagnostic))
}

/**
 * Diff Engine
 *
 * 职责：读取文件内容、解析 unified diff、生成 diff 预览
 *
 * 核心链路：
 *   LLM unified diff 文本 → parseUnifiedDiff → FilePatch[] → summarize → 前端展示
 *
 * 关键设计：不信任 hunk 头的行号，用上下文内容匹配实际位置
 */
export class DiffEngine {
  constructor(private rootPath: string) {}

  validatePatches(
    patches: FilePatch[],
    options: { maxChangedLines?: number; maxChangedRatio?: number } = {},
  ): DiffValidationResult {
    const maxChangedLines = options.maxChangedLines ?? 120
    const maxChangedRatio = options.maxChangedRatio ?? 0.35
    const errors: string[] = []
    const diagnostics: DiffDiagnostic[] = []

    for (const patch of patches) {
      const oldLineCount = Math.max(1, patch.originalContent.split('\n').length)
      let addedLines = 0
      let removedLines = 0

      for (const part of diffLines(patch.originalContent, patch.modifiedContent)) {
        const lineCount = part.value.split('\n').length - (part.value.endsWith('\n') ? 1 : 0)
        if (part.added) addedLines += lineCount
        if (part.removed) removedLines += lineCount
      }

      const changedLines = addedLines + removedLines
      const changedRatio = changedLines / oldLineCount
      if (changedLines > maxChangedLines) {
        pushDiagnostic(diagnostics, errors, {
          code: 'PATCH_TOO_LARGE',
          severity: 'error',
          filePath: patch.filePath,
          message: `changed ${changedLines} lines, exceeds ${maxChangedLines}`,
          hint: 'Split the change into a smaller patch or target a narrower block.',
          details: { changedLines, maxChangedLines },
        })
      }
      if (changedRatio > maxChangedRatio) {
        pushDiagnostic(diagnostics, errors, {
          code: 'PATCH_RATIO_TOO_HIGH',
          severity: 'error',
          filePath: patch.filePath,
          message: `changed ${(changedRatio * 100).toFixed(1)}% of file, exceeds ${(maxChangedRatio * 100).toFixed(0)}%`,
          hint: 'Avoid whole-file rewrites; replace only the located target block.',
          details: { changedRatio, maxChangedRatio },
        })
      }
      for (const edit of patch.edits) {
        if (edit.oldText.length === 0) {
          pushDiagnostic(diagnostics, errors, {
            code: 'EMPTY_OLD_TEXT',
            severity: 'error',
            filePath: patch.filePath,
            message: 'empty oldText edit is not supported',
            hint: 'Represent insertions by replacing a surrounding target block, not by using an empty oldText.',
          })
          continue
        }
        const editOldLines = edit.oldText.split('\n').length
        const editNewLines = edit.newText.split('\n').length
        if (editOldLines + editNewLines > maxChangedLines) {
          pushDiagnostic(diagnostics, errors, {
            code: 'EDIT_TOO_LARGE',
            severity: 'error',
            filePath: patch.filePath,
            message: `single edit is too large (${editOldLines + editNewLines} lines)`,
            hint: 'Reduce the edit to the smallest replacement block.',
            details: { editLines: editOldLines + editNewLines, maxChangedLines },
          })
        }
      }
    }

    return { ok: errors.length === 0, errors, diagnostics }
  }

  /**
   * 从 LLM 输出中提取 unified diff 并转为 FilePatch[]
   *
   * 关键容错：当 LLM 给出的文件路径不对时，用删除行的内容在项目中搜索正确的文件
   */
  async parseUnifiedDiff(text: string): Promise<FilePatch[]> {
    const result = await this.parseUnifiedDiffWithDiagnostics(text)
    return result.patches
  }

  async parseUnifiedDiffWithDiagnostics(text: string): Promise<DiffParseResult> {
    const errors: string[] = []
    const diagnostics: DiffDiagnostic[] = []
    const diffBlocks = this.extractDiffBlocks(text)
    console.log(`[DiffEngine] found ${diffBlocks.length} diff block(s)`)
    if (diffBlocks.length === 0) {
      pushDiagnostic(diagnostics, errors, {
        code: 'NO_DIFF_BLOCK',
        severity: 'error',
        message: 'No unified diff block found',
        hint: 'Return a fenced ```diff block or a bare unified diff with ---/+++/@@ headers.',
      })
      return { patches: [], errors, diagnostics }
    }

    const patches: FilePatch[] = []
    for (const block of diffBlocks) {
      const files = this.parseDiffBlock(block)
      console.log(`[DiffEngine] parsed ${files.length} file(s) from diff block`)
      if (files.length === 0) {
        pushDiagnostic(diagnostics, errors, {
          code: 'NO_FILE_HUNKS',
          severity: 'error',
          message: 'Unified diff block did not contain any file hunks',
          hint: 'Include file headers and at least one @@ hunk.',
        })
      }
      for (const { filePath, hunks } of files) {
        console.log(`[DiffEngine] file=${filePath}, hunks=${hunks.length}`)

        // 收集所有 hunk 的删除行，用于文件搜索
        const allRemovedLines = hunks.flatMap(h => h.removedLines)
        const searchPattern = allRemovedLines.filter(l => l.trim().length > 0)

        // 1. 先尝试 LLM 指定的文件
        let originalContent = await this.readFile(filePath)
        let actualPath = filePath

        // 2. 文件不存在 → 搜索项目
        if (originalContent === null) {
          console.log(`[DiffEngine] file not found: ${filePath}, searching project...`)
          const found = await this.findFileByContent(searchPattern)
          if (found) {
            actualPath = found.path
            originalContent = found.content
            console.log(`[DiffEngine] found correct file: ${actualPath}`)
          } else {
            console.log(`[DiffEngine] no file contains the removed lines, skipping`)
            pushDiagnostic(diagnostics, errors, {
              code: 'FILE_NOT_FOUND',
              severity: 'error',
              filePath,
              message: 'file not found and no project file contains the removed lines',
              hint: 'Use the exact project-relative file path and include original removed lines from the current file.',
            })
            continue
          }
        }

        // 3. 尝试应用 hunk
        let modifiedContent = this.applyHunks(originalContent, hunks, errors, diagnostics, actualPath)

        // 4. 应用失败 → 搜索项目找正确文件
        if (modifiedContent === null && searchPattern.length > 0) {
          console.log(`[DiffEngine] applyHunks failed, searching project...`)
          const found = await this.findFileByContent(searchPattern)
          if (found) {
            actualPath = found.path
            originalContent = found.content
            modifiedContent = this.applyHunks(originalContent, hunks, errors, diagnostics, actualPath)
            console.log(`[DiffEngine] retried with ${actualPath}: ${modifiedContent ? 'OK' : 'FAILED'}`)
          }
        }

        if (modifiedContent === null) {
          console.log(`[DiffEngine] applyHunks failed for ${actualPath}`)
          pushDiagnostic(diagnostics, errors, {
            code: 'HUNK_UNMATCHED',
            severity: 'error',
            filePath: actualPath,
            message: 'diff hunk could not be matched to the current file content',
            hint: 'Replace the full current target block and include enough unchanged context lines.',
          })
          continue
        }

        // 计算 CodeEdit（只包含变更行，用于精确 apply）
        const edits = this.hunksToEdits(hunks, errors, diagnostics, actualPath)

        patches.push({ filePath: actualPath, originalContent, modifiedContent, edits })
      }
    }
    return {
      patches,
      errors: Array.from(new Set(errors)),
      diagnostics: this.dedupeDiagnostics(diagnostics),
    }
  }

  /**
   * 解析单个 diff 块，提取文件路径和 hunk 列表
   */
  private parseDiffBlock(block: string): Array<{
    filePath: string
    hunks: Hunk[]
  }> {
    const lines = block.split('\n')
    const files: Array<{ filePath: string; hunks: Hunk[] }> = []

    let currentFile: string | null = null
    let hunks: Hunk[] = []
    let contextLines: string[] = []   // 当前积累的前置上下文
    let removedLines: string[] = []
    let addedLines: string[] = []
    let trailingContext: string[] = [] // 变更之后的尾部上下文
    let oldStart = 0

    const flushHunk = () => {
      if (removedLines.length > 0 || addedLines.length > 0) {
        hunks.push({
          oldStart,
          contextLines: [...contextLines],
          removedLines: [...removedLines],
          addedLines: [...addedLines],
          trailingContext: [...trailingContext],
        })
      }
      // 尾部上下文变成下一个 hunk 的前置上下文
      contextLines = [...trailingContext]
      trailingContext = []
      removedLines = []
      addedLines = []
    }

    const flushFile = () => {
      flushHunk()
      if (currentFile && hunks.length > 0) {
        files.push({ filePath: this.stripDiffPrefix(currentFile), hunks })
      }
      hunks = []
      contextLines = []
    }

    for (const line of lines) {
      if (line.startsWith('--- ')) {
        flushFile()
        currentFile = line.slice(4).trim()
        continue
      }
      if (line.startsWith('+++ ')) continue

      const hunkMatch = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/)
      if (hunkMatch) {
        flushHunk()
        oldStart = parseInt(hunkMatch[1])
        continue
      }

      if (!currentFile) continue

      if (line.startsWith('+') && !line.startsWith('+++')) {
        addedLines.push(line.slice(1))
        // 新增行之后如果还有尾部上下文，需要重新积累
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        removedLines.push(line.slice(1))
      } else if (line.startsWith(' ') || line === '') {
        const content = line === '' ? '' : line.slice(1)
        if (removedLines.length > 0 || addedLines.length > 0) {
          // 变更之后的上下文行 → 尾部上下文
          trailingContext.push(content)
        } else {
          // 变更之前的上下文行 → 前置上下文
          contextLines.push(content)
        }
      }
    }

    flushFile()
    return files
  }

  /**
   * 将多个 hunk 应用到原始内容
   *
   * CodeEdit 方案：每个 hunk 只替换变更行（removed → added），
   * 上下文行仅用于定位，不参与替换。从后往前应用避免偏移。
   */
  private applyHunks(
    original: string,
    hunks: Hunk[],
    errors?: string[],
    diagnostics?: DiffDiagnostic[],
    filePath = 'diff',
  ): string | null {
    // 1. Hunk → CodeEdit
    const edits = this.hunksToEdits(hunks, errors, diagnostics, filePath)
    if (edits.length === 0) {
      pushDiagnostic(diagnostics, errors, {
        code: 'NO_APPLICABLE_EDITS',
        severity: 'error',
        filePath,
        message: 'diff did not produce any applicable edit',
        hint: 'Use a replacement hunk that contains current old lines and desired new lines.',
      })
      return null
    }

    // 2. 从后往前应用
    return this.applyEdits(original, edits, errors, diagnostics, filePath)
  }

  /**
   * 将 Hunk 列表转为 CodeEdit 列表
   * 每个 hunk → 一个 edit：只替换 removedLines → addedLines
   */
  private hunksToEdits(
    hunks: Hunk[],
    errors?: string[],
    diagnostics?: DiffDiagnostic[],
    filePath = 'diff',
  ): InternalEdit[] {
    const edits: InternalEdit[] = []
    for (const hunk of hunks) {
      const lineHint = Math.max(0, hunk.oldStart - 1)
      if (hunk.removedLines.length === 0) {
        const oldText = this.buildInsertionAnchorText(hunk)
        if (!oldText) {
          console.warn(`[DiffEngine] insertion-only hunk has insufficient context, skipping (oldStart=${hunk.oldStart})`)
          pushDiagnostic(diagnostics, errors, {
            code: 'INSERTION_ONLY_WITHOUT_CONTEXT',
            severity: 'error',
            filePath,
            oldStart: hunk.oldStart,
            message: `insertion-only hunk is not supported without surrounding context at oldStart=${hunk.oldStart}`,
            hint: 'Replace the full target block or include both leading and trailing context lines.',
          })
          continue
        }

        const beforeContext = hunk.contextLines.slice(-2)
        const afterContext = hunk.trailingContext.slice(0, 2)
        const newText = [...beforeContext, ...hunk.addedLines, ...afterContext].join('\n')
        if (oldText === newText) continue
        edits.push({ oldText, newText, lineHint })
        continue
      }

      const oldText = hunk.removedLines.join('\n')
      const newText = hunk.addedLines.join('\n')
      if (oldText === newText) continue
      edits.push({ oldText, newText, lineHint })
    }
    return edits
  }

  private buildInsertionAnchorText(hunk: Hunk): string | null {
    if (hunk.addedLines.length === 0) return null
    if (hunk.contextLines.length === 0 || hunk.trailingContext.length === 0) return null

    const beforeContext = hunk.contextLines.slice(-2)
    const afterContext = hunk.trailingContext.slice(0, 2)
    const oldText = [...beforeContext, ...afterContext].join('\n')
    return oldText.trim().length > 0 ? oldText : null
  }

  /**
   * 按 startOffset 从大到小应用 CodeEdit
   * 精确匹配 oldText → 替换为 newText，从后往前避免偏移
   */
  private applyEdits(
    content: string,
    edits: CodeEdit[],
    errors?: string[],
    diagnostics?: DiffDiagnostic[],
    filePath = 'diff',
  ): string | null {
    const positioned: Array<{ edit: CodeEdit; index: number; length: number }> = []

    for (const edit of edits) {
      if (edit.oldText.length === 0) {
        console.warn('[DiffEngine] CodeEdit oldText is empty, rejecting insertion edit')
        pushDiagnostic(diagnostics, errors, {
          code: 'EMPTY_OLD_TEXT',
          severity: 'error',
          filePath,
          message: 'empty oldText edit is not supported',
          hint: 'Represent insertions by replacing a surrounding target block, not by using an empty oldText.',
        })
        continue
      }
      const lineHint = (edit as Partial<InternalEdit>).lineHint
      let idx = typeof lineHint === 'number' ? this.findByLine(content, edit.oldText, lineHint) : -1
      if (idx === -1) {
        idx = content.indexOf(edit.oldText)
      }
      if (idx === -1) {
        idx = this.findFuzzy(content, edit.oldText)
      }
      if (idx === -1) {
        console.warn(`[DiffEngine] CodeEdit oldText not found, skipping (${edit.oldText.slice(0, 60)}...)`)
        pushDiagnostic(diagnostics, errors, {
          code: 'OLD_TEXT_NOT_FOUND',
          severity: 'error',
          filePath,
          message: 'oldText not found in current file content',
          hint: 'Refresh the target block from the current file before generating the diff.',
        })
        continue
      }
      positioned.push({ edit, index: idx, length: edit.oldText.length })
    }

    if (positioned.length === 0) return null

    // 从后往前排序（避免偏移问题）
    positioned.sort((a, b) => b.index - a.index)

    let result = content
    for (const { edit, index, length } of positioned) {
      result = result.slice(0, index) + edit.newText + result.slice(index + length)
    }

    return result
  }

  private dedupeDiagnostics(diagnostics: DiffDiagnostic[]): DiffDiagnostic[] {
    const seen = new Set<string>()
    const result: DiffDiagnostic[] = []
    for (const diagnostic of diagnostics) {
      const key = [
        diagnostic.code,
        diagnostic.filePath ?? '',
        diagnostic.message,
        diagnostic.oldStart ?? '',
      ].join('|')
      if (seen.has(key)) continue
      seen.add(key)
      result.push(diagnostic)
    }
    return result
  }

  /**
   * 将 CodeEdit 应用到文件（读取 → 应用 → 写回）
   * @returns 是否成功
   */
  async applyEditsToFile(filePath: string, edits: CodeEdit[]): Promise<boolean> {
    const content = await this.readFile(filePath)
    if (content === null) return false
    const result = this.applyEdits(content, edits)
    if (result === null) return false
    await fs.writeFile(path.resolve(this.rootPath, filePath), result, 'utf-8')
    return true
  }

  async rollbackEditsToFile(filePath: string, edits: CodeEdit[]): Promise<{ ok: boolean; changed: boolean; alreadyRolledBack: boolean }> {
    const content = await this.readFile(filePath)
    if (content === null) return { ok: false, changed: false, alreadyRolledBack: false }

    if (this.isAlreadyRolledBack(content, edits)) {
      return { ok: true, changed: false, alreadyRolledBack: true }
    }

    const reversed = edits.map(e => ({
      oldText: e.newText,
      newText: e.oldText,
      lineHint: (e as Partial<InternalEdit>).lineHint,
    }))
    const result = this.applyEdits(content, reversed)
    if (result !== null) {
      await fs.writeFile(path.resolve(this.rootPath, filePath), result, 'utf-8')
      return { ok: true, changed: true, alreadyRolledBack: false }
    }

    return { ok: false, changed: false, alreadyRolledBack: false }
  }

  private isAlreadyRolledBack(content: string, edits: CodeEdit[]): boolean {
    return edits.every((edit) =>
      this.findEditText(content, edit.oldText, (edit as Partial<InternalEdit>).lineHint) !== -1 &&
      this.findEditText(content, edit.newText, (edit as Partial<InternalEdit>).lineHint) === -1
    )
  }

  private findEditText(content: string, text: string, lineHint?: number): number {
    if (text.length === 0) return -1
    if (typeof lineHint === 'number') {
      const byLine = this.findByLine(content, text, lineHint)
      if (byLine !== -1) return byLine
    }

    const exact = content.indexOf(text)
    if (exact !== -1) return exact

    return this.findFuzzy(content, text)
  }

  /**
   * 在 content 中 lineHint 位置附近查找 oldText
   * lineHint 是 0-based 行号，先转为字符偏移再搜索
   */
  private findByLine(content: string, oldText: string, lineHint: number): number {
    if (lineHint < 0) return -1

    const lines = content.split('\n')
    if (lineHint >= lines.length) return -1

    // 计算 lineHint 行的字符偏移
    let offset = 0
    for (let i = 0; i < lineHint; i++) offset += lines[i].length + 1

    // 在 ±20 行范围内搜索
    const searchRadius = 20
    const startLine = Math.max(0, lineHint - searchRadius)
    const endLine = Math.min(lines.length, lineHint + searchRadius + 1)

    let startOffset = 0
    for (let i = 0; i < startLine; i++) startOffset += lines[i].length + 1

    let endOffset = startOffset
    for (let i = startLine; i < endLine; i++) endOffset += lines[i].length + 1

    const region = content.slice(startOffset, endOffset)
    const localIdx = region.indexOf(oldText)
    if (localIdx !== -1) return startOffset + localIdx

    return -1
  }

  /**
   * 模糊查找：标准化空白后比较
   */
  private findFuzzy(content: string, oldText: string): number {
    const normalize = (s: string) => s.replace(/\r\n/g, '\n').split('\n').map(l => l.trimEnd()).join('\n')
    const normOld = normalize(oldText)
    const normContent = normalize(content)
    const idx = normContent.indexOf(normOld)
    if (idx === -1) return -1
    // 反推原始偏移（近似）
    return idx
  }

  /**
   * 标准化行内容用于模糊比较
   * 去掉首尾空格，合并连续空格
   */
  private normalize(line: string): string {
    return line.trim().replace(/\s+/g, ' ')
  }

  /**
   * 在 origLines 中查找与 pattern 匹配的位置
   * 优先精确匹配，失败则模糊匹配（忽略首尾空格和连续空格）
   * @param hint 优先从这个位置附近开始搜索
   */
  private findMatch(origLines: string[], pattern: string[], hint: number): number {
    if (pattern.length === 0) return -1

    const patternNorm = pattern.map(l => this.normalize(l))

    // 从 hint 位置向两边扩展搜索
    const search = (start: number): number => {
      if (start < 0 || start + pattern.length > origLines.length) return -1
      // 精确匹配
      let exact = true
      for (let i = 0; i < pattern.length; i++) {
        if (origLines[start + i] !== pattern[i]) { exact = false; break }
      }
      if (exact) return start
      // 模糊匹配（标准化后比较）
      for (let i = 0; i < pattern.length; i++) {
        if (this.normalize(origLines[start + i]) !== patternNorm[i]) return -1
      }
      return start
    }

    // 先搜 hint 位置
    const hinted = search(hint)
    if (hinted !== -1) return hinted

    // hint 附近 ±20 行
    for (let offset = 1; offset <= 20; offset++) {
      const r = search(hint + offset)
      if (r !== -1) return r
      const l = search(hint - offset)
      if (l !== -1) return l
    }

    // 全局搜索
    for (let i = 0; i <= origLines.length - pattern.length; i++) {
      if (i === hint) continue
      const r = search(i)
      if (r !== -1) return r
    }

    return -1
  }

  /**
   * 清理 LLM 输出中的 markdown 引用符号
   * LLM 有时把 diff 包在 > 引用块里，导致 diff 行内容里多一个 >
   * 例如：- >someVar.value = ...（正确的应该是 -someVar.value = ...）
   *
   * 检测方式：如果任意 diff 行（-/+）的内容部分以 > 开头，说明被 markdown 引用了
   */
  private cleanMarkdownQuotes(text: string): string {
    // 检测：- 或 + 后紧跟 > 的行（markdown 引用特征）
    if (!/^[-+]\s*>/m.test(text)) return text

    console.log(`[DiffEngine] cleaning markdown quotes`)
    return text.split('\n').map(l => {
      // - >content → -content（去掉 diff 前缀后的 >）
      if (/^[-+]\s*>/.test(l)) {
        return l.replace(/^([-+]\s*)>/, '$1')
      }
      // >--- a/file → --- a/file（> 后紧跟 diff 头）
      if (/^>\s*(---|\+\+\+|@@)/.test(l)) {
        return l.replace(/^>\s*/, '')
      }
      return l
    }).join('\n')
  }

  /**
   * 从 LLM 输出文本中提取 diff 内容
   * 支持：```diff 代码块、裸 --- 格式
   */
  private extractDiffBlocks(text: string): string[] {
    // 先清理 markdown 引用符号
    text = this.cleanMarkdownQuotes(text)

    const blocks: string[] = []

    // 1. 只提取 ```diff ... ``` 代码块（必须有 diff 标记）
    const diffBlockRegex = /```diff\s*\n([\s\S]*?)```/g
    let match: RegExpExecArray | null
    while ((match = diffBlockRegex.exec(text)) !== null) {
      const content = match[1].trim()
      if (content.includes('--- ') && content.includes('+++ ')) {
        blocks.push(content)
      }
    }

    // 2. 没有 ```diff 块，提取裸 diff（--- 和 +++ 紧跟 @@ 的格式）
    if (blocks.length === 0) {
      const bareDiffMatch = text.match(/(--- [^\n]+\s*\n\+\+\+ [^\n]+\s*\n@@[^@]+@@[\s\S]*?)(?:\n\n|\n$|$)/)
      if (bareDiffMatch) {
        blocks.push(bareDiffMatch[1])
      }
    }

    return blocks
  }

  /**
   * 去掉 diff 中的 a/ 或 b/ 前缀
   * "a/src/file.vue" → "src/file.vue"
   */
  private stripDiffPrefix(filePath: string): string {
    return filePath.replace(/^[ab]\//, '')
  }

  /**
   * 在项目中搜索包含指定内容的文件
   * 使用系统 grep 快速定位候选文件，再用 findMatch 精确验证
   * @param pattern 要搜索的行（非空的删除行）
   * @returns 最佳匹配文件的路径和内容，找不到返回 null
   */
  private async findFileByContent(pattern: string[]): Promise<{ path: string; content: string } | null> {
    if (pattern.length === 0) return null

    // 取最有辨识度的行作为 grep 搜索键
    const significantLines = pattern
      .filter(l => l.trim().length > 3 && !/^[{}\s]*$/.test(l))

    if (significantLines.length === 0) return null

    // 用第一个有意义的行做 grep（转义特殊字符）
    const searchKey = significantLines[0].trim()
    if (searchKey.length < 5) return null

    // 转义 grep 特殊字符
    const escaped = searchKey.replace(/["`$\\]/g, '\\$&')

    // 系统 grep：快速搜索源码文件
    const cmd = `grep -r -l --include="*.vue" --include="*.js" --include="*.ts" --include="*.jsx" --include="*.tsx" -- "${escaped}" "${this.rootPath}" --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=build 2>/dev/null`
    let output = ''
    try {
      output = execSync(cmd, { encoding: 'utf-8', timeout: 5000 }).trim()
    } catch (e: any) {
      // grep exit code 1 = 没找到结果，不算错误
      if (e.status === 1) {
        console.log(`[DiffEngine] grep: no matches for "${searchKey.slice(0, 50)}"`)
        return null
      }
      console.log(`[DiffEngine] grep error: ${e.message?.slice(0, 100)}`)
      return null
    }

    if (!output) return null

    const candidatePaths = output.split('\n').filter(Boolean).slice(0, 20)
    console.log(`[DiffEngine] grep found ${candidatePaths.length} candidate(s)`)

    // 对每个候选文件做精确验证
    for (const absPath of candidatePaths) {
      try {
        const content = await fs.readFile(absPath, 'utf-8')
        const lines = content.split('\n')
        const match = this.findMatch(lines, pattern, 0)
        if (match !== -1) {
          const relPath = path.relative(this.rootPath, absPath)
          console.log(`[DiffEngine] verified match in ${relPath} at line ${match + 1}`)
          return { path: relPath, content }
        }
      } catch { /* skip unreadable files */ }
    }

    // 没有完全匹配，返回第一个候选（至少包含搜索键）
    const relPath = path.relative(this.rootPath, candidatePaths[0])
    const content = await fs.readFile(candidatePaths[0], 'utf-8')
    console.log(`[DiffEngine] no exact match, using first candidate: ${relPath}`)
    return { path: relPath, content }
  }

  /**
   * 读取文件内容
   * @returns 文件内容，文件不存在返回 null
   */
  async readFile(filePath: string): Promise<string | null> {
    const absPath = path.resolve(this.rootPath, filePath)
    try {
      return await fs.readFile(absPath, 'utf-8')
    } catch {
      return null
    }
  }

  /**
   * 读取多个文件的内容
   */
  async readFiles(filePaths: string[]): Promise<Map<string, string | null>> {
    const result = new Map<string, string | null>()
    for (const filePath of filePaths) {
      result.set(filePath, await this.readFile(filePath))
    }
    return result
  }

  /**
   * 从 FilePatch 中提取修改区域的代码片段
   * 使用 diff 库的 LCS 算法找到真正的变更行，返回变更区域前后各 contextLines 行
   */
  static extractSnippet(patch: FilePatch, contextLines: number = 10): { before: string; after: string } {
    const changes = diffLines(patch.originalContent, patch.modifiedContent)

    // 找到所有变更区域的行范围（在原始文件和修改文件中的位置）
    interface ChangedRegion {
      oldStart: number; oldEnd: number
      newStart: number; newEnd: number
    }
    const regions: ChangedRegion[] = []
    let oldLine = 0
    let newLine = 0
    let region: ChangedRegion | null = null

    for (const part of changes) {
      const count = part.value.split('\n').length - (part.value.endsWith('\n') ? 1 : 0)

      if (part.added) {
        if (!region) region = { oldStart: oldLine, oldEnd: oldLine, newStart: newLine, newEnd: newLine }
        region.newEnd = newLine + count
        newLine += count
      } else if (part.removed) {
        if (!region) region = { oldStart: oldLine, oldEnd: oldLine, newStart: newLine, newEnd: newLine }
        region.oldEnd = oldLine + count
        oldLine += count
      } else {
        if (region) { regions.push(region); region = null }
        oldLine += count
        newLine += count
      }
    }
    if (region) regions.push(region)

    if (regions.length === 0) return { before: '', after: '' }

    // 计算整体截取范围
    const firstOld = regions[0].oldStart
    const lastOld = regions[regions.length - 1].oldEnd
    const firstNew = regions[0].newStart
    const lastNew = regions[regions.length - 1].newEnd

    const oldLines = patch.originalContent.split('\n')
    const newLines = patch.modifiedContent.split('\n')

    const startOld = Math.max(0, firstOld - contextLines)
    const endOld = Math.min(oldLines.length, lastOld + contextLines)
    const startNew = Math.max(0, firstNew - contextLines)
    const endNew = Math.min(newLines.length, lastNew + contextLines)

    return {
      before: oldLines.slice(startOld, endOld).join('\n'),
      after: newLines.slice(startNew, endNew).join('\n'),
    }
  }

  /**
   * 计算 PatchPlan 的统计摘要
   */
  summarize(patches: FilePatch[]): {
    totalFiles: number
    totalAdditions: number
    totalDeletions: number
  } {
    let totalAdditions = 0
    let totalDeletions = 0

    for (const patch of patches) {
      for (const part of diffLines(patch.originalContent, patch.modifiedContent)) {
        const lineCount = part.value.split('\n').length - (part.value.endsWith('\n') ? 1 : 0)
        if (part.added) totalAdditions += lineCount
        if (part.removed) totalDeletions += lineCount
      }
    }

    return {
      totalFiles: patches.length,
      totalAdditions,
      totalDeletions,
    }
  }
}
