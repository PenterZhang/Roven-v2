import path from 'node:path'
import Database from 'better-sqlite3'
import { workspace } from './workspace.js'

/**
 * Project Store
 *
 * 每个项目的独立存储，管理 symbol.db
 * 包含：files、symbols、symbol_references、call_edges、dependencies
 */
export class ProjectStore {
  readonly projectPath: string
  readonly projectDir: string

  private db: Database.Database

  constructor(projectPath: string) {
    this.projectPath = projectPath
    this.projectDir = workspace.ensureProjectDir(projectPath)

    const dbPath = path.join(this.projectDir, 'symbol.db')
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')

    this.initTables()
  }

  // ─── 建表 ─────────────────────────────────────────────

  private initTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        hash TEXT,
        indexed_at TEXT DEFAULT (datetime('now', 'localtime'))
      );

      CREATE TABLE IF NOT EXISTS symbols (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_id INTEGER NOT NULL,
        line INTEGER NOT NULL,
        column INTEGER NOT NULL,
        exported INTEGER DEFAULT 0,
        signature TEXT,
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);
      CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind);
      CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);

      CREATE TABLE IF NOT EXISTS symbol_references (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol_id INTEGER NOT NULL,
        file_id INTEGER NOT NULL,
        line INTEGER NOT NULL,
        column INTEGER NOT NULL,
        context TEXT,
        FOREIGN KEY (symbol_id) REFERENCES symbols(id) ON DELETE CASCADE,
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_refs_symbol ON symbol_references(symbol_id);

      CREATE TABLE IF NOT EXISTS call_edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        caller_id INTEGER NOT NULL,
        callee_id INTEGER NOT NULL,
        file_id INTEGER NOT NULL,
        line INTEGER,
        FOREIGN KEY (caller_id) REFERENCES symbols(id) ON DELETE CASCADE,
        FOREIGN KEY (callee_id) REFERENCES symbols(id) ON DELETE CASCADE,
        UNIQUE(caller_id, callee_id, file_id)
      );

      CREATE INDEX IF NOT EXISTS idx_call_caller ON call_edges(caller_id);
      CREATE INDEX IF NOT EXISTS idx_call_callee ON call_edges(callee_id);

      CREATE TABLE IF NOT EXISTS dependencies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_file TEXT NOT NULL,
        target_file TEXT NOT NULL,
        import_type TEXT,
        UNIQUE(source_file, target_file)
      );

      CREATE INDEX IF NOT EXISTS idx_dep_source ON dependencies(source_file);
      CREATE INDEX IF NOT EXISTS idx_dep_target ON dependencies(target_file);

      CREATE TABLE IF NOT EXISTS assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        symbol_id INTEGER NOT NULL,
        file_id INTEGER NOT NULL,
        line INTEGER NOT NULL,
        column INTEGER NOT NULL,
        kind TEXT NOT NULL,
        source_expr TEXT,
        enclosing_symbol TEXT,
        FOREIGN KEY (symbol_id) REFERENCES symbols(id) ON DELETE CASCADE,
        FOREIGN KEY (file_id) REFERENCES files(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_assign_symbol ON assignments(symbol_id);
      CREATE INDEX IF NOT EXISTS idx_assign_file ON assignments(file_id);
    `)

    // 增量索引字段迁移（已有数据库自动补全）
    this.addColumnIfNotExists('files', 'mtime', 'INTEGER')
    this.addColumnIfNotExists('files', 'prev_hash', 'TEXT')
    this.addColumnIfNotExists('files', 'symbol_hash', 'TEXT')
  }

  private addColumnIfNotExists(table: string, column: string, type: string): void {
    try {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
    } catch {
      // 列已存在，忽略
    }
  }

  // ─── File 操作 ─────────────────────────────────────

  addFile(filePath: string, hash?: string): number {
    // INSERT OR IGNORE：已存在则不覆盖（避免 CASCADE 删除关联 symbols）
    this.db.prepare(
      'INSERT OR IGNORE INTO files (path, hash) VALUES (?, ?)'
    ).run(filePath, hash)
    const row = this.db.prepare('SELECT id FROM files WHERE path = ?').get(filePath) as { id: number }
    return row.id
  }

  // ─── Symbol 操作 ─────────────────────────────────────

  addSymbol(symbol: { name: string; kind: string; fileId: number; line: number; column: number; exported?: boolean; signature?: string }): number {
    const result = this.db.prepare(
      'INSERT INTO symbols (name, kind, file_id, line, column, exported, signature) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(symbol.name, symbol.kind, symbol.fileId, symbol.line, symbol.column, symbol.exported ? 1 : 0, symbol.signature ?? null)
    return Number(result.lastInsertRowid)
  }

  findSymbol(name: string, kind?: string): any[] {
    if (kind) {
      return this.db.prepare(
        `SELECT s.*, f.path as file_path FROM symbols s JOIN files f ON s.file_id = f.id WHERE s.name = ? AND s.kind = ?`
      ).all(name, kind)
    }
    return this.db.prepare(
      `SELECT s.*, f.path as file_path FROM symbols s JOIN files f ON s.file_id = f.id WHERE s.name = ?`
    ).all(name)
  }

  findSymbolById(id: number): any {
    return this.db.prepare(
      `SELECT s.*, f.path as file_path FROM symbols s JOIN files f ON s.file_id = f.id WHERE s.id = ?`
    ).get(id)
  }

  // ─── Reference 操作 ─────────────────────────────────

  addReference(ref: { symbolId: number; fileId: number; line: number; column: number; context?: string }): number {
    const result = this.db.prepare(
      'INSERT INTO symbol_references (symbol_id, file_id, line, column, context) VALUES (?, ?, ?, ?, ?)'
    ).run(ref.symbolId, ref.fileId, ref.line, ref.column, ref.context ?? null)
    return Number(result.lastInsertRowid)
  }

  findReferences(symbolId: number): any[] {
    const rows = this.db.prepare(
      `SELECT r.*, f.path as file_path FROM symbol_references r JOIN files f ON r.file_id = f.id WHERE r.symbol_id = ?`
    ).all(symbolId)
    const files = new Set(rows.map((r: any) => r.file_path))
    console.log(`[ProjectStore] findReferences(${symbolId}) → ${rows.length} refs, ${files.size} files:`, [...files].slice(0, 5).join(', '))
    return rows
  }

  // ─── Call Graph 操作 ─────────────────────────────────

  addCallEdge(edge: { callerId: number; calleeId: number; fileId: number; line?: number }): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO call_edges (caller_id, callee_id, file_id, line) VALUES (?, ?, ?, ?)'
    ).run(edge.callerId, edge.calleeId, edge.fileId, edge.line ?? null)
  }

  findCallers(symbolId: number): any[] {
    return this.db.prepare(
      `SELECT ce.*, s.name as caller_name, s.kind as caller_kind, f.path as file_path
       FROM call_edges ce
       JOIN symbols s ON ce.caller_id = s.id
       JOIN files f ON ce.file_id = f.id
       WHERE ce.callee_id = ?`
    ).all(symbolId)
  }

  findCallees(symbolId: number): any[] {
    return this.db.prepare(
      `SELECT ce.*, s.name as callee_name, s.kind as callee_kind, f.path as file_path
       FROM call_edges ce
       JOIN symbols s ON ce.callee_id = s.id
       JOIN files f ON ce.file_id = f.id
       WHERE ce.caller_id = ?`
    ).all(symbolId)
  }

  // ─── Dependency 操作 ─────────────────────────────────

  addDependency(dep: { sourceFile: string; targetFile: string; importType?: string }): void {
    this.db.prepare(
      'INSERT OR IGNORE INTO dependencies (source_file, target_file, import_type) VALUES (?, ?, ?)'
    ).run(dep.sourceFile, dep.targetFile, dep.importType ?? null)
  }

  findDependencies(sourceFile: string): any[] {
    return this.db.prepare('SELECT * FROM dependencies WHERE source_file = ?').all(sourceFile)
  }

  findDependents(targetFile: string): any[] {
    return this.db.prepare('SELECT * FROM dependencies WHERE target_file = ?').all(targetFile)
  }

  // ─── Assignment 操作 ─────────────────────────────────

  addAssignment(assignment: { symbolId: number; fileId: number; line: number; column: number; kind: string; sourceExpr?: string; enclosingSymbol?: string }): number {
    const result = this.db.prepare(
      'INSERT INTO assignments (symbol_id, file_id, line, column, kind, source_expr, enclosing_symbol) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run(assignment.symbolId, assignment.fileId, assignment.line, assignment.column, assignment.kind, assignment.sourceExpr ?? null, assignment.enclosingSymbol ?? null)
    return Number(result.lastInsertRowid)
  }

  findAssignments(symbolId: number): any[] {
    return this.db.prepare(
      `SELECT a.*, f.path as file_path FROM assignments a JOIN files f ON a.file_id = f.id WHERE a.symbol_id = ? ORDER BY a.line`
    ).all(symbolId)
  }

  clearAssignmentsByFile(fileId: number): void {
    this.db.prepare('DELETE FROM assignments WHERE file_id = ?').run(fileId)
  }

  // ─── Import 解析 ──────────────────────────────────────

  /**
   * 查找指定文件中对目标符号的 import 引用
   * 返回 import context（如 "import from './Toolbar.vue'"）
   */
  findImportReference(file: string, symbolName: string): { context: string } | null {
    const rows = this.db.prepare(`
      SELECT r.context
      FROM symbol_references r
      JOIN files f ON r.file_id = f.id
      JOIN symbols s ON r.symbol_id = s.id
      WHERE f.path = ?
        AND s.name = ?
        AND r.context LIKE 'import from%'
      LIMIT 1
    `).all(file, symbolName)
    return rows.length > 0 ? rows[0] as any : null
  }

  // ─── 清理 ────────────────────────────────────────────

  clearAll(): void {
    this.db.exec(`
      DELETE FROM assignments;
      DELETE FROM symbol_references;
      DELETE FROM call_edges;
      DELETE FROM dependencies;
      DELETE FROM symbols;
      DELETE FROM files;
    `)
  }

  getStats(): {
    files: number
    symbols: number
    references: number
    callEdges: number
    dependencies: number
    assignments: number
  } {
    const count = (table: string) => {
      const row = this.db.prepare(`SELECT COUNT(*) as c FROM ${table}`).get() as { c: number }
      return row.c
    }
    return {
      files: count('files'),
      symbols: count('symbols'),
      references: count('symbol_references'),
      callEdges: count('call_edges'),
      dependencies: count('dependencies'),
      assignments: count('assignments'),
    }
  }

  close(): void {
    this.db.close()
  }

  // ─── 增量索引 ────────────────────────────────────────

  /** 获取所有已索引文件的元数据（用于增量 diff） */
  getFileMetadata(): Map<string, { id: number; hash: string; mtime: number; symbolHash: string }> {
    const rows = this.db.prepare(
      'SELECT id, path, hash, mtime, symbol_hash FROM files'
    ).all() as any[]
    const map = new Map<string, { id: number; hash: string; mtime: number; symbolHash: string }>()
    for (const row of rows) {
      map.set(row.path, { id: row.id, hash: row.hash ?? '', mtime: row.mtime ?? 0, symbolHash: row.symbol_hash ?? '' })
    }
    return map
  }

  /** 删除单个文件及其关联数据（symbols、references、call_edges 通过 CASCADE 自动清理） */
  deleteFile(filePath: string): void {
    this.db.prepare('DELETE FROM files WHERE path = ?').run(filePath)
    this.db.prepare('DELETE FROM dependencies WHERE source_file = ? OR target_file = ?').run(filePath, filePath)
  }

  /** 清空单个文件的关联数据（保留 file 记录本身） */
  clearFileData(filePath: string): void {
    const fileRow = this.db.prepare('SELECT id FROM files WHERE path = ?').get(filePath) as any
    if (!fileRow) return
    const fileId = fileRow.id
    this.db.prepare('DELETE FROM assignments WHERE file_id = ?').run(fileId)
    this.db.prepare('DELETE FROM symbol_references WHERE file_id = ?').run(fileId)
    this.db.prepare('DELETE FROM call_edges WHERE file_id = ?').run(fileId)
    this.db.prepare('DELETE FROM symbols WHERE file_id = ?').run(fileId)
    this.db.prepare('DELETE FROM dependencies WHERE source_file = ? OR target_file = ?').run(filePath, filePath)
  }

  /** 更新文件记录的 hash、mtime、symbol_hash */
  updateFile(filePath: string, hash: string, prevHash: string, mtime: number, symbolHash: string): void {
    this.db.prepare(
      'UPDATE files SET hash = ?, prev_hash = ?, mtime = ?, symbol_hash = ? WHERE path = ?'
    ).run(hash, prevHash, mtime, symbolHash, filePath)
  }

  /** 添加文件记录（带增量字段） */
  addFileWithMeta(filePath: string, hash: string, mtime: number, symbolHash: string): number {
    this.db.prepare(
      'INSERT OR IGNORE INTO files (path, hash, mtime, symbol_hash) VALUES (?, ?, ?, ?)'
    ).run(filePath, hash, mtime, symbolHash)
    const row = this.db.prepare('SELECT id FROM files WHERE path = ?').get(filePath) as { id: number }
    return row.id
  }

  /** 加载指定文件的所有符号（用于增量索引时构建 symbolIdMap） */
  loadFileSymbols(filePath: string): Array<{ id: number; name: string; kind: string; line: number; column: number }> {
    return this.db.prepare(`
      SELECT s.id, s.name, s.kind, s.line, s.column
      FROM symbols s JOIN files f ON s.file_id = f.id
      WHERE f.path = ?
    `).all(filePath) as any[]
  }
}
