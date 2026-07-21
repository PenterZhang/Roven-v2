import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import crypto from 'node:crypto'
import Database from 'better-sqlite3'

/**
 * Workspace Manager
 *
 * 管理 ~/.roven/ 目录结构
 * 核心原则：项目目录是真相，~/.roven 只是缓存，删除后可 100% 重建
 *
 * 结构：
 *   ~/.roven/
 *   ├── metadata.db              # 项目注册表
 *   └── projects/
 *       └── <project-hash>/      # 每个项目独立目录
 *           ├── symbol.db
 *           ├── graph.db
 *           └── cache/
 */

const ROVEN_DIR = path.join(os.homedir(), '.roven')
const PROJECTS_DIR = path.join(ROVEN_DIR, 'projects')
const METADATA_DB_PATH = path.join(ROVEN_DIR, 'metadata.db')

// ─── 懒初始化 ─────────────────────────────────────────

let metadataDb: Database.Database | null = null

function getDb(): Database.Database {
  if (!metadataDb) {
    fs.mkdirSync(PROJECTS_DIR, { recursive: true })
    metadataDb = new Database(METADATA_DB_PATH)
    metadataDb.pragma('journal_mode = WAL')
    metadataDb.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        hash TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        name TEXT,
        created_at TEXT DEFAULT (datetime('now', 'localtime')),
        indexed_at TEXT
      )
    `)
  }
  return metadataDb
}

// ─── 工具函数 ─────────────────────────────────────────

/**
 * 规范化项目路径。
 *
 * path.resolve() 只能消除 ./、../ 和尾部斜杠，不能消除符号链接或路径别名。
 * Electron 重新选择同一目录时可能得到不同的路径表示，因此项目身份必须以
 * 文件系统解析后的真实路径为准。
 */
export function normalizeProjectPath(projectPath: string): string {
  const absolute = path.resolve(projectPath)
  try {
    return fs.realpathSync.native(absolute)
  } catch {
    // 路径暂时不可访问时仍返回稳定的绝对路径，让调用方得到可诊断的结果。
    return absolute
  }
}

/** 根据项目真实路径生成稳定 hash。 */
function projectHash(projectPath: string): string {
  return crypto.createHash('sha256').update(normalizeProjectPath(projectPath)).digest('hex').slice(0, 12)
}

// ─── 导出 ─────────────────────────────────────────────

export const workspace = {
  /** ~/.roven 根目录 */
  root: ROVEN_DIR,

  /** ~/.roven/projects */
  projectsDir: PROJECTS_DIR,

  /** 获取项目在 ~/.roven/projects/<hash> 下的目录 */
  getProjectDir(projectPath: string): string {
    return path.join(PROJECTS_DIR, projectHash(projectPath))
  },

  /** 确保项目目录存在，返回目录路径 */
  ensureProjectDir(projectPath: string): string {
    const dir = this.getProjectDir(projectPath)
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(path.join(dir, 'cache'), { recursive: true })
    return dir
  },

  /** 注册项目到 metadata.db */
  registerProject(projectPath: string, name?: string): string {
    const hash = projectHash(projectPath)
    const absolute = normalizeProjectPath(projectPath)
    getDb().prepare(`
      INSERT OR REPLACE INTO projects (hash, path, name) VALUES (?, ?, ?)
    `).run(hash, absolute, name ?? path.basename(absolute))
    return hash
  },

  /** 获取所有已注册项目 */
  listProjects(): Array<{ hash: string; path: string; name: string; indexed_at: string | null }> {
    return getDb().prepare('SELECT * FROM projects ORDER BY indexed_at DESC').all() as any[]
  },

  /** 根据路径查找项目 */
  findProject(projectPath: string): { hash: string; path: string; name: string } | undefined {
    const hash = projectHash(projectPath)
    return getDb().prepare('SELECT * FROM projects WHERE hash = ?').get(hash) as any
  },

  /** 更新项目的索引时间 */
  markIndexed(projectPath: string): void {
    const hash = projectHash(projectPath)
    getDb().prepare("UPDATE projects SET indexed_at = datetime('now', 'localtime') WHERE hash = ?").run(hash)
  },

  /** 删除项目的缓存数据 */
  removeProject(projectPath: string): void {
    const hash = projectHash(projectPath)
    const dir = path.join(PROJECTS_DIR, hash)
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true })
    getDb().prepare('DELETE FROM projects WHERE hash = ?').run(hash)
  },
}
