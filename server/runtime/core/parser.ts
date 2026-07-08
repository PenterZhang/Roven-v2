import { Project, SourceFile, SyntaxKind } from 'ts-morph'
import type { Symbol, SymbolKind, Reference, PendingCallEdge, Dependency, Assignment, ParseResult } from './types.js'

/**
 * Parser
 *
 * 负责：用 ts-morph 解析源码，一次 AST 遍历同时产出：
 * - Symbols（符号定义）
 * - References（引用事件）
 * - PendingCallEdges（调用关系，待 Indexer 解析 caller/callee ID）
 * - Dependencies（文件级 import 关系）
 */

let project: Project | null = null

export function initParser(): void {
  project = new Project({
    compilerOptions: {
      allowJs: true,
      jsx: 4, // JsxEmit.React
      skipAddingFilesFromTsConfig: true,
    },
  })
}

/**
 * 解析单个文件，一次 AST 遍历同时产出 Symbols、References、PendingCallEdges、Dependencies
 * 返回后 AST 节点不保留，只保留提取出的结构化数据
 */
export function parseFile(
  filePath: string,
  content: string,
  rootPath: string,
): ParseResult {
  if (!project) throw new Error('Parser not initialized. Call initParser() first.')

  // Vue SFC：先提取 <script> 或 <script setup> 部分
  let parseContent = content
  let lineOffset = 0  // Vue SFC 行号偏移
  if (filePath.endsWith('.vue')) {
    const scriptMatch = content.match(/<script[^>]*>([\s\S]*?)<\/script>/i)
    if (scriptMatch) {
      parseContent = scriptMatch[1]
      // 计算 <script> 标签前的行数作为偏移
      const scriptStartIndex = scriptMatch.index!
      lineOffset = content.substring(0, scriptStartIndex).split('\n').length - 1
    } else {
      return { symbols: [], references: [], pendingCallEdges: [], dependencies: [] }
    }
  }

  const sourceFile = project.createSourceFile(`virtual://${filePath}`, parseContent, { overwrite: true })

  const symbols: Symbol[] = []
  const references: Reference[] = []
  const pendingCallEdges: PendingCallEdge[] = []
  const dependencies: Dependency[] = []
  const assignments: Assignment[] = []

  extractSymbols(sourceFile, filePath, symbols, lineOffset)
  extractReferencesAndEdges(sourceFile, filePath, references, pendingCallEdges, dependencies, lineOffset)
  extractAssignments(sourceFile, filePath, assignments, lineOffset)

  project.removeSourceFile(sourceFile)

  return { symbols, references, pendingCallEdges, dependencies, assignments }
}

/** 计算节点的列号 */
function getCol(node: { getStart(): number; getStartLinePos(): number }): number {
  return node.getStart() - node.getStartLinePos() + 1
}

// ─── Symbol 提取 ─────────────────────────────────────

function extractSymbols(sf: SourceFile, filePath: string, symbols: Symbol[], lineOffset: number = 0): void {
  // Vue 组件：从文件名提取组件名（ChartsLine.vue → ChartsLine）
  if (filePath.endsWith('.vue')) {
    const fileName = filePath.split('/').pop()!
    const componentName = fileName.replace(/\.vue$/, '')
    if (componentName && componentName !== 'index') {
      symbols.push({
        id: `s_${filePath}_${componentName}_1`,
        name: componentName,
        kind: 'component',
        file: filePath,
        line: 1,
        column: 1,
        exported: true, // Vue 组件默认可被 import
      })
    }
  }

  // 函数声明
  for (const fn of sf.getFunctions()) {
    const name = fn.getName()
    if (!name) continue
    const line = fn.getStartLineNumber() + lineOffset
    symbols.push({
      id: `s_${filePath}_${name}_${line}`,
      name,
      kind: 'function',
      file: filePath,
      line,
      column: getCol(fn),
      exported: fn.isExported(),
    })
  }

  // 类声明
  for (const cls of sf.getClasses()) {
    const name = cls.getName()
    if (!name) continue
    const line = cls.getStartLineNumber() + lineOffset
    symbols.push({
      id: `s_${filePath}_${name}_${line}`,
      name,
      kind: 'class',
      file: filePath,
      line,
      column: getCol(cls),
      exported: cls.isExported(),
    })
  }

  // 接口声明
  for (const iface of sf.getInterfaces()) {
    const name = iface.getName()
    const line = iface.getStartLineNumber() + lineOffset
    symbols.push({
      id: `s_${filePath}_${name}_${line}`,
      name,
      kind: 'interface',
      file: filePath,
      line,
      column: getCol(iface),
      exported: iface.isExported(),
    })
  }

  // 枚举声明
  for (const enm of sf.getEnums()) {
    const name = enm.getName()
    const line = enm.getStartLineNumber() + lineOffset
    symbols.push({
      id: `s_${filePath}_${name}_${line}`,
      name,
      kind: 'enum',
      file: filePath,
      line,
      column: getCol(enm),
      exported: enm.isExported(),
    })
  }

  // 变量声明（export const / export let）
  for (const varDecl of sf.getVariableDeclarations()) {
    const name = varDecl.getName()
    const varStatement = varDecl.getVariableStatement()
    if (!varStatement?.isExported()) continue
    const line = varDecl.getStartLineNumber() + lineOffset
    symbols.push({
      id: `s_${filePath}_${name}_${line}`,
      name,
      kind: 'variable',
      file: filePath,
      line,
      column: getCol(varDecl),
      exported: true,
    })
  }

  // Vue 3 Composition API：const x = ref() / const x = reactive()
  if (filePath.endsWith('.vue')) {
    for (const varDecl of sf.getVariableDeclarations()) {
      const name = varDecl.getName()
      // 跳过已提取的 export 变量
      const varStatement = varDecl.getVariableStatement()
      if (varStatement?.isExported()) continue

      const initializer = varDecl.getInitializer()
      if (!initializer?.isKind?.(SyntaxKind.CallExpression)) continue

      const callExpr = initializer.asKind(SyntaxKind.CallExpression)!
      const callName = callExpr.getExpression().getText()

      // ref() / reactive() / computed() 都是 Vue 响应式变量
      if (['ref', 'reactive', 'computed'].includes(callName)) {
        const line = varDecl.getStartLineNumber() + lineOffset
        symbols.push({
          id: `s_${filePath}_${name}_${line}`,
          name,
          kind: 'variable',
          file: filePath,
          line,
          column: getCol(varDecl),
          exported: true, // Vue 模板中可访问
        })
      }
    }
  }

  // Vue Options API：export default { methods: { ... }, computed: { ... }, ... }
  extractVueOptions(sf, filePath, symbols, lineOffset)
}

/** 提取 Vue Options API 中的方法、计算属性和数据属性 */
function extractVueOptions(sf: SourceFile, filePath: string, symbols: Symbol[], lineOffset: number = 0): void {
  // 找到 export default { ... }
  const exportAssign = sf.getExportAssignment(() => true)
  if (!exportAssign) return

  const expr = exportAssign.getExpression()
  if (!expr.isKind?.(SyntaxKind.ObjectLiteralExpression)) return

  const obj = expr.asKind(SyntaxKind.ObjectLiteralExpression)!

  // 需要提取的 Vue 选项
  const VUE_METHOD_OPTIONS = new Set([
    'methods', 'computed', 'watch', 'filters',
    'beforeCreate', 'created', 'beforeMount', 'mounted',
    'beforeUpdate', 'updated', 'beforeDestroy', 'destroyed',
    'activated', 'deactivated', 'errorCaptured',
  ])

  for (const prop of obj.getProperties()) {
    if (!prop.isKind?.(SyntaxKind.PropertyAssignment)) continue
    const propAssign = prop.asKind(SyntaxKind.PropertyAssignment)!
    const propName = propAssign.getName()

    if (!VUE_METHOD_OPTIONS.has(propName)) continue

    const initializer = propAssign.getInitializer()

    // methods: { login() {}, getUser() {} }
    if (initializer?.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
      const methodsObj = initializer.asKind(SyntaxKind.ObjectLiteralExpression)!
      for (const method of methodsObj.getProperties()) {
        const methodName = method.getName()
        const line = method.getStartLineNumber() + lineOffset
        symbols.push({
          id: `s_${filePath}_${methodName}_${line}`,
          name: methodName,
          kind: 'function',
          file: filePath,
          line,
          column: getCol(method),
          exported: true,
        })
      }
    }

    // mounted() {} 等生命周期钩子（直接是方法）
    if (initializer?.isKind?.(SyntaxKind.FunctionExpression) ||
        initializer?.isKind?.(SyntaxKind.ArrowFunction)) {
      const line = propAssign.getStartLineNumber() + lineOffset
      symbols.push({
        id: `s_${filePath}_${propName}_${line}`,
        name: propName,
        kind: 'function',
        file: filePath,
        line,
        column: getCol(propAssign),
        exported: true,
      })
    }
  }

  // data() 返回的属性 → 变量符号
  for (const prop of obj.getProperties()) {
    if (!prop.isKind?.(SyntaxKind.PropertyAssignment)) continue
    const propAssign = prop.asKind(SyntaxKind.PropertyAssignment)!
    if (propAssign.getName() !== 'data') continue

    const dataInit = propAssign.getInitializer()
    let returnObj: any = null

    // data: () => ({ ... })
    if (dataInit?.isKind?.(SyntaxKind.ArrowFunction)) {
      const body = dataInit.asKind(SyntaxKind.ArrowFunction)!.getBody()
      if (body.isKind?.(SyntaxKind.ParenthesizedExpression)) {
        returnObj = body.asKind(SyntaxKind.ParenthesizedExpression)!.getExpression()
      } else if (body.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
        returnObj = body
      }
    }
    // data() { return { ... } }
    else if (dataInit?.isKind?.(SyntaxKind.FunctionExpression)) {
      dataInit.asKind(SyntaxKind.FunctionExpression)!.forEachDescendant((child) => {
        if (child.isKind(SyntaxKind.ReturnStatement)) {
          const retExpr = child.asKind(SyntaxKind.ReturnStatement)!.getExpression()
          if (retExpr?.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
            returnObj = retExpr
          }
        }
      })
    }

    if (returnObj?.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
      const dataObj = returnObj.asKind(SyntaxKind.ObjectLiteralExpression)!
      for (const dp of dataObj.getProperties()) {
        if (dp.isKind?.(SyntaxKind.PropertyAssignment)) {
          const dpAssign = dp.asKind(SyntaxKind.PropertyAssignment)!
          const line = dpAssign.getStartLineNumber() + lineOffset
          symbols.push({
            id: `s_${filePath}_${dpAssign.getName()}_${line}`,
            name: dpAssign.getName(),
            kind: 'variable',
            file: filePath,
            line,
            column: getCol(dpAssign),
            exported: true,
          })
        } else if (dp.isKind?.(SyntaxKind.ShorthandPropertyAssignment)) {
          const sp = dp.asKind(SyntaxKind.ShorthandPropertyAssignment)!
          const line = sp.getStartLineNumber() + lineOffset
          symbols.push({
            id: `s_${filePath}_${sp.getName()}_${line}`,
            name: sp.getName(),
            kind: 'variable',
            file: filePath,
            line,
            column: getCol(sp),
            exported: true,
          })
        }
      }
    }
    break // 只处理第一个 data
  }
}

/**
 * 解析 import 的模块路径为相对文件路径
 * 处理 alias（如 '_js/Cache' → 需要项目级解析，这里先返回原始路径）
 */
function resolveImportPath(moduleSpecifier: string, _filePath: string): string {
  // TODO: 处理 alias 和 node_modules 解析
  // 目前直接返回原始路径，后续可以加 alias 解析
  return moduleSpecifier
}

// ─── Reference + CallEdge + Dependency 提取 ────────────

function extractReferencesAndEdges(
  sf: SourceFile,
  filePath: string,
  references: Reference[],
  pendingCallEdges: PendingCallEdge[],
  dependencies: Dependency[],
  lineOffset: number = 0,
): void {
  // ── import 引用 + dependency ──
  for (const importDecl of sf.getImportDeclarations()) {
    const moduleSpecifier = importDecl.getModuleSpecifierValue()
    const line = importDecl.getStartLineNumber() + lineOffset

    // 判断 import 类型
    const hasNamed = importDecl.getNamedImports().length > 0
    const hasDefault = !!importDecl.getDefaultImport()
    const hasNamespace = !!importDecl.getNamespaceImport()

    let importKind: 'default' | 'named' | 'namespace' = 'named'
    if (hasNamespace) importKind = 'namespace'
    else if (hasDefault && !hasNamed) importKind = 'default'

    // 写入 dependency
    dependencies.push({
      sourceFile: filePath,
      targetFile: resolveImportPath(moduleSpecifier, filePath),
      importKind,
    })

    // 命名导入：import { time } from './time'
    for (const named of importDecl.getNamedImports()) {
      references.push({
        symbolId: named.getName(),
        fromFile: filePath,
        line,
        column: getCol(named),
        context: `import from '${moduleSpecifier}'`,
      })
    }

    // 默认导入：import UserService from './user'
    const defaultImport = importDecl.getDefaultImport()
    if (defaultImport) {
      references.push({
        symbolId: defaultImport.getText(),
        fromFile: filePath,
        line,
        column: getCol(defaultImport),
        context: `import from '${moduleSpecifier}'`,
      })
    }
  }

  // ── 函数调用 + 属性访问 + 变量读取 ──
  sf.forEachDescendant((node) => {
    // 函数调用：time(), obj.method()
    if (node.isKind(SyntaxKind.CallExpression)) {
      const callExpr = node.asKind(SyntaxKind.CallExpression)!
      const expr = callExpr.getExpression()
      const callLine = callExpr.getStartLineNumber() + lineOffset

      if (expr.isKind(SyntaxKind.Identifier)) {
        // 简单调用：time()
        references.push({
          symbolId: expr.getText(),
          fromFile: filePath,
          line: callLine,
          column: getCol(callExpr),
          context: 'call',
        })

        // 产出 pending call edge（用行号标识 caller，Indexer 阶段再反查 symbol）
        pendingCallEdges.push({
          filePath,
          callerLine: callLine,
          calleeName: expr.getText(),
        })
      } else if (expr.isKind(SyntaxKind.PropertyAccessExpression)) {
        // 成员调用：obj.method(), this.format()
        const propAccess = expr.asKind(SyntaxKind.PropertyAccessExpression)!
        const objExpr = propAccess.getExpression()
        const methodName = propAccess.getNameNode().getText()

        // reference 记录方法名
        references.push({
          symbolId: methodName,
          fromFile: filePath,
          line: callLine,
          column: getCol(callExpr),
          context: 'call',
        })

        // pending call edge
        const objName = objExpr.isKind(SyntaxKind.Identifier)
          ? objExpr.getText()
          : objExpr.getText()
        pendingCallEdges.push({
          filePath,
          callerLine: callLine,
          calleeName: methodName,
          calleeObject: objName,
        })
      }
    }

    // 属性访问：obj.property（非调用场景）
    if (node.isKind(SyntaxKind.PropertyAccessExpression)) {
      const propAccess = node.asKind(SyntaxKind.PropertyAccessExpression)!
      // 跳过调用表达式中的属性访问（已在上面处理）
      const parent = propAccess.getParent()
      if (parent?.isKind(SyntaxKind.CallExpression)) return

      const expr = propAccess.getExpression()
      if (expr.isKind(SyntaxKind.Identifier)) {
        references.push({
          symbolId: expr.getText(),
          fromFile: filePath,
          line: propAccess.getStartLineNumber() + lineOffset,
          column: getCol(propAccess),
          context: `.${propAccess.getName()}`,
        })
      }
    }

    // 变量读取（非声明、非赋值左侧的 Identifier）
    if (node.isKind(SyntaxKind.Identifier)) {
      const parent = node.getParent()
      if (!parent) return

      // 跳过声明处
      if (
        parent.isKind(SyntaxKind.VariableDeclaration) ||
        parent.isKind(SyntaxKind.FunctionDeclaration) ||
        parent.isKind(SyntaxKind.Parameter) ||
        parent.isKind(SyntaxKind.BindingElement)
      ) return

      // 跳过属性访问中的属性名（obj.XXX 的 XXX）
      if (parent.isKind(SyntaxKind.PropertyAccessExpression)) {
        const propAccess = parent.asKind(SyntaxKind.PropertyAccessExpression)!
        if (propAccess.getNameNode() === node) return
      }

      // 跳过 import 里的名字
      if (parent.isKind(SyntaxKind.ImportSpecifier) || parent.isKind(SyntaxKind.ImportClause)) return

      // 跳过函数调用的函数名
      if (parent.isKind(SyntaxKind.CallExpression)) {
        const callExpr = parent.asKind(SyntaxKind.CallExpression)!
        if (callExpr.getExpression() === node) return
      }

      const name = node.getText()
      // 跳过常见内置/关键字
      if (['console', 'window', 'document', 'undefined', 'null', 'true', 'false',
           'this', 'super', 'require', 'module', 'exports', 'process'].includes(name)) return

      references.push({
        symbolId: name,
        fromFile: filePath,
        line: node.getStartLineNumber() + lineOffset,
        column: getCol(node),
        context: 'read',
      })
    }
  })
}

// ─── Assignment 提取（语言无关）────────────────────────

/**
 * 提取赋值关系
 *
 * 语言无关的三种模式：
 * 1. VariableDeclaration: const x = expr → init
 * 2. this.xxx = expr（PropertyAccessExpression + Assignment）→ assign
 * 3. xxx = expr（简单 AssignmentExpression）→ assign
 *
 * Vue 增强：
 * - data() 返回对象的属性 → init
 * - computed/methods 中的 this.xxx = → assign
 */
function extractAssignments(sf: SourceFile, filePath: string, assignments: Assignment[], lineOffset: number = 0): void {
  // 收集所有函数声明的范围，用于确定 enclosingSymbol
  const functionRanges = collectFunctionRanges(sf, lineOffset)

  sf.forEachDescendant((node) => {
    // 1. VariableDeclaration: const x = expr / let x = expr
    if (node.isKind(SyntaxKind.VariableDeclaration)) {
      const varDecl = node.asKind(SyntaxKind.VariableDeclaration)!
      const name = varDecl.getName()
      const initializer = varDecl.getInitializer()
      if (initializer) {
        const line = varDecl.getStartLineNumber() + lineOffset
        assignments.push({
          targetSymbol: name,
          file: filePath,
          line,
          column: getCol(varDecl),
          kind: 'init',
          sourceExpr: truncateExpr(initializer.getText()),
          enclosingSymbol: findEnclosingName(line, functionRanges),
        })
      }
    }

    // 2. AssignmentExpression: this.xxx = expr / xxx = expr
    if (node.isKind(SyntaxKind.BinaryExpression)) {
      const binExpr = node.asKind(SyntaxKind.BinaryExpression)!
      if (binExpr.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) return

      const left = binExpr.getLeft()
      const right = binExpr.getRight()
      const line = binExpr.getStartLineNumber() + lineOffset

      if (left.isKind(SyntaxKind.PropertyAccessExpression)) {
        // this.xxx = expr 或 obj.xxx = expr
        const propAccess = left.asKind(SyntaxKind.PropertyAccessExpression)!
        const objExpr = propAccess.getExpression()
        const propName = propAccess.getName()

        // this.xxx = expr（Vue 2 Options API）
        if (objExpr.isKind(SyntaxKind.ThisExpression)) {
          assignments.push({
            targetSymbol: propName,
            file: filePath,
            line,
            column: getCol(binExpr),
            kind: 'assign',
            sourceExpr: truncateExpr(right.getText()),
            enclosingSymbol: findEnclosingName(line, functionRanges),
          })
        }
        // xxx.value = expr（Vue 3 ref 赋值）
        else if (propName === 'value' && objExpr.isKind(SyntaxKind.Identifier)) {
          assignments.push({
            targetSymbol: objExpr.getText(),
            file: filePath,
            line,
            column: getCol(binExpr),
            kind: 'assign',
            sourceExpr: truncateExpr(right.getText()),
            enclosingSymbol: findEnclosingName(line, functionRanges),
          })
        }
        // xxx.prop = expr（Vue 3 reactive 对象属性赋值）
        else if (objExpr.isKind(SyntaxKind.Identifier)) {
          const objName = objExpr.getText()
          // 只在 Vue 文件中提取 reactive 对象的属性赋值
          if (filePath.endsWith('.vue')) {
            assignments.push({
              targetSymbol: objName,
              file: filePath,
              line,
              column: getCol(binExpr),
              kind: 'assign',
              sourceExpr: `${propName} = ${truncateExpr(right.getText())}`,
              enclosingSymbol: findEnclosingName(line, functionRanges),
            })
          }
        }
      } else if (left.isKind(SyntaxKind.Identifier)) {
        // xxx = expr（简单赋值，只在函数内部记录）
        const name = left.getText()
        const enclosing = findEnclosingName(line, functionRanges)
        if (enclosing) {
          assignments.push({
            targetSymbol: name,
            file: filePath,
            line,
            column: getCol(binExpr),
            kind: 'assign',
            sourceExpr: truncateExpr(right.getText()),
            enclosingSymbol: enclosing,
          })
        }
      }
    }
  })

  // 3. Vue Options API: data() 返回对象的属性
  extractVueDataAssignments(sf, filePath, assignments, functionRanges, lineOffset)
}

/**
 * 提取 Vue Options API 中 data() 返回的属性
 */
function extractVueDataAssignments(
  sf: SourceFile,
  filePath: string,
  assignments: Assignment[],
  functionRanges: Array<{ name: string; startLine: number; endLine: number }>,
  lineOffset: number = 0,
): void {
  const exportAssign = sf.getExportAssignment(() => true)
  if (!exportAssign) return

  const expr = exportAssign.getExpression()
  if (!expr.isKind?.(SyntaxKind.ObjectLiteralExpression)) return
  const obj = expr.asKind(SyntaxKind.ObjectLiteralExpression)!

  for (const prop of obj.getProperties()) {
    if (!prop.isKind?.(SyntaxKind.PropertyAssignment)) continue
    const propAssign = prop.asKind(SyntaxKind.PropertyAssignment)!
    const propName = propAssign.getName()

    // data() 函数
    if (propName === 'data') {
      const initializer = propAssign.getInitializer()

      // data: () => ({ ... }) 或 data() { return { ... } }
      let returnExpr: any = null
      if (initializer?.isKind?.(SyntaxKind.ArrowFunction)) {
        const arrow = initializer.asKind(SyntaxKind.ArrowFunction)!
        const body = arrow.getBody()
        if (body.isKind?.(SyntaxKind.ParenthesizedExpression)) {
          const inner = body.asKind(SyntaxKind.ParenthesizedExpression)!.getExpression()
          if (inner.isKind?.(SyntaxKind.ObjectLiteralExpression)) returnExpr = inner
        } else if (body.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
          returnExpr = body
        }
      } else if (initializer?.isKind?.(SyntaxKind.FunctionExpression)) {
        // 查找 return { ... }
        initializer.asKind(SyntaxKind.FunctionExpression)!.forEachDescendant((child) => {
          if (child.isKind(SyntaxKind.ReturnStatement)) {
            const ret = child.asKind(SyntaxKind.ReturnStatement)!
            const retExpr = ret.getExpression()
            if (retExpr?.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
              returnExpr = retExpr
            }
          }
        })
      }

      if (returnExpr?.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
        const dataObj = returnExpr.asKind(SyntaxKind.ObjectLiteralExpression)!
        for (const dataProp of dataObj.getProperties()) {
          if (dataProp.isKind?.(SyntaxKind.PropertyAssignment)) {
            const dp = dataProp.asKind(SyntaxKind.PropertyAssignment)!
            const dpInit = dp.getInitializer()
            const line = dp.getStartLineNumber() + lineOffset
            assignments.push({
              targetSymbol: dp.getName(),
              file: filePath,
              line,
              column: getCol(dp),
              kind: 'init',
              sourceExpr: dpInit ? truncateExpr(dpInit.getText()) : undefined,
              enclosingSymbol: 'data',
            })
          } else if (dataProp.isKind?.(SyntaxKind.ShorthandPropertyAssignment)) {
            const line = dataProp.getStartLineNumber() + lineOffset
            assignments.push({
              targetSymbol: dataProp.getName(),
              file: filePath,
              line,
              column: getCol(dataProp),
              kind: 'init',
              sourceExpr: dataProp.getName(),
              enclosingSymbol: 'data',
            })
          }
        }
      }
    }

    // computed: { xxx() { return ... } } 或 computed: { xxx: function() { return ... } }
    if (propName === 'computed') {
      const initializer = propAssign.getInitializer()
      if (initializer?.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
        const computedObj = initializer.asKind(SyntaxKind.ObjectLiteralExpression)!
        for (const cp of computedObj.getProperties()) {
          const cpName = cp.getName()
          const line = cp.getStartLineNumber() + lineOffset
          assignments.push({
            targetSymbol: cpName,
            file: filePath,
            line,
            column: getCol(cp),
            kind: 'assign',
            sourceExpr: 'computed',
            enclosingSymbol: `computed.${cpName}`,
          })
        }
      }
    }
  }
}

// ─── 辅助函数 ─────────────────────────────────────────

interface FunctionRange {
  name: string
  startLine: number
  endLine: number
}

/**
 * 收集所有函数/方法的范围（用于确定 assignment 的 enclosingSymbol）
 */
function collectFunctionRanges(sf: SourceFile, lineOffset: number = 0): FunctionRange[] {
  const ranges: FunctionRange[] = []

  for (const fn of sf.getFunctions()) {
    const name = fn.getName() || '<anonymous>'
    ranges.push({
      name,
      startLine: fn.getStartLineNumber() + lineOffset,
      endLine: fn.getEndLineNumber() + lineOffset,
    })
  }

  for (const cls of sf.getClasses()) {
    for (const method of cls.getMethods()) {
      ranges.push({
        name: method.getName(),
        startLine: method.getStartLineNumber() + lineOffset,
        endLine: method.getEndLineNumber() + lineOffset,
      })
    }
  }

  // Vue Options API: methods/computed/watch/lifecycle
  const exportAssign = sf.getExportAssignment(() => true)
  if (exportAssign) {
    const expr = exportAssign.getExpression()
    if (expr.isKind?.(SyntaxKind.ObjectLiteralExpression)) {
      const obj = expr.asKind(SyntaxKind.ObjectLiteralExpression)!
      for (const prop of obj.getProperties()) {
        if (!prop.isKind?.(SyntaxKind.PropertyAssignment)) continue
        const pa = prop.asKind(SyntaxKind.PropertyAssignment)!
        const propName = pa.getName()
        const init = pa.getInitializer()

        // 直接的方法：mounted() {}
        if (init?.isKind?.(SyntaxKind.FunctionExpression) || init?.isKind?.(SyntaxKind.ArrowFunction)) {
          ranges.push({
            name: propName,
            startLine: pa.getStartLineNumber() + lineOffset,
            endLine: pa.getEndLineNumber() + lineOffset,
          })
        }

        // methods: { login() {} }
        if (init?.isKind?.(SyntaxKind.ObjectLiteralExpression) &&
            ['methods', 'computed', 'watch', 'filters'].includes(propName)) {
          const methodsObj = init.asKind(SyntaxKind.ObjectLiteralExpression)!
          for (const method of methodsObj.getProperties()) {
            ranges.push({
              name: `${propName}.${method.getName()}`,
              startLine: method.getStartLineNumber() + lineOffset,
              endLine: method.getEndLineNumber() + lineOffset,
            })
          }
        }
      }
    }
  }

  // 按 startLine 排序
  ranges.sort((a, b) => a.startLine - b.startLine)
  return ranges
}

/**
 * 根据行号找到所属函数
 */
function findEnclosingName(line: number, ranges: FunctionRange[]): string | undefined {
  let result: string | undefined
  for (const r of ranges) {
    if (r.startLine <= line && line <= r.endLine) {
      result = r.name
    }
  }
  return result
}

/**
 * 截断过长的表达式
 */
function truncateExpr(expr: string, maxLen = 99999): string {
  if (expr.length <= maxLen) return expr
  return expr.slice(0, maxLen) + '...'
}
