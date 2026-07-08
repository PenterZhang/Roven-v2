import { Project, SourceFile, SyntaxKind } from 'ts-morph'
import type { Symbol, SymbolKind, Reference } from './types.js'

/**
 * Parser
 *
 * 负责：用 ts-morph 解析源码，提取 Symbol 和 Reference
 * AST 不存储，只作为中间产物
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
 * 解析单个文件，提取 Symbol 和 Reference
 * 返回后 AST 节点不保留，只保留提取出的结构化数据
 */
export function parseFile(
  filePath: string,
  content: string,
  rootPath: string,
): { symbols: Symbol[]; references: Reference[] } {
  if (!project) throw new Error('Parser not initialized. Call initParser() first.')

  // Vue SFC：先提取 <script> 或 <script setup> 部分
  let parseContent = content
  if (filePath.endsWith('.vue')) {
    const scriptMatch = content.match(/<script[^>]*>([\s\S]*?)<\/script>/i)
    if (scriptMatch) {
      parseContent = scriptMatch[1]
    } else {
      // 没有 script 标签，跳过
      return { symbols: [], references: [] }
    }
  }

  const sourceFile = project.createSourceFile(`virtual://${filePath}`, parseContent, { overwrite: true })

  const symbols: Symbol[] = []
  const references: Reference[] = []

  extractSymbols(sourceFile, filePath, symbols)
  extractReferences(sourceFile, filePath, references)

  project.removeSourceFile(sourceFile)

  return { symbols, references }
}

/** 计算节点的列号 */
function getCol(node: { getStart(): number; getStartLinePos(): number }): number {
  return node.getStart() - node.getStartLinePos() + 1
}

// ─── Symbol 提取 ─────────────────────────────────────

function extractSymbols(sf: SourceFile, filePath: string, symbols: Symbol[]): void {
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
    const line = fn.getStartLineNumber()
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
    const line = cls.getStartLineNumber()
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
    const line = iface.getStartLineNumber()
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
    const line = enm.getStartLineNumber()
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
    const line = varDecl.getStartLineNumber()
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

  // Vue Options API：export default { methods: { ... }, computed: { ... }, ... }
  extractVueOptions(sf, filePath, symbols)
}

/** 提取 Vue Options API 中的方法和计算属性 */
function extractVueOptions(sf: SourceFile, filePath: string, symbols: Symbol[]): void {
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
        const line = method.getStartLineNumber()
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
      const line = propAssign.getStartLineNumber()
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
}

// ─── Reference 提取 ──────────────────────────────────

function extractReferences(sf: SourceFile, filePath: string, references: Reference[]): void {
  // import 引用
  for (const importDecl of sf.getImportDeclarations()) {
    const moduleSpecifier = importDecl.getModuleSpecifierValue()
    const line = importDecl.getStartLineNumber()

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

  // 函数调用 + 变量/属性读取引用
  sf.forEachDescendant((node) => {
    // 函数调用：time(), obj.method()
    if (node.getKind() === SyntaxKind.CallExpression) {
      const callExpr = node.asKind(SyntaxKind.CallExpression)!
      const expr = callExpr.getExpression()
      if (expr.getKind() === SyntaxKind.Identifier) {
        references.push({
          symbolId: expr.getText(),
          fromFile: filePath,
          line: callExpr.getStartLineNumber(),
          column: getCol(callExpr),
          context: 'call',
        })
      }
    }

    // 属性访问：obj.property（含 MemberExpression 链）
    if (node.getKind() === SyntaxKind.PropertyAccessExpression) {
      const propAccess = node.asKind(SyntaxKind.PropertyAccessExpression)!
      const expr = propAccess.getExpression()
      if (expr.getKind() === SyntaxKind.Identifier) {
        references.push({
          symbolId: expr.getText(),
          fromFile: filePath,
          line: propAccess.getStartLineNumber(),
          column: getCol(propAccess),
          context: `.${propAccess.getName()}`,
        })
      }
    }

    // 变量读取（非声明、非赋值左侧的 Identifier）
    if (node.getKind() === SyntaxKind.Identifier) {
      const parent = node.getParent()
      if (!parent) return

      // 跳过声明处
      if (
        parent.isKind?.(SyntaxKind.VariableDeclaration) ||
        parent.isKind?.(SyntaxKind.FunctionDeclaration) ||
        parent.isKind?.(SyntaxKind.Parameter) ||
        parent.isKind?.(SyntaxKind.BindingElement)
      ) return

      // 跳过属性访问中的属性名（obj.XXX 的 XXX）
      if (parent.isKind?.(SyntaxKind.PropertyAccessExpression)) {
        const propAccess = parent.asKind(SyntaxKind.PropertyAccessExpression)!
        if (propAccess.getNameNode() === node) return
      }

      // 跳过 import 里的名字（已在上面处理）
      if (parent.isKind?.(SyntaxKind.ImportSpecifier) || parent.isKind?.(SyntaxKind.ImportClause)) return

      // 跳过函数调用的函数名（已在上面处理）
      if (parent.isKind?.(SyntaxKind.CallExpression)) {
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
        line: node.getStartLineNumber(),
        column: getCol(node),
        context: 'read',
      })
    }
  })
}
