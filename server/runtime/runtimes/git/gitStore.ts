import path from 'node:path'
import Database from 'better-sqlite3'
import { workspace } from '../../storage/workspace.js'

/**
 * Git Store
 *
 * 每个项目的 Git 数据存储，管理 git.db
 * 包含：commits、branches、file_changes
 */
export class GitStore {
  readonly projectPath: string
  readonly projectDir: string

  private db: Database.Database

  constructor(projectPath: string) {
    this.projectPath = projectPath
    this.projectDir = workspace.ensureProjectDir(projectPath)

    const dbPath = path.join(this.projectDir, 'git.db')
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')

    this.initTables()
  }

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS commits (
        hash TEXT PRIMARY KEY,
        short_hash TEXT NOT NULL,
        author TEXT NOT NULL,
        email TEXT,
        date TEXT NOT NULL,
        message TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS branches (
        name TEXT PRIMARY KEY,
        is_current INTEGER DEFAULT 0,
        is_remote INTEGER DEFAULT 0,
        head_hash TEXT
      );

      CREATE TABLE IF NOT EXISTS file_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        commit_hash TEXT NOT NULL,
        file_path TEXT NOT NULL,
        change_type TEXT NOT NULL,
        additions INTEGER DEFAULT 0,
        deletions INTEGER DEFAULT 0,
        FOREIGN KEY (commit_hash) REFERENCES commits(hash) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_fc_commit ON file_changes(commit_hash);
      CREATE INDEX IF NOT EXISTS idx_fc_file ON file_changes(file_path);
    `)
  }

  clearAll(): void {
    this.db.exec('DELETE FROM file_changes')
    this.db.exec('DELETE FROM branches')
    this.db.exec('DELETE FROM commits')
  }

  close(): void {
    this.db.close()
  }

  // ─── Commit 操作 ─────────────────────────────────────

  addCommit(commit: { hash: string; shortHash: string; author: string; email?: string; date: string; message: string }): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO commits (hash, short_hash, author, email, date, message) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(commit.hash, commit.shortHash, commit.author, commit.email ?? null, commit.date, commit.message)
  }

  findCommit(hash: string): any {
    return this.db.prepare('SELECT * FROM commits WHERE hash = ? OR short_hash = ?').get(hash, hash)
  }

  getRecentCommits(limit: number = 50, filePath?: string): any[] {
    if (filePath) {
      return this.db.prepare(
        `SELECT DISTINCT c.* FROM commits c
         JOIN file_changes fc ON fc.commit_hash = c.hash
         WHERE fc.file_path = ?
         ORDER BY c.date DESC LIMIT ?`
      ).all(filePath, limit)
    }
    return this.db.prepare('SELECT * FROM commits ORDER BY date DESC LIMIT ?').all(limit)
  }

  // ─── Branch 操作 ─────────────────────────────────────

  addBranch(branch: { name: string; isCurrent: boolean; isRemote: boolean; headHash?: string }): void {
    this.db.prepare(
      'INSERT OR REPLACE INTO branches (name, is_current, is_remote, head_hash) VALUES (?, ?, ?, ?)'
    ).run(branch.name, branch.isCurrent ? 1 : 0, branch.isRemote ? 1 : 0, branch.headHash ?? null)
  }

  getBranches(): any[] {
    return this.db.prepare('SELECT * FROM branches ORDER BY is_current DESC, name').all()
  }

  // ─── FileChange 操作 ─────────────────────────────────

  addFileChange(change: { commitHash: string; filePath: string; changeType: string; additions: number; deletions: number }): number {
    const result = this.db.prepare(
      'INSERT INTO file_changes (commit_hash, file_path, change_type, additions, deletions) VALUES (?, ?, ?, ?, ?)'
    ).run(change.commitHash, change.filePath, change.changeType, change.additions, change.deletions)
    return Number(result.lastInsertRowid)
  }

  getFileHistory(filePath: string, limit: number = 20): any[] {
    return this.db.prepare(
      `SELECT fc.*, c.author, c.date, c.message, c.short_hash
       FROM file_changes fc
       JOIN commits c ON c.hash = fc.commit_hash
       WHERE fc.file_path = ?
       ORDER BY c.date DESC LIMIT ?`
    ).all(filePath, limit)
  }

  getCommitChanges(commitHash: string): any[] {
    return this.db.prepare('SELECT * FROM file_changes WHERE commit_hash = ?').all(commitHash)
  }
}
