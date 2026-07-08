import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import type { ProjectStore } from '../../storage/projectStore.js'
import type { Symbol, Reference, FileInfo, PendingCallEdge, Dependency, Assignment } from './types.js'
import { initParser, parseFile } from './parser.js'

/**
 * Symbol Indexer
 *
 * 负责：遍历项目文件 → 解析 → 写入存储
 *
 * 三遍处理：
 * 1. 第一遍：提取 Symbol + Dependency，建立 symbolIdMap 和 fileMap
 * 2. 第二遍：提取 Reference，写入 symbol_references
 * 3. 第三遍：解析 PendingCallEdge → call_edges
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
  totalCallEdges: number
  totalDependencies: number
  totalAssignments: number
  symbolHashes: Map<string, string>
  errors: Array<{ file: string; error: string }>
}

export function buildIndex(
  files: FileInfo[],
  rootPath: string,
  store: ProjectStore,
  onProgress?: (progress: IndexProgress) => void,
  skipFiles?: Set<string>,
): IndexResult {
  initParser()

  const errors: Array<{ file: string; error: string }> = []

  // ─── 第一遍：提取 Symbol + Dependency ────────────────
  // symbolIdMap key 格式："file:line:kind:name" 用于匹配 scope hint
  const symbolIdMap = new Map<string, number>()
  // name → dbId 映射（用于 reference 匹配，兼容旧逻辑）
  const nameToIdMap = new Map<string, number[]>()
  // filePath → fileId 映射
  const fileMap = new Map<string, number>()

  // 收集所有 pendingCallEdges、dependencies 和 assignments
  const allPendingEdges: PendingCallEdge[] = []
  const allDependencies: Dependency[] = []
  const allAssignments: Array<{ assignment: Assignment; filePath: string }> = []

  // 增量索引：symbol_hash 追踪
  const symbolHashes = new Map<string, string>()

  // 预清空需要重建的文件数据
  if (skipFiles) {
    for (const file of files) {
      if (!skipFiles.has(file.path)) {
        store.clearFileData(file.path)
      }
    }
  }

  let totalSymbols = 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]
    onProgress?.({ total: files.length, current: i + 1, file: file.path })

    // 增量模式：跳过未变化的文件，从数据库加载已有符号
    if (skipFiles?.has(file.path)) {
      const existingSymbols = store.loadFileSymbols(file.path)
      const fileId = store.addFile(file.path, file.hash)
      fileMap.set(file.path, fileId)

      for (const sym of existingSymbols) {
        const scopeKey = `${file.path}:${sym.line}:${sym.kind}:${sym.name}`
        symbolIdMap.set(scopeKey, sym.id)
        const nameKey = `${sym.name}:${file.path}:${sym.line}`
        symbolIdMap.set(nameKey, sym.id)
        if (!nameToIdMap.has(sym.name)) nameToIdMap.set(sym.name, [])
        nameToIdMap.get(sym.name)!.push(sym.id)
      }
      continue
    }

    const fileId = store.addFile(file.path, file.hash)
    fileMap.set(file.path, fileId)

    try {
      const fullPath = path.join(rootPath, file.path)
      const content = fs.readFileSync(fullPath, 'utf-8')
      const result = parseFile(file.path, content, rootPath)

      // 计算 symbol_hash（用于下次增量判断）
      const symHashInput = result.symbols
        .map(s => `${s.name}:${s.kind}:${s.line}`)
        .sort()
        .join('\n')
      const symHash = crypto.createHash('md5').update(symHashInput).digest('hex')
      symbolHashes.set(file.path, symHash)

      // 写入 symbols
      for (const sym of result.symbols) {
        const dbId = store.addSymbol({
          name: sym.name,
          kind: sym.kind,
          fileId,
          line: sym.line,
          column: sym.column,
          exported: sym.exported,
        })

        // scope hint key："file:line:kind:name"
        const scopeKey = `${sym.file}:${sym.line}:${sym.kind}:${sym.name}`
        symbolIdMap.set(scopeKey, dbId)

        // name-based key（用于 reference 匹配）
        const nameKey = `${sym.name}:${sym.file}:${sym.line}`
        symbolIdMap.set(nameKey, dbId)

        // name → ids 映射
        if (!nameToIdMap.has(sym.name)) nameToIdMap.set(sym.name, [])
        nameToIdMap.get(sym.name)!.push(dbId)

        totalSymbols++
      }

      // 收集 pendingCallEdges
      allPendingEdges.push(...result.pendingCallEdges)

      // 收集 dependencies
      allDependencies.push(...result.dependencies)

      // 收集 assignments
      for (const a of result.assignments) {
        allAssignments.push({ assignment: a, filePath: file.path })
      }
    } catch (err: any) {
      errors.push({ file: file.path, error: err.message })
    }
  }

  // ─── 写入 dependencies（直接写，不需要 resolve）─────
  let totalDependencies = 0
  for (const dep of allDependencies) {
    store.addDependency({
      sourceFile: dep.sourceFile,
      targetFile: dep.targetFile,
      importType: dep.importKind,
    })
    totalDependencies++
  }

  // ─── 写入 assignments ────────────────────────────────
  let totalAssignments = 0
  for (const { assignment, filePath } of allAssignments) {
    // 优先匹配同文件的符号，其次匹配任意文件
    const ids = nameToIdMap.get(assignment.targetSymbol)
    if (!ids || ids.length === 0) continue

    const fileId = fileMap.get(filePath)
    if (!fileId) continue

    // 优先选同文件的 symbolId
    let symbolId = ids[0]
    for (const id of ids) {
      // 通过 symbolIdMap 反查文件
      for (const [key, dbId] of symbolIdMap) {
        if (dbId === id && key.startsWith(`${filePath}:`)) {
          symbolId = id
          break
        }
      }
    }

    store.addAssignment({
      symbolId,
      fileId,
      line: assignment.line,
      column: assignment.column,
      kind: assignment.kind,
      sourceExpr: assignment.sourceExpr,
      enclosingSymbol: assignment.enclosingSymbol,
    })
    totalAssignments++
  }

  // ─── 第二遍：提取 Reference 并写入 ───────────────────
  let totalReferences = 0

  for (let i = 0; i < files.length; i++) {
    const file = files[i]

    // 增量模式：跳过未变化的文件（references 已在数据库中）
    if (skipFiles?.has(file.path)) continue

    try {
      const fullPath = path.join(rootPath, file.path)
      const content = fs.readFileSync(fullPath, 'utf-8')
      const result = parseFile(file.path, content, rootPath)

      const fileId = fileMap.get(file.path)!

      for (const ref of result.references) {
        // 优先匹配同文件定义的符号，其次匹配任意文件
        let sameFileId: number | undefined
        let anyFileId: number | undefined

        for (const [key, dbId] of symbolIdMap) {
          if (!key.startsWith(`${ref.symbolId}:`)) continue
          if (key.endsWith(`:${file.path}`)) {
            sameFileId = dbId
            break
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

  // ─── 构建 per-file 符号索引（用于 callerLine → symbolId 反查）──
  // fileSymbols: Map<filePath, Array<{ line, id }>> 按 line 升序
  const fileSymbols = new Map<string, Array<{ line: number; id: number }>>()
  for (const [key, dbId] of symbolIdMap) {
    // 只处理 scope key（格式："file:line:kind:name"）
    const parts = key.split(':')
    if (parts.length >= 4) {
      const file = parts[0]
      const line = parseInt(parts[1])
      if (!isNaN(line)) {
        if (!fileSymbols.has(file)) fileSymbols.set(file, [])
        fileSymbols.get(file)!.push({ line, id: dbId })
      }
    }
  }
  // 按 line 升序排序
  for (const symbols of fileSymbols.values()) {
    symbols.sort((a, b) => a.line - b.line)
  }

  // ─── 第三遍：解析 PendingCallEdge → call_edges ───────
  let totalCallEdges = 0
  let unresolvedCaller = 0
  let unresolvedCallee = 0

  for (const edge of allPendingEdges) {
    // caller：通过 callerLine 找到 enclosing symbol
    const callerId = findEnclosingSymbol(edge.filePath, edge.callerLine, fileSymbols)

    // callee：通过名字查找
    const calleeId = findCalleeId(edge.calleeName, edge.filePath, nameToIdMap)

    if (callerId && calleeId && callerId !== calleeId) {
      const fileId = fileMap.get(edge.filePath)
      if (fileId) {
        store.addCallEdge({ callerId, calleeId, fileId, line: edge.callerLine })
        totalCallEdges++
      }
    } else {
      if (!callerId) unresolvedCaller++
      if (!calleeId) unresolvedCallee++
    }
  }

  if (allPendingEdges.length > 0) {
    console.log(`[Indexer] PendingCallEdges: ${allPendingEdges.length} total, ${totalCallEdges} resolved, ${unresolvedCaller} unresolved caller, ${unresolvedCallee} unresolved callee`)
  }

  return {
    totalFiles: files.length,
    totalSymbols,
    totalReferences,
    totalCallEdges,
    totalDependencies,
    totalAssignments,
    symbolHashes,
    errors,
  }
}

/**
 * 通过 callerLine 找到 enclosing symbol
 * 在同一文件中找到 line <= callerLine 的最大 line 的符号
 */
function findEnclosingSymbol(
  filePath: string,
  callerLine: number,
  fileSymbols: Map<string, Array<{ line: number; id: number }>>,
): number | undefined {
  const symbols = fileSymbols.get(filePath)
  if (!symbols || symbols.length === 0) return undefined

  // 二分查找：找到 line <= callerLine 的最大符号
  let result: number | undefined
  for (const sym of symbols) {
    if (sym.line <= callerLine) {
      result = sym.id
    } else {
      break // 符号按 line 升序，后面的都更大
    }
  }
  return result
}

/**
 * 查找 callee 的 symbolId
 * 优先匹配同文件同名符号，其次匹配任意文件同名符号
 */
function findCalleeId(
  calleeName: string,
  filePath: string,
  nameToIdMap: Map<string, number[]>,
): number | undefined {
  const ids = nameToIdMap.get(calleeName)
  if (!ids || ids.length === 0) return undefined

  // 如果只有一个同名符号，直接返回
  if (ids.length === 1) return ids[0]

  // 多个同名符号：返回第一个（大多数情况下同名符号功能一致）
  return ids[0]
}
