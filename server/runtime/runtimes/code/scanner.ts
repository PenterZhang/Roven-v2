import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { FileInfo } from '../../core/types.js'

/**
 * Scanner
 *
 * 三级过滤体系：
 * 1. System Ignore - 内置，不可关闭
 * 2. Language Ignore - 根据项目类型自动识别
 * 3. User Ignore - .rovenignore 文件
 *
 * 项目类型识别：先读配置文件，确定源码根目录，只扫描源码
 */

// ─── 第一层：System Ignore（内置，不可关闭）────────────

const SYSTEM_IGNORE_DIRS = new Set([
  // 版本控制
  '.git', '.svn', '.hg',
  // 依赖
  'node_modules', 'vendor', 'third_party',
  // 构建产物
  'dist', 'build', 'out', 'output', 'release',
  // 框架缓存
  '.next', '.nuxt', '.cache', '.temp', '.tmp', '.turbo',
  // 测试/覆盖率
  'coverage', '__pycache__', '.pytest_cache',
  // IDE/编辑器
  '.idea', '.vscode', '.vs',
  // Roven 自身
  '.roven',
  // 其他 AI 工具
  '.agent', '.cursor', '.copilot',
])

const SYSTEM_IGNORE_FILES = new Set([
  '.DS_Store', 'Thumbs.db', 'desktop.ini',
])

const IGNORED_EXTENSIONS = new Set([
  // 锁文件
  '.lock',
  // 压缩/打包
  '.min.js', '.min.css', '.bundle.js',
  // 编译产物
  '.pyc', '.class', '.o', '.so', '.dll',
  // 资源文件（非代码）
  '.ico', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
  '.woff', '.woff2', '.ttf', '.eot',
  '.mp3', '.mp4', '.wav', '.avi',
  '.zip', '.tar', '.gz', '.rar', '.7z',
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
])

// ─── 第二层：Language Ignore ──────────────────────────

interface ProjectProfile {
  type: string
  sourceRoots: string[]
  ignoreDirs: string[]
  extensions: Set<string>
}

const TS_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.mjs'])
const JS_EXTENSIONS = new Set(['.js', '.jsx'])
const VUE_EXTENSIONS = new Set(['.vue'])
const ALL_CODE_EXTENSIONS = new Set([...TS_EXTENSIONS, ...JS_EXTENSIONS, ...VUE_EXTENSIONS])

function detectProject(rootPath: string): ProjectProfile {
  // 读取 package.json
  const pkgPath = path.join(rootPath, 'package.json')
  let pkg: any = null
  try { pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) } catch {}

  // 读取 tsconfig.json
  const tsconfigPath = path.join(rootPath, 'tsconfig.json')
  let tsconfig: any = null
  try { tsconfig = JSON.parse(fs.readFileSync(tsconfigPath, 'utf-8')) } catch {}

  // 读取 vue.config.js / vite.config.ts 判断框架
  const hasVueConfig = fs.existsSync(path.join(rootPath, 'vue.config.js'))
  const hasViteConfig = fs.existsSync(path.join(rootPath, 'vite.config.ts')) || fs.existsSync(path.join(rootPath, 'vite.config.js'))

  // 确定源码根目录
  const sourceRoots: string[] = []

  // 优先从 tsconfig.json 的 include 推断
  if (tsconfig?.compilerOptions?.rootDir) {
    sourceRoots.push(tsconfig.compilerOptions.rootDir)
  } else if (tsconfig?.include) {
    // include: ["src/**/*"] → 取 "src"
    for (const pattern of tsconfig.include) {
      const root = pattern.split('/')[0].replace(/\*/g, '')
      if (root && !sourceRoots.includes(root)) sourceRoots.push(root)
    }
  }

  // 从 package.json 的 scripts 推断
  if (sourceRoots.length === 0 && pkg?.scripts) {
    const allScripts = Object.values(pkg.scripts).join(' ')
    const srcMatch = allScripts.match(/(?:--root|--src|--dir)\s+(\S+)/)
    if (srcMatch) sourceRoots.push(srcMatch[1])
  }

  // 兜底：检查常见目录
  if (sourceRoots.length === 0) {
    for (const candidate of ['src', 'app', 'lib', 'server']) {
      if (fs.existsSync(path.join(rootPath, candidate))) {
        sourceRoots.push(candidate)
        break
      }
    }
  }

  // 最终兜底：扫描根目录
  if (sourceRoots.length === 0) {
    sourceRoots.push('.')
  }

  // 确定语言类型
  const hasTS = TS_EXTENSIONS.size > 0 && (fs.existsSync(path.join(rootPath, 'tsconfig.json')) || pkg?.devDependencies?.typescript)
  const isVue = hasVueConfig || hasViteConfig || !!pkg?.dependencies?.vue || !!pkg?.devDependencies?.vue
  const isReact = !!pkg?.dependencies?.react || !!pkg?.devDependencies?.react

  let type = 'unknown'
  if (isVue && hasTS) type = 'vue-ts'
  else if (isVue) type = 'vue'
  else if (isReact && hasTS) type = 'react-ts'
  else if (isReact) type = 'react'
  else if (hasTS) type = 'ts'
  else type = 'js'

  return {
    type,
    sourceRoots,
    ignoreDirs: [], // Language Ignore 由 System Ignore 覆盖，这里留扩展点
    extensions: isVue ? ALL_CODE_EXTENSIONS : hasTS ? TS_EXTENSIONS : JS_EXTENSIONS,
  }
}

// ─── 第三层：User Ignore（.rovenignore）───────────────

function loadUserIgnore(rootPath: string): string[] {
  const ignorePath = path.join(rootPath, '.rovenignore')
  try {
    const content = fs.readFileSync(ignorePath, 'utf-8')
    return content.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  } catch {
    return []
  }
}

// ─── 核心扫描逻辑 ────────────────────────────────────

export function scanProject(rootPath: string): FileInfo[] {
  const profile = detectProject(rootPath)
  const userIgnore = loadUserIgnore(rootPath)

  console.log(`[Scanner] Project type: ${profile.type}`)
  console.log(`[Scanner] Source roots: ${profile.sourceRoots.join(', ')}`)

  const files: FileInfo[] = []

  for (const root of profile.sourceRoots) {
    const absRoot = path.resolve(rootPath, root)
    if (!fs.existsSync(absRoot)) continue
    walkDir(absRoot, rootPath, files, profile, userIgnore)
  }

  console.log(`[Scanner] Found ${files.length} source files`)
  return files
}

function walkDir(
  dir: string,
  rootPath: string,
  files: FileInfo[],
  profile: ProjectProfile,
  userIgnore: string[],
): void {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    const name = entry.name

    // 目录
    if (entry.isDirectory()) {
      // System Ignore
      if (SYSTEM_IGNORE_DIRS.has(name)) continue
      // User Ignore（简单匹配目录名）
      if (userIgnore.includes(name)) continue
      // Language Ignore
      if (profile.ignoreDirs.includes(name)) continue
      // 以 . 开头的隐藏目录（除了必要的）
      if (name.startsWith('.') && name !== '.') continue

      walkDir(path.join(dir, name), rootPath, files, profile, userIgnore)
      continue
    }

    if (!entry.isFile()) continue

    // System Ignore 文件
    if (SYSTEM_IGNORE_FILES.has(name)) continue

    // 扩展名过滤
    const ext = path.extname(name).toLowerCase()
    if (IGNORED_EXTENSIONS.has(ext)) continue
    if (!profile.extensions.has(ext)) continue

    const fullPath = path.join(dir, name)
    const relativePath = path.relative(rootPath, fullPath)

    let content: string
    try {
      content = fs.readFileSync(fullPath, 'utf-8')
    } catch {
      continue
    }

    const hash = crypto.createHash('md5').update(content).digest('hex')
    const mtime = fs.statSync(fullPath).mtimeMs

    let language: FileInfo['language']
    switch (ext) {
      case '.ts': case '.mts': language = 'typescript'; break
      case '.tsx': language = 'tsx'; break
      case '.jsx': language = 'jsx'; break
      case '.vue': language = 'tsx'; break // Vue SFC 当 tsx 处理
      default: language = 'javascript'
    }

    files.push({ path: relativePath, hash, mtime, language })
  }
}
