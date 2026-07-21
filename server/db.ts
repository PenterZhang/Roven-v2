import Database from 'better-sqlite3'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import fs from 'node:fs'

// 运行时数据统一放在 ~/.roven/data（Windows: %USERPROFILE%\.roven\data）
const dataDir = path.join(os.homedir(), '.roven', 'data')
fs.mkdirSync(dataDir, { recursive: true })

const dbPath = path.join(dataDir, 'roven.db')

// 自动迁移旧位置的数据库
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const oldDbPath = path.join(__dirname, '../data/roven.db')
if (!fs.existsSync(dbPath) && fs.existsSync(oldDbPath)) {
  fs.copyFileSync(oldDbPath, dbPath)
  for (const suffix of ['-shm', '-wal']) {
    const oldFile = oldDbPath + suffix
    if (fs.existsSync(oldFile)) fs.copyFileSync(oldFile, dbPath + suffix)
  }
}

const db = new Database(dbPath)

// 开启 WAL 模式，提升并发性能
db.pragma('journal_mode = WAL')

// 初始化表结构
db.exec(`
  CREATE TABLE IF NOT EXISTS ollama_models (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    size TEXT,
    family TEXT,
    parameter_size TEXT,
    quantization TEXT,
    digest TEXT,
    modified_at TEXT,
    scanned_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '新对话',
    created_at TEXT DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT DEFAULT (datetime('now', 'localtime'))
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
    content TEXT NOT NULL DEFAULT '',
    thinking TEXT,
    action TEXT,
    created_at TEXT DEFAULT (datetime('now', 'localtime')),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS conversation_drafts (
    conversation_id TEXT PRIMARY KEY,
    input_text TEXT DEFAULT '',
    attached_files TEXT DEFAULT '[]',
    updated_at TEXT DEFAULT (datetime('now', 'localtime')),
    FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`)

const messageColumns = db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name: string }>
if (!messageColumns.some(column => column.name === 'action')) {
  db.prepare(`ALTER TABLE messages ADD COLUMN action TEXT`).run()
}

export default db
