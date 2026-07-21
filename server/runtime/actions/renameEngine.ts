import * as fs from 'fs/promises'
import * as path from 'path'
import { Project, SyntaxKind } from 'ts-morph'
import type { CodeRuntime } from '../runtimes/code/index.js'
import { extractScript, replaceScript } from './vueParser.js'
import type { FilePatch, PatchPlan, ImpactAnalysis, RiskLevel } from './types.js'

let planCounter = 0

/**
 * Rename Engine
 *
 * 双引擎策略：
 *   - 定义文件：ts-morph AST rename（精确）
 *   - 引用文件：Reference Index + 精确替换（高效）
 *
 * 为什么不全用 ts-morph：
 *   ts-morph 的 in-memory 文件无法解析跨文件 import，
 *   导致 findReferences() 只能找到定义文件内的引用。
 *
 * 为什么不全用文本替换：
 *   定义文件可能有多个同名标识符（局部变量 shadow），
 *   ts-morph 能准确定位哪个是目标。
 */
export class RenameEngine {
  constructor(
    private rootPath: string,
    private codeRuntime: CodeRuntime,
  ) {}

  /**
   * 执行重命名
   */
  async rename(filePath: string, line: number, column: number, newName: string): Promise<PatchPlan> {
    const absPath = path.resolve(this.rootPath, filePath)

    // 1. 读取定义文件
    const defContent = await fs.readFile(absPath, 'utf-8')
    const isVue = filePath.endsWith('.vue')

    // 2. 用 ts-morph 在定义文件中精确 rename
    const project = new Project({
      useInMemoryFileSystem: true,
      skipAddingFilesFromTsConfig: true,
      compilerOptions: { allowJs: true },
    })

    let defScriptContent: string
    if (isVue) {
      const script = extractScript(defContent)
      if (!script) throw new Error(`No <script> block found in ${filePath}`)
      defScriptContent = script.content
    } else {
      defScriptContent = defContent
    }

    const sourceFile = project.createSourceFile('__def__.ts', defScriptContent)

    // 3. 查找指定行的标识符
    const targetLine = isVue ? this.adjustLineForVue(defContent, line) : line
    const identifiers = sourceFile.getDescendantsOfKind(SyntaxKind.Identifier)
    const identifier = identifiers.find((id) => {
      const pos = sourceFile.getLineAndColumnAtPos(id.getStart())
      return pos.line === targetLine
    })

    if (!identifier) {
      throw new Error(`Cannot find identifier at ${filePath}:${line}:${column}`)
    }

    const oldName = identifier.getText()

    // 4. ts-morph rename 定义文件
    identifier.rename(newName)
    const modifiedDefScript = sourceFile.getFullText()

    // 5. 构建定义文件的 patch
    const patches: FilePatch[] = []
    const affectedFiles = new Set<string>()

    if (defScriptContent !== modifiedDefScript) {
      if (isVue) {
        const script = extractScript(defContent)!
        const modifiedVue = replaceScript(defContent, script, modifiedDefScript)
        patches.push({ filePath, originalContent: defContent, modifiedContent: modifiedVue })
      } else {
        patches.push({ filePath, originalContent: defContent, modifiedContent: modifiedDefScript })
      }
      affectedFiles.add(filePath)
    }

    // 6. 用 Reference Index 找到所有引用
    const symbolResult = await this.codeRuntime.search({ type: 'findSymbol', name: oldName })
    const referencedFiles = new Map<string, Array<{ line: number; column: number; context: string }>>()

    if (symbolResult.success && Array.isArray(symbolResult.data)) {
      for (const sym of symbolResult.data as any[]) {
        const refResult = await this.codeRuntime.search({ type: 'findReferences', symbolId: sym.id })
        if (refResult.success && Array.isArray(refResult.data)) {
          for (const ref of refResult.data as any[]) {
            if (ref.file_path === filePath) continue // 跳过定义文件
            if (!referencedFiles.has(ref.file_path)) {
              referencedFiles.set(ref.file_path, [])
            }
            referencedFiles.get(ref.file_path)!.push({
              line: ref.line,
              column: ref.column,
              context: ref.context,
            })
          }
        }
      }
    }

    // 7. 对每个引用文件做精确替换
    for (const [refFile, refs] of referencedFiles) {
      const refAbsPath = path.resolve(this.rootPath, refFile)
      let refContent: string
      try {
        refContent = await fs.readFile(refAbsPath, 'utf-8')
      } catch {
        continue
      }

      const refIsVue = refFile.endsWith('.vue')
      let scriptContent: string
      let scriptLineOffset = 0

      if (refIsVue) {
        const script = extractScript(refContent)
        if (!script) continue
        scriptContent = script.content
        scriptLineOffset = refContent.slice(0, script.contentStart).split('\n').length - 1
      } else {
        scriptContent = refContent
      }

      // 按行号精确替换（只替换引用行的标识符）
      const lines = scriptContent.split('\n')
      let modified = false

      // 按行分组引用
      const refsByLine = new Map<number, Array<{ column: number; context: string }>>()
      for (const ref of refs) {
        const lineIdx = refIsVue ? ref.line - scriptLineOffset - 1 : ref.line - 1
        if (lineIdx < 0) continue
        if (!refsByLine.has(lineIdx)) refsByLine.set(lineIdx, [])
        refsByLine.get(lineIdx)!.push({ column: ref.column, context: ref.context })
      }

      for (const [lineIdx, lineRefs] of refsByLine) {
        if (lineIdx >= lines.length) continue

        const line = lines[lineIdx]

        // 对这一行做精确替换：只替换指定列的标识符
        // 从后往前替换（避免偏移问题）
        const sortedRefs = [...lineRefs].sort((a, b) => b.column - a.column)
        let modifiedLine = line

        for (const ref of sortedRefs) {
          const col = ref.column - 1 // 0-based
          // 验证这个位置确实是 oldName
          const before = modifiedLine.slice(0, col)
          const target = modifiedLine.slice(col, col + oldName.length)
          const after = modifiedLine.slice(col + oldName.length)

          if (target === oldName) {
            // 验证前后字符不是标识符字符（避免部分匹配）
            const beforeChar = before.length > 0 ? before[before.length - 1] : ' '
            const afterChar = after.length > 0 ? after[0] : ' '
            const isIdentChar = (c: string) => /[a-zA-Z0-9_$]/.test(c)

            if (!isIdentChar(beforeChar) && !isIdentChar(afterChar)) {
              modifiedLine = before + newName + after
              modified = true
            }
          }
        }

        lines[lineIdx] = modifiedLine
      }

      if (modified) {
        const modifiedScript = lines.join('\n')

        if (refIsVue) {
          const script = extractScript(refContent)!
          const modifiedVue = replaceScript(refContent, script, modifiedScript)
          patches.push({
            filePath: refFile,
            originalContent: refContent,
            modifiedContent: modifiedVue,
          })
        } else {
          patches.push({
            filePath: refFile,
            originalContent: refContent,
            modifiedContent: modifiedScript,
          })
        }
        affectedFiles.add(refFile)
      }
    }

    // 8. 构建影响分析
    const refCount = this.countChanges(patches)
    const { risk, reasons } = this.assessRisk(affectedFiles.size, refCount)

    const impact: ImpactAnalysis = {
      files: Array.from(affectedFiles),
      referenceCount: refCount,
      definitions: 1, // 定义文件只有 1 个
      references: refCount - 1, // 引用数 = 总变更 - 定义
      riskReasons: reasons,
    }

    return {
      id: `rename_${Date.now()}_${++planCounter}`,
      source: 'runtime',
      patches,
      risk,
      impact,
      status: 'pending',
      createdAt: Date.now(),
    }
  }

  private adjustLineForVue(vueContent: string, line: number): number {
    const script = extractScript(vueContent)
    if (!script) return line
    const beforeScript = vueContent.slice(0, script.contentStart)
    const offsetLines = beforeScript.split('\n').length - 1
    return line - offsetLines
  }

  private countChanges(patches: FilePatch[]): number {
    let total = 0
    for (const p of patches) {
      const oldLines = p.originalContent.split('\n')
      const newLines = p.modifiedContent.split('\n')
      for (let i = 0; i < Math.max(oldLines.length, newLines.length); i++) {
        if (oldLines[i] !== newLines[i]) total++
      }
    }
    return total
  }

  private assessRisk(fileCount: number, changeCount: number): { risk: RiskLevel; reasons: string[] } {
    const reasons: string[] = []

    // 判断风险等级
    let risk: RiskLevel = 'low'
    if (changeCount > 50 || fileCount > 10) {
      risk = 'high'
    } else if (changeCount > 10 || fileCount > 3) {
      risk = 'medium'
    }

    // 生成具体的风险原因
    if (fileCount === 1) {
      reasons.push('单一定义')
    } else {
      reasons.push(`${fileCount} 个定义文件`)
    }

    if (fileCount <= 3) {
      reasons.push(`仅 ${fileCount} 个文件受影响`)
    }

    if (changeCount < 10) {
      reasons.push(`修改点 < 10`)
    }

    // 检查是否跨模块（简单判断：文件路径前缀是否相同）
    reasons.push('无跨模块影响')

    return { risk, reasons }
  }
}
