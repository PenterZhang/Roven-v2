import path from 'node:path'
import fs from 'node:fs'
import type { ProjectStore } from '../../storage/projectStore.js'
import type { Symbol, Reference, FileInfo } from './types.js'
import { initParser, parseFile } from './parser.js'

/**
 * Symbol Indexer
 *
 * 负责：遍历项目文件 → 解析 → 提取 Symbol + Reference → 写入存储
 *
 * 两遍扫描：
 * 1. 第一遍：提取所有 Symbol，写入 store，建立 name → dbId 映射
 * 2. 第二遍：根据 Reference 的 symbolId（名称）查找实际的 dbId，写入 store
 */

export interface IndexProgress {
  total: number
  current: number
  file: string
}

export interface IndexResult {
  totalFiles: number
  totalSymbols: number
  totalReferences: number
  errors: Array<{ file: string; error: string }>
}

export function buildIndex(
  files: FileInfo[],
  rootPath: string,
  store: ProjectStore,
  onProgress?: (progress: IndexProgress) => void,
): IndexResult {
  initParser()

  const errors: Array<{ file: string; error: string }> = []

  // 第一遍：提取 Symbol，建立 name → dbId 映射
  // 用 name 做 key（简化版，同名不同 kind 的情况后面处理）
  const symbolMap = new Map<string, number>() // symbol name → db id
  let totalSymbols = 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    onProgress?.({ total: files.length, current: i + 1, file: file.path })

    const fileId = store.addFile(file.path, file.hash)

    try {
      const fullPath = path.join(rootPath, file.path)
      const content = fs.readFileSync(fullPath, 'utf-8')
      const { symbols } = parseFile(file.path, content, rootPath)

      for (const sym of symbols) {
        const dbId = store.addSymbol({
          name: sym.name,
          kind: sym.kind,
          fileId,
          line: sym.line,
          column: sym.column,
          exported: sym.exported,
        })
        // 用 "name:file:line" 做唯一 key，避免同名符号冲突
        const key = `${sym.name}:${sym.file}:${sym.line}`
        symbolMap.set(key, dbId)
        totalSymbols++
      }
    } catch (err: any) {
      errors.push({ file: file.path, error: err.message })
    }
  }

  // 第二遍：提取 Reference 并写入
  let totalReferences = 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]

    try {
      const fullPath = path.join(rootPath, file.path)
      const content = fs.readFileSync(fullPath, 'utf-8')
      const { references } = parseFile(file.path, content, rootPath)

      // 获取当前文件的 fileId
      const fileId = store.addFile(file.path, file.hash) // INSERT OR REPLACE，返回已有 id

      for (const ref of references) {
        // ref.symbolId 是符号名称，需要查找对应的 db id
        // 优先匹配同文件定义的符号，其次匹配任意文件
        let sameFileId: number | undefined
        let anyFileId: number | undefined

        for (const [key, dbId] of symbolMap) {
          if (!key.startsWith(`${ref.symbolId}:`)) continue
          if (key.endsWith(`:${file.path}`)) {
            sameFileId = dbId
            break // 同文件精确匹配，直接用
          }
          if (anyFileId === undefined) {
            anyFileId = dbId
          }
        }

        const symbolDbId = sameFileId ?? anyFileId
        if (symbolDbId !== undefined) {
          store.addReference({
            symbolId: symbolDbId,
            fileId,
            line: ref.line,
            column: ref.column,
            context: ref.context,
          })
          totalReferences++
        }
      }
    } catch (err: any) {
      // 第二遍扫描的错误不影响整体
    }
  }

  return {
    totalFiles: files.length,
    totalSymbols,
    totalReferences,
    errors,
  }
}
