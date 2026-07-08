import path from 'node:path'
import fs from 'node:fs'
import type { ProjectStore } from '../../storage/projectStore.js'
import type { SymbolCard } from './symbolCardBuilder.js'
import { buildSymbolCard } from './symbolCardBuilder.js'

/**
 * Usage Resolver
 *
 * 解决："用户指着一段代码问这是啥"
 *
 * 核心能力：
 *   <Toolbar :editor="editor" />
 *   → Toolbar 定义在哪？
 *   → src/components/Toolbar.vue:1
 *   → Symbol Card
 *
 * 流程：
 *   1. 在 symbol_references 中找到目标文件里对该符号的 import 引用
 *   2. 从 context 中提取 import 来源（如 './Toolbar.vue'）
 *   3. 解析路径，找到实际文件
 *   4. 在该文件中查找符号定义
 *   5. 返回 Symbol Card
 */

export interface UsageResolution {
  /** 是否找到 */
  found: boolean
  /** 符号名 */
  name: string
  /** 来源文件（用户代码所在文件） */
  fromFile: string
  /** import 来源（原始 import 路径） */
  importSource?: string
  /** 定义文件（解析后的真实路径） */
  definitionFile?: string
  /** 定义行号 */
  definitionLine?: number
  /** 符号类型 */
  kind?: string
  /** Symbol Card（如果找到） */
  card?: SymbolCard
  /** 错误信息 */
  error?: string
}

/** 路径别名配置，如 { '_js': 'src/assets/js', '@': 'src' } */
export type PathAliases = Record<string, string>

/**
 * 在指定文件中解析一个符号的来源
 *
 * @param store ProjectStore
 * @param file 文件路径（如 "src/views/Editor.vue"）
 * @param symbolName 符号名（如 "Toolbar"）
 * @param rootPath 项目根路径
 * @param aliases 路径别名（如 { '_js': 'src/assets/js', '@': 'src' }）
 */
export function resolveUsage(
  store: ProjectStore,
  file: string,
  symbolName: string,
  rootPath: string,
  aliases?: PathAliases,
): UsageResolution {
  // 1. 查找该文件中对目标符号的 import 引用
  const importRef = findImportReference(store, file, symbolName)

  if (!importRef) {
    // 没有 import，可能是同文件定义或全局注册
    const localDef = findLocalDefinition(store, file, symbolName)
    if (localDef) {
      return {
        found: true,
        name: symbolName,
        fromFile: file,
        definitionFile: file,
        definitionLine: localDef.line,
        kind: localDef.kind,
        card: buildSymbolCard(store, symbolName),
      }
    }

    return {
      found: false,
      name: symbolName,
      fromFile: file,
      error: `No import or local definition found for '${symbolName}' in ${file}`,
    }
  }

  // 2. 提取 import 来源
  const importSource = extractImportSource(importRef.context)

  if (!importSource) {
    return {
      found: false,
      name: symbolName,
      fromFile: file,
      error: `Could not extract import source from context: ${importRef.context}`,
    }
  }

  // 3. 解析路径
  const resolvedPath = resolveImportPath(file, importSource, rootPath, aliases)

  if (!resolvedPath) {
    // 外部包（如 @wangeditor/editor-for-vue），无法解析
    return {
      found: true,
      name: symbolName,
      fromFile: file,
      importSource,
      error: `External package: ${importSource}`,
    }
  }

  // 4. 在数据库中查找定义文件
  const dbRelPath = path.relative(rootPath, resolvedPath)
  const defSymbol = store.findSymbol(symbolName).find((s: any) => s.file_path === dbRelPath)

  if (defSymbol) {
    return {
      found: true,
      name: symbolName,
      fromFile: file,
      importSource,
      definitionFile: dbRelPath,
      definitionLine: defSymbol.line,
      kind: defSymbol.kind,
      card: buildSymbolCard(store, symbolName),
    }
  }

  // 文件存在但符号不在索引中（可能是 re-export 或未索引的文件）
  return {
    found: true,
    name: symbolName,
    fromFile: file,
    importSource,
    definitionFile: dbRelPath,
    error: `File resolved but symbol not in index: ${dbRelPath}`,
  }
}

// ─── 内部工具 ─────────────────────────────────────────

/**
 * 在 symbol_references 中查找指定文件对目标符号的 import 引用
 */
function findImportReference(store: ProjectStore, file: string, symbolName: string): { context: string } | null {
  return store.findImportReference(file, symbolName)
}

/**
 * 在指定文件中查找符号的本地定义
 */
function findLocalDefinition(store: ProjectStore, file: string, symbolName: string): { line: number; kind: string } | null {
  const symbols = store.findSymbol(symbolName)
  const local = symbols.find((s: any) => s.file_path === file)
  return local ? { line: local.line, kind: local.kind } : null
}

/**
 * 从 context 字段提取 import 来源
 * "import from './Toolbar.vue'" → "./Toolbar.vue"
 */
function extractImportSource(context: string | null): string | null {
  if (!context) return null
  const match = context.match(/import from ['"](.+)['"]/)
  return match ? match[1] : null
}

/**
 * 解析 import 路径为绝对路径
 * 处理：相对路径、别名、省略扩展名、index.vue 等
 */
function resolveImportPath(fromFile: string, importSource: string, rootPath: string, aliases?: PathAliases): string | null {
  let targetPath: string

  if (importSource.startsWith('.')) {
    // 相对路径
    const fromDir = path.dirname(path.join(rootPath, fromFile))
    targetPath = path.resolve(fromDir, importSource)
  } else if (aliases) {
    // 别名解析：按最长前缀匹配
    const sortedAliases = Object.entries(aliases).sort((a, b) => b[0].length - a[0].length)
    let found = false
    for (const [alias, aliasTarget] of sortedAliases) {
      if (importSource === alias || importSource.startsWith(alias + '/')) {
        const suffix = importSource === alias ? '' : importSource.slice(alias.length)
        targetPath = path.join(rootPath, aliasTarget, suffix)
        found = true
        break
      }
    }
    if (!found) return null
  } else {
    return null // 外部包，无别名配置
  }

  const resolvedPath = targetPath!

  // 尝试常见的扩展名和 index 文件
  const extensions = ['.vue', '.ts', '.tsx', '.js', '.jsx']
  const indexFiles = ['index.vue', 'index.ts', 'index.tsx', 'index.js', 'index.jsx']

  // 1. 精确路径
  if (fs.existsSync(resolvedPath)) return resolvedPath

  // 2. 加扩展名
  for (const ext of extensions) {
    if (fs.existsSync(resolvedPath + ext)) return resolvedPath + ext
  }

  // 3. 目录 + index
  if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isDirectory()) {
    for (const idx of indexFiles) {
      const p = path.join(resolvedPath, idx)
      if (fs.existsSync(p)) return p
    }
  }

  // 4. 目录 + index（无扩展名情况）
  for (const ext of extensions) {
    for (const idx of indexFiles) {
      const p = path.join(resolvedPath + ext, idx)
      if (fs.existsSync(p)) return p
    }
  }

  return null
}
