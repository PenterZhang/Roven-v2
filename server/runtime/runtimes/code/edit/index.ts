import * as fs from 'node:fs/promises'
import * as path from 'node:path'

const MAX_EDIT_CONTEXT_FILES = 6
const MAX_TARGETS_PER_FILE = 8
const LINE_CONTEXT_RADIUS = 5

export type EditTargetKind =
  | 'watch-block'
  | 'catch-block'
  | 'function-block'
  | 'template-line'
  | 'style-line'
  | 'line'

export interface EditTarget {
  id: string
  filePath: string
  kind: EditTargetKind
  startLine: number
  endLine: number
  text: string
  anchors: string[]
  confidence: number
  reason: string
}

export interface EditContextResult {
  mentionedFiles: string[]
  targets: EditTarget[]
  prompt: string
}

export function extractMentionedFilePaths(message: string): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const pattern = /(?:^|[^\w/@.-])((?:\.{1,2}\/|\/)?[A-Za-z0-9_@./-]+\.(?:vue|ts|tsx|js|jsx|mjs|cjs|css|scss|less|json|md|html))(?:[:#]\d+)?/g

  for (const match of message.matchAll(pattern)) {
    const raw = match[1]
      .replace(/^['"`]+/, '')
      .replace(/[，。；；：:、,.)）\]】'"`]+$/, '')
    if (!raw || seen.has(raw)) continue
    seen.add(raw)
    paths.push(raw)
  }

  return paths.slice(0, MAX_EDIT_CONTEXT_FILES)
}

export function isLikelyEditRequest(message: string): boolean {
  return /(修改|修复|更改|改成|改为|替换|换成|删除|删掉|去掉|移除|增加|新增|添加|插入|调整|fix|change|replace|remove|delete|add|update)/i.test(message)
}

function stripMentionedFilePaths(message: string, filePaths: string[]): string {
  let stripped = message
  for (const filePath of filePaths) {
    stripped = stripped.replaceAll(filePath, ' ')
  }
  return stripped
}

function addAnchor(anchors: string[], seen: Set<string>, value: string | undefined) {
  const normalized = value?.trim().replace(/[，。；；：:、,.)）\]】'"`]+$/, '')
  if (!normalized || normalized.length < 2) return
  if (/\.(?:vue|ts|tsx|js|jsx|mjs|cjs|css|scss|less|json|md|html)$/i.test(normalized)) return
  if (seen.has(normalized)) return
  seen.add(normalized)
  anchors.push(normalized)
}

function extractEditAnchors(message: string, filePaths: string[]): string[] {
  const anchors: string[] = []
  const seen = new Set<string>()
  const source = stripMentionedFilePaths(message, filePaths)

  for (const match of source.matchAll(/`([^`\n]{2,240})`/g)) {
    addAnchor(anchors, seen, match[1])
  }

  for (const match of source.matchAll(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+(?:\s*(?:===|!==|==|!=|>=|<=|>|<)\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\d+(?:\.\d+)?|true|false|null|undefined))?/g)) {
    addAnchor(anchors, seen, match[0])
  }

  for (const match of source.matchAll(/\b[A-Za-z_$][\w$]*\s*(?:===|!==|==|!=|>=|<=|>|<)\s*(?:"[^"]*"|'[^']*'|`[^`]*`|\d+(?:\.\d+)?|true|false|null|undefined)/g)) {
    addAnchor(anchors, seen, match[0])
  }

  for (const match of source.matchAll(/\b[A-Za-z_$][\w$]*\s*\([^。\n]{0,160}\)/g)) {
    addAnchor(anchors, seen, match[0])
  }

  for (const match of source.matchAll(/\b([A-Za-z_$][\w$]*)\s*(?:函数|方法|function)/g)) {
    addAnchor(anchors, seen, match[1])
  }

  for (const match of source.matchAll(/\b[A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)+\b/g)) {
    addAnchor(anchors, seen, match[0])
  }

  if (/\bwatch\s*\(/.test(source) || /重复的\s*watch/i.test(source)) addAnchor(anchors, seen, 'watch')
  if (/\bgetPageSum\b/.test(source)) addAnchor(anchors, seen, 'getPageSum')
  if (/\bcatch\b|请求失败|失败时|console\.log/.test(source)) addAnchor(anchors, seen, 'catch')
  if (/console\.log/.test(source)) addAnchor(anchors, seen, 'console.log')

  return anchors.sort((a, b) => b.length - a.length).slice(0, 20)
}

function lineMatchesAnchor(line: string, anchor: string): boolean {
  if (line.includes(anchor)) return true
  const compactLine = line.replace(/\s+/g, ' ')
  const compactAnchor = anchor.replace(/\s+/g, ' ')
  if (compactLine.includes(compactAnchor)) return true

  const dottedBase = anchor.match(/\b[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+/)?.[0]
  if (dottedBase && line.includes(dottedBase)) return true

  const callName = anchor.match(/\b([A-Za-z_$][\w$]*)\s*\(/)?.[1]
  return Boolean(callName && new RegExp(`\\b${callName}\\s*\\(`).test(line))
}

function countBalance(line: string): number {
  let balance = 0
  for (const char of line) {
    if (char === '(' || char === '{' || char === '[') balance += 1
    if (char === ')' || char === '}' || char === ']') balance -= 1
  }
  return balance
}

function findBalancedBlockEnd(lines: string[], start: number, maxLines = 80): number {
  let balance = 0
  let sawOpen = false
  const limit = Math.min(lines.length - 1, start + maxLines)

  for (let index = start; index <= limit; index += 1) {
    const delta = countBalance(lines[index])
    if (delta > 0) sawOpen = true
    balance += delta
    if (sawOpen && balance <= 0 && index > start) return index
  }

  for (let index = start; index <= Math.min(lines.length - 1, start + 8); index += 1) {
    if (/^\s*\}\)?[),;]?\s*$/.test(lines[index])) return index
  }

  return Math.min(lines.length - 1, start + 4)
}

function findCloseLine(lines: string[], start: number, maxLines = 30): number {
  const limit = Math.min(lines.length - 1, start + maxLines)
  for (let index = start + 1; index <= limit; index += 1) {
    if (/^\s*\}\)?[),;]?\s*$/.test(lines[index])) return index
  }
  return findBalancedBlockEnd(lines, start, maxLines)
}

function makeTarget(
  filePath: string,
  kind: EditTargetKind,
  lines: string[],
  start: number,
  end: number,
  anchors: string[],
  confidence: number,
  reason: string,
): Omit<EditTarget, 'id'> {
  return {
    filePath,
    kind,
    startLine: start + 1,
    endLine: end + 1,
    text: lines.slice(start, end + 1).join('\n'),
    anchors,
    confidence,
    reason,
  }
}

function mergeTargets(targets: Array<Omit<EditTarget, 'id'>>): Array<Omit<EditTarget, 'id'>> {
  const sorted = targets.sort((a, b) =>
    a.filePath.localeCompare(b.filePath) || a.startLine - b.startLine || a.endLine - b.endLine
  )
  const merged: Array<Omit<EditTarget, 'id'>> = []

  for (const target of sorted) {
    const prev = merged[merged.length - 1]
    if (prev && prev.filePath === target.filePath && target.startLine <= prev.endLine + 1) {
      prev.endLine = Math.max(prev.endLine, target.endLine)
      prev.text = `${prev.text}\n${target.text}`.split('\n')
        .filter((line, index, arr) => index === 0 || line !== arr[index - 1])
        .join('\n')
      prev.anchors = Array.from(new Set([...prev.anchors, ...target.anchors]))
      prev.confidence = Math.max(prev.confidence, target.confidence)
      prev.reason = `${prev.reason}; ${target.reason}`
    } else {
      merged.push({ ...target })
    }
  }

  return merged
}

function locateTargetsInFile(relativePath: string, content: string, message: string, anchors: string[]): Array<Omit<EditTarget, 'id'>> {
  const lines = content.split('\n')
  const targets: Array<Omit<EditTarget, 'id'>> = []
  const wantsWatch = /\bwatch\s*\(|重复的\s*watch|getPageSum/.test(message)
  const wantsCatch = /\bcatch\b|请求失败|失败时|console\.log/.test(message)

  if (wantsWatch) {
    for (let index = 0; index < lines.length; index += 1) {
      if (!/\bwatch\s*\(/.test(lines[index])) continue
      const end = findBalancedBlockEnd(lines, index, 30)
      const block = lines.slice(index, end + 1).join('\n')
      if (/getPageSum/.test(message) && !/getPageSum/.test(block)) continue
      targets.push(makeTarget(relativePath, 'watch-block', lines, index, end, ['watch', 'getPageSum'].filter(a => block.includes(a) || message.includes(a)), 0.92, 'matched watch block for edit request'))
    }
  }

  if (wantsCatch) {
    let foundCatchStart = false
    for (let index = 0; index < lines.length; index += 1) {
      if (!/\.catch\s*\(|\bcatch\s*\(/.test(lines[index])) continue
      foundCatchStart = true
      const start = index
      const end = findCloseLine(lines, start, 20)
      const block = lines.slice(start, end + 1).join('\n')
      if (/console\.log/.test(message) && !/console\.log/.test(block)) continue
      targets.push(makeTarget(relativePath, 'catch-block', lines, start, end, ['catch', 'console.log'].filter(a => block.includes(a) || message.includes(a)), 0.9, 'matched catch/error-handling block for edit request'))
    }
    if (!foundCatchStart && /console\.log/.test(message)) {
      for (let index = 0; index < lines.length; index += 1) {
        if (!/console\.log/.test(lines[index])) continue
        const start = Math.max(0, index - 2)
        const end = Math.min(lines.length - 1, index + 2)
        targets.push(makeTarget(relativePath, 'catch-block', lines, start, end, ['console.log'], 0.65, 'fallback matched console.log for error-handling edit request'))
      }
    }
  }

  if (wantsWatch || wantsCatch) {
    return mergeTargets(targets).slice(0, MAX_TARGETS_PER_FILE)
  }

  for (const anchor of anchors) {
    for (let index = 0; index < lines.length; index += 1) {
      if (!lineMatchesAnchor(lines[index], anchor)) continue
      const trimmed = lines[index].trim()
      if (/\bwatch\s*\(/.test(trimmed) || /\.catch\s*\(|\bcatch\s*\(/.test(trimmed)) continue

      const kind: EditTargetKind = trimmed.startsWith('<')
        ? 'template-line'
        : /^\s*[.#&]?[A-Za-z0-9_-]+\s*\{/.test(lines[index])
          ? 'style-line'
          : /\bfunction\b|=>\s*\{/.test(lines[index])
            ? 'function-block'
            : 'line'

      let start = Math.max(0, index - LINE_CONTEXT_RADIUS)
      let end = Math.min(lines.length - 1, index + LINE_CONTEXT_RADIUS)
      if (kind === 'template-line' || kind === 'style-line') {
        start = index
        end = index
      } else if (kind === 'function-block') {
        start = index
        end = findBalancedBlockEnd(lines, index, 80)
      }
      targets.push(makeTarget(relativePath, kind, lines, start, end, [anchor], 0.75, `matched anchor "${anchor}"`))
      break
    }
  }

  return mergeTargets(targets).slice(0, MAX_TARGETS_PER_FILE)
}

function resolveMentionedPath(rootPath: string, mentionedPath: string): string | null {
  const withoutDiffPrefix = mentionedPath.replace(/^[ab]\//, '')
  const absolutePath = path.isAbsolute(withoutDiffPrefix)
    ? path.resolve(withoutDiffPrefix)
    : path.resolve(rootPath, withoutDiffPrefix.replace(/^\.\//, ''))

  if (absolutePath !== rootPath && !absolutePath.startsWith(`${rootPath}${path.sep}`)) return null
  return absolutePath
}

function renderEditContext(result: Omit<EditContextResult, 'prompt'>): string {
  if (result.mentionedFiles.length === 0) return ''

  if (result.targets.length === 0) {
    return `## CODE RUNTIME EDIT CONTEXT
CodeRuntime detected an edit request with mentioned file(s), but it did not locate a safe edit target block.
Mentioned files: ${result.mentionedFiles.map(file => `\`${file}\``).join(', ')}

Do not output a diff unless a later runtime section provides target code. State that the editable target block is missing.`
  }

  const byFile = new Map<string, EditTarget[]>()
  for (const target of result.targets) {
    const list = byFile.get(target.filePath) ?? []
    list.push(target)
    byFile.set(target.filePath, list)
  }

  const sections: string[] = []
  for (const [filePath, targets] of byFile) {
    const ext = path.extname(filePath).slice(1) || 'text'
    sections.push(`### ${filePath}
${targets.map(target => `#### ${target.id} ${target.kind} lines ${target.startLine}-${target.endLine}
Confidence: ${target.confidence.toFixed(2)}
Reason: ${target.reason}
Anchors: ${target.anchors.map(anchor => `\`${anchor}\``).join(', ') || 'none'}
\`\`\`${ext}
${target.text}
\`\`\``).join('\n\n')}`)
  }

  return `## CODE RUNTIME EDIT CONTEXT
CodeRuntime located the following edit target block(s). Treat these blocks as the editable context selected by runtime, not by the model.

Rules:
- If the user asks for a code change and the required target is shown below, output a valid unified diff only.
- Diff paths must use the project-relative paths shown below.
- Do not modify code outside the shown target blocks.
- Do not output whole-file rewrites.
- Do not output insertion-only hunks. If you need to add lines inside a target block, replace the whole shown target block: removed lines must contain the original block, added lines must contain the modified block.
- If these target blocks are insufficient, state the missing target instead of fabricating a diff.

${sections.join('\n\n')}`
}

export async function buildCodeEditContext(rootPath: string, message: string): Promise<EditContextResult> {
  const normalizedRoot = path.resolve(rootPath)
  const mentionedFiles = extractMentionedFilePaths(message)
  const baseResult = { mentionedFiles, targets: [] as EditTarget[] }

  if (mentionedFiles.length === 0 || !isLikelyEditRequest(message)) {
    return { ...baseResult, prompt: '' }
  }

  const anchors = extractEditAnchors(message, mentionedFiles)
  let targetIndex = 1

  for (const mentionedFile of mentionedFiles) {
    const absolutePath = resolveMentionedPath(normalizedRoot, mentionedFile)
    if (!absolutePath) continue

    try {
      const stat = await fs.stat(absolutePath)
      if (!stat.isFile()) continue
      const content = await fs.readFile(absolutePath, 'utf-8')
      const relativePath = path.relative(normalizedRoot, absolutePath).replace(/\\/g, '/')
      const located = locateTargetsInFile(relativePath, content, message, anchors)
      for (const target of located) {
        baseResult.targets.push({ ...target, id: `E${targetIndex++}` })
      }
    } catch {
      // Ignore unreadable/nonexistent files; caller can still proceed without edit context.
    }
  }

  return {
    ...baseResult,
    prompt: renderEditContext(baseResult),
  }
}
