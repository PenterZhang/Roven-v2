import fs from 'node:fs'
import path from 'node:path'
import type { ProjectStore } from '../../storage/projectStore.js'
import type { SymbolCard } from './symbolCardBuilder.js'
import { buildSymbolCard } from './symbolCardBuilder.js'

/**
 * Component Registry
 *
 * 解决：模板中使用的组件（本地 + 第三方）都能被解析
 *
 * 三层解析：
 *   1. 本地组件 → 文件名匹配（ChartsLine.vue → ChartsLine）
 *   2. 第三方组件 → package.json + 已知框架映射（Editor → @wangeditor/editor-for-vue）
 *   3. Element UI → el-* 前缀规则（el-button → element-ui）
 */

export interface ComponentInfo {
  /** 组件名 */
  name: string
  /** 来源类型 */
  source: 'local' | 'framework' | 'unknown'
  /** 来源包/文件 */
  package?: string
  /** 定义文件（本地组件） */
  definitionFile?: string
  /** 定义行号 */
  definitionLine?: number
  /** Symbol Card（本地组件才有） */
  card?: SymbolCard
}

// ─── 已知框架的组件映射 ─────────────────────────────

/** Element UI 组件列表（常用） */
const ELEMENT_UI_COMPONENTS = new Set([
  'el-button', 'el-input', 'el-select', 'el-option', 'el-option-group',
  'el-form', 'el-form-item', 'el-table', 'el-table-column',
  'el-dialog', 'el-tabs', 'el-tab-pane', 'el-pagination',
  'el-dropdown', 'el-dropdown-menu', 'el-dropdown-item',
  'el-checkbox', 'el-checkbox-group', 'el-radio', 'el-radio-group',
  'el-date-picker', 'el-time-picker', 'el-time-select',
  'el-switch', 'el-slider', 'el-upload', 'el-rate', 'el-color-picker',
  'el-transfer', 'el-tag', 'el-progress', 'el-tree', 'el-badge',
  'el-alert', 'el-loading', 'el-message', 'el-message-box', 'el-notification',
  'el-menu', 'el-menu-item', 'el-submenu', 'el-breadcrumb', 'el-breadcrumb-item',
  'el-header', 'el-aside', 'el-main', 'el-footer', 'el-container',
  'el-row', 'el-col', 'el-divider', 'el-popover', 'el-tooltip',
  'el-card', 'el-collapse', 'el-collapse-item', 'el-carousel', 'el-carousel-item',
  'el-cascader', 'el-autocomplete', 'el-input-number',
  'el-steps', 'el-step', 'el-timeline', 'el-timeline-item',
  'el-image', 'el-calendar', 'el-backtop', 'el-drawer',
  'el-statistic', 'el-empty', 'el-descriptions', 'el-descriptions-item',
  'el-result', 'el-space', 'el-config-provider',
])

/** 已知的第三方 Vue 组件库 */
const KNOWN_FRAMEWORKS: Array<{
  package: string
  prefixes?: string[]
  components?: string[]
}> = [
  {
    package: 'element-ui',
    prefixes: ['el-'],
  },
  {
    package: '@wangeditor/editor-for-vue',
    components: ['Editor', 'Toolbar'],
  },
  {
    package: 'vue-esign',
    components: ['VueEsign'],
  },
  {
    package: 'vue-markdown',
    components: ['VueMarkdown'],
  },
]

// ─── 注册表构建 ─────────────────────────────────────

export interface FrameworkInfo {
  name: string
  version: string
}

/**
 * 从 package.json 检测已安装的 UI 框架
 */
export function detectFrameworks(rootPath: string): FrameworkInfo[] {
  const pkgPath = path.join(rootPath, 'package.json')
  if (!fs.existsSync(pkgPath)) return []

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
  const allDeps = { ...pkg.dependencies, ...pkg.devDependencies }

  const detected: FrameworkInfo[] = []

  for (const fw of KNOWN_FRAMEWORKS) {
    if (allDeps[fw.package]) {
      detected.push({ name: fw.package, version: allDeps[fw.package] })
    }
  }

  return detected
}

/**
 * 解析组件名来源
 *
 * @param name 组件名（如 "Editor", "el-button", "ChartsLine"）
 * @param store ProjectStore
 * @param rootPath 项目根路径
 */
export function resolveComponent(
  name: string,
  store: ProjectStore,
  rootPath: string,
): ComponentInfo {
  // 1. 本地组件：在符号索引中查找
  const localSymbols = store.findSymbol(name, 'component')
  if (localSymbols.length > 0) {
    const sym = localSymbols[0]
    return {
      name,
      source: 'local',
      package: undefined,
      definitionFile: sym.file_path,
      definitionLine: sym.line,
      card: buildSymbolCard(store, name),
    }
  }

  // 2. 本地符号（非 component kind，但也可能是 Vue 组件）
  const anySymbols = store.findSymbol(name)
  if (anySymbols.length > 0) {
    const sym = anySymbols.find((s: any) => s.exported) || anySymbols[0]
    return {
      name,
      source: 'local',
      definitionFile: sym.file_path,
      definitionLine: sym.line,
      card: buildSymbolCard(store, name),
    }
  }

  // 3. Element UI：el-* 前缀
  if (name.startsWith('el-') && ELEMENT_UI_COMPONENTS.has(name)) {
    return {
      name,
      source: 'framework',
      package: 'element-ui',
    }
  }

  // 4. 已知框架组件
  for (const fw of KNOWN_FRAMEWORKS) {
    if (fw.components?.includes(name)) {
      return {
        name,
        source: 'framework',
        package: fw.package,
      }
    }
    if (fw.prefixes?.some(p => name.startsWith(p))) {
      return {
        name,
        source: 'framework',
        package: fw.package,
      }
    }
  }

  // 5. 未找到
  return {
    name,
    source: 'unknown',
  }
}

/**
 * 批量解析组件
 */
export function resolveComponents(
  names: string[],
  store: ProjectStore,
  rootPath: string,
): ComponentInfo[] {
  return names.map(name => resolveComponent(name, store, rootPath))
}
