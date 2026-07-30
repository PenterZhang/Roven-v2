import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type {
  DraftStatus,
  MessageDirection,
  MessageSourceType,
  MessageStatus,
  RuntimeMessage,
  SentMessageRegistryEntry,
  SourceMessage,
} from './types.js'

const dataDir = path.join(os.homedir(), '.roven', 'data')
fs.mkdirSync(dataDir, { recursive: true })

const dbPath = process.env.ROVEN_MESSAGE_RUNTIME_DB || path.join(dataDir, 'message-runtime.db')

const SENT_ECHO_TTL_MINUTES = 10

function openDb(): Database.Database {
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_sources (
      source TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL DEFAULT 1,
      cursor INTEGER NOT NULL DEFAULT 0,
      config_json TEXT DEFAULT '{}',
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS message_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      source_rowid INTEGER NOT NULL,
      source_guid TEXT NOT NULL,
      handle TEXT,
      direction TEXT NOT NULL CHECK(direction IN ('inbound', 'outbound')),
      text TEXT NOT NULL DEFAULT '',
      service TEXT,
      message_date TEXT,
      status TEXT NOT NULL DEFAULT 'new',
      draft TEXT,
      draft_status TEXT NOT NULL DEFAULT 'none',
      raw_json TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime')),
      UNIQUE(source, source_rowid),
      UNIQUE(source, source_guid)
    );

    CREATE INDEX IF NOT EXISTS idx_message_items_source_status
      ON message_items(source, status, direction);

    CREATE INDEX IF NOT EXISTS idx_message_items_handle
      ON message_items(source, handle);

    CREATE TABLE IF NOT EXISTS message_sent_registry (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      handle TEXT,
      normalized_handle TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      normalized_text TEXT NOT NULL,
      sent_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      expires_at TEXT NOT NULL,
      matched_source_rowid INTEGER,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT DEFAULT (datetime('now', 'localtime'))
    );

    CREATE INDEX IF NOT EXISTS idx_message_sent_registry_pending
      ON message_sent_registry(source, status, normalized_handle, normalized_text, expires_at);
  `)
  return db
}

function mapMessage(row: any): RuntimeMessage {
  return {
    id: row.id,
    source: row.source,
    sourceRowId: row.source_rowid,
    sourceGuid: row.source_guid,
    handle: row.handle,
    direction: row.direction,
    text: row.text,
    service: row.service,
    messageDate: row.message_date,
    status: row.status,
    draft: row.draft,
    draftStatus: row.draft_status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapSentRegistryEntry(row: any): SentMessageRegistryEntry {
  return {
    id: row.id,
    source: row.source,
    handle: row.handle,
    text: row.text,
    sentAt: row.sent_at,
    expiresAt: row.expires_at,
    matchedSourceRowId: row.matched_source_rowid,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function normalizeRegistryText(value: string | null | undefined): string {
  return (value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function normalizeRegistryHandle(value: string | null | undefined): string {
  return (value ?? '')
    .trim()
    .replace(/[^\d@a-z.]/gi, '')
    .toLowerCase()
}

function handleMatchesRegistry(candidate: string, registered: string): boolean {
  if (!candidate || !registered) return false
  return candidate === registered || candidate.includes(registered) || registered.includes(candidate)
}

export class MessageStore {
  private readonly db = openDb()

  purgeInvalidExtractedTexts(): number {
    const result = this.db.prepare(`
      DELETE FROM message_items
      WHERE text IN (
        'NSAttributedString',
        'NSString',
        'NSObject',
        'NSDictionary',
        'NSArray',
        'NSNumber',
        'NSKeyedArchiver'
      )
    `).run()
    return result.changes
  }

  getCursor(source: MessageSourceType): number {
    const row = this.db.prepare('SELECT cursor FROM message_sources WHERE source = ?').get(source) as { cursor: number } | undefined
    return row?.cursor ?? 0
  }

  setCursor(source: MessageSourceType, cursor: number): void {
    this.db.prepare(`
      INSERT INTO message_sources (source, cursor, updated_at)
      VALUES (?, ?, datetime('now', 'localtime'))
      ON CONFLICT(source) DO UPDATE SET
        cursor = excluded.cursor,
        updated_at = datetime('now', 'localtime')
    `).run(source, cursor)
  }

  insertSourceMessages(messages: SourceMessage[]): { insertedCount: number; latestCursor: number; sentEchoCount: number } {
    if (messages.length === 0) {
      return { insertedCount: 0, latestCursor: 0, sentEchoCount: 0 }
    }

    let insertedCount = 0
    let latestCursor = 0
    let sentEchoCount = 0
    const insert = this.db.prepare(`
      INSERT OR IGNORE INTO message_items (
        source,
        source_rowid,
        source_guid,
        handle,
        direction,
        text,
        service,
        message_date,
        status,
        draft_status,
        raw_json,
        updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'none', ?, datetime('now', 'localtime'))
    `)

    const tx = this.db.transaction((items: SourceMessage[]) => {
      for (const item of items) {
        latestCursor = Math.max(latestCursor, item.sourceRowId)
        const direction: MessageDirection = item.isFromMe ? 'outbound' : 'inbound'
        const isRovenSentEcho = item.isFromMe ? this.matchPendingSentEcho(item) : false
        const status: MessageStatus = item.isFromMe
          ? (isRovenSentEcho ? 'sent' : 'outbound_echo')
          : 'new'
        const result = insert.run(
          item.source,
          item.sourceRowId,
          item.sourceGuid,
          item.handle,
          direction,
          item.text,
          item.service,
          item.messageDate,
          status,
          JSON.stringify(item.raw ?? {}),
        )
        if (result.changes > 0) {
          insertedCount++
          if (isRovenSentEcho) sentEchoCount++
        }
      }
    })

    tx(messages)
    return { insertedCount, latestCursor, sentEchoCount }
  }

  recordSentMessage(input: { source: MessageSourceType; handle: string | null; text: string; ttlMinutes?: number }): SentMessageRegistryEntry {
    const text = input.text.trim()
    if (!text) throw new Error('Cannot record an empty sent message.')
    const ttlMinutes = Math.max(1, Math.min(60, Math.floor(input.ttlMinutes ?? SENT_ECHO_TTL_MINUTES)))
    const result = this.db.prepare(`
      INSERT INTO message_sent_registry (
        source,
        handle,
        normalized_handle,
        text,
        normalized_text,
        expires_at,
        updated_at
      )
      VALUES (
        ?,
        ?,
        ?,
        ?,
        ?,
        datetime('now', '+' || ? || ' minutes', 'localtime'),
        datetime('now', 'localtime')
      )
    `).run(
      input.source,
      input.handle,
      normalizeRegistryHandle(input.handle),
      text,
      normalizeRegistryText(text),
      ttlMinutes,
    )

    return this.getSentRegistryEntry(Number(result.lastInsertRowid))
  }

  expireSentRegistryEntry(id: number): void {
    if (!Number.isFinite(id) || id <= 0) return
    this.db.prepare(`
      UPDATE message_sent_registry
      SET status = 'expired', updated_at = datetime('now', 'localtime')
      WHERE id = ? AND status = 'pending'
    `).run(id)
  }

  reconcileSentEchoes(source: MessageSourceType): number {
    this.expireOldSentRegistry()
    const pendingRows = this.db.prepare(`
      SELECT *
      FROM message_sent_registry
      WHERE source = ?
        AND status = 'pending'
        AND expires_at >= datetime('now', 'localtime')
      ORDER BY id ASC
      LIMIT 50
    `).all(source) as any[]

    let matchedCount = 0
    const updateRegistry = this.db.prepare(`
      UPDATE message_sent_registry
      SET status = 'matched',
          matched_source_rowid = ?,
          updated_at = datetime('now', 'localtime')
      WHERE id = ? AND status = 'pending'
    `)
    const updateMessage = this.db.prepare(`
      UPDATE message_items
      SET status = 'sent', updated_at = datetime('now', 'localtime')
      WHERE id = ? AND status = 'outbound_echo'
    `)

    const tx = this.db.transaction((entries: any[]) => {
      for (const entry of entries) {
        const candidates = this.db.prepare(`
          SELECT id, source_rowid, handle
          FROM message_items
          WHERE source = ?
            AND direction = 'outbound'
            AND status = 'outbound_echo'
            AND text = ?
            AND created_at >= datetime(?, '-2 minutes')
            AND created_at <= ?
          ORDER BY source_rowid DESC
          LIMIT 20
        `).all(entry.source, entry.text, entry.sent_at, entry.expires_at) as Array<{ id: number; source_rowid: number; handle: string | null }>

        const match = candidates.find(candidate => {
          const candidateHandle = normalizeRegistryHandle(candidate.handle)
          return handleMatchesRegistry(candidateHandle, entry.normalized_handle)
        })
        if (!match) continue

        const messageResult = updateMessage.run(match.id)
        const registryResult = updateRegistry.run(match.source_rowid, entry.id)
        if (messageResult.changes > 0 && registryResult.changes > 0) matchedCount++
      }
    })

    tx(pendingRows)
    return matchedCount
  }

  listSentRegistry(options: { source?: MessageSourceType; limit?: number; status?: SentMessageRegistryEntry['status'] } = {}): SentMessageRegistryEntry[] {
    this.expireOldSentRegistry()
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
    const where: string[] = []
    const params: unknown[] = []
    if (options.source) {
      where.push('source = ?')
      params.push(options.source)
    }
    if (options.status) {
      where.push('status = ?')
      params.push(options.status)
    }
    params.push(limit)

    const rows = this.db.prepare(`
      SELECT *
      FROM message_sent_registry
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY id DESC
      LIMIT ?
    `).all(...params)

    return rows.map(mapSentRegistryEntry)
  }

  sentRegistryDebug(source: MessageSourceType, limit = 10): Array<SentMessageRegistryEntry & {
    normalizedHandle: string
    normalizedText: string
    candidates: Array<Pick<RuntimeMessage, 'id' | 'sourceRowId' | 'handle' | 'direction' | 'text' | 'status' | 'createdAt' | 'updatedAt'> & {
      normalizedHandle: string
      handleMatches: boolean
      textMatches: boolean
    }>
    recentOutboundEchoes: Array<Pick<RuntimeMessage, 'id' | 'sourceRowId' | 'handle' | 'direction' | 'text' | 'status' | 'createdAt' | 'updatedAt'> & {
      normalizedHandle: string
      textExactMatch: boolean
    }>
  }> {
    this.expireOldSentRegistry()
    const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)))
    const rows = this.db.prepare(`
      SELECT *
      FROM message_sent_registry
      WHERE source = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(source, safeLimit) as any[]

    return rows.map(row => {
      const entry = mapSentRegistryEntry(row)
      const candidates = this.db.prepare(`
        SELECT *
        FROM message_items
        WHERE source = ?
          AND direction = 'outbound'
          AND (
            text = ?
            OR handle = ?
            OR created_at >= datetime(?, '-5 minutes')
          )
        ORDER BY source_rowid DESC
        LIMIT 20
      `).all(source, row.text, row.handle, row.sent_at) as any[]

      const recentOutboundEchoes = this.db.prepare(`
        SELECT *
        FROM message_items
        WHERE source = ?
          AND direction = 'outbound'
          AND status = 'outbound_echo'
          AND created_at >= datetime(?, '-5 minutes')
        ORDER BY source_rowid DESC
        LIMIT 10
      `).all(source, row.sent_at) as any[]

      return {
        ...entry,
        normalizedHandle: row.normalized_handle,
        normalizedText: row.normalized_text,
        candidates: candidates.map(candidate => {
          const message = mapMessage(candidate)
          const normalizedHandle = normalizeRegistryHandle(message.handle)
          return {
            id: message.id,
            sourceRowId: message.sourceRowId,
            handle: message.handle,
            direction: message.direction,
            text: message.text,
            status: message.status,
            createdAt: message.createdAt,
            updatedAt: message.updatedAt,
            normalizedHandle,
            handleMatches: handleMatchesRegistry(normalizedHandle, row.normalized_handle),
            textMatches: normalizeRegistryText(message.text) === row.normalized_text,
          }
        }),
        recentOutboundEchoes: recentOutboundEchoes.map(candidate => {
          const message = mapMessage(candidate)
          const normalizedHandle = normalizeRegistryHandle(message.handle)
          return {
            id: message.id,
            sourceRowId: message.sourceRowId,
            handle: message.handle,
            direction: message.direction,
            text: message.text,
            status: message.status,
            createdAt: message.createdAt,
            updatedAt: message.updatedAt,
            normalizedHandle,
            textExactMatch: message.text === row.text,
          }
        }),
      }
    })
  }

  listMessages(options: { source?: MessageSourceType; limit?: number; status?: MessageStatus; direction?: MessageDirection } = {}): RuntimeMessage[] {
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)))
    const where: string[] = []
    const params: unknown[] = []
    if (options.source) {
      where.push('source = ?')
      params.push(options.source)
    }
    if (options.status) {
      where.push('status = ?')
      params.push(options.status)
    }
    if (options.direction) {
      where.push('direction = ?')
      params.push(options.direction)
    }
    params.push(limit)

    const rows = this.db.prepare(`
      SELECT *
      FROM message_items
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY source_rowid DESC
      LIMIT ?
    `).all(...params)

    return rows.map(mapMessage)
  }

  countMessages(options: { source?: MessageSourceType; status?: MessageStatus; direction?: MessageDirection } = {}): number {
    const where: string[] = []
    const params: unknown[] = []
    if (options.source) {
      where.push('source = ?')
      params.push(options.source)
    }
    if (options.status) {
      where.push('status = ?')
      params.push(options.status)
    }
    if (options.direction) {
      where.push('direction = ?')
      params.push(options.direction)
    }

    const row = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM message_items
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
    `).get(...params) as { count: number }

    return row.count
  }

  markDraft(messageId: number, draft: string, status: DraftStatus = 'ready'): void {
    const messageStatus: MessageStatus = status === 'ready' ? 'drafted' : 'new'
    this.db.prepare(`
      UPDATE message_items
      SET draft = ?, draft_status = ?, status = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(draft, status, messageStatus, messageId)
  }

  markSeen(messageIds: number[]): void {
    const ids = messageIds.filter(id => Number.isFinite(id) && id > 0)
    if (ids.length === 0) return
    const update = this.db.prepare(`
      UPDATE message_items
      SET status = 'seen', updated_at = datetime('now', 'localtime')
      WHERE id = ? AND status = 'new'
    `)
    const tx = this.db.transaction((items: number[]) => {
      for (const id of items) update.run(id)
    })
    tx(ids)
  }

  markStatus(messageIds: number[], status: MessageStatus): void {
    const ids = messageIds.filter(id => Number.isFinite(id) && id > 0)
    if (ids.length === 0) return
    const update = this.db.prepare(`
      UPDATE message_items
      SET status = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `)
    const tx = this.db.transaction((items: number[]) => {
      for (const id of items) update.run(status, id)
    })
    tx(ids)
  }

  private getSentRegistryEntry(id: number): SentMessageRegistryEntry {
    const row = this.db.prepare(`
      SELECT *
      FROM message_sent_registry
      WHERE id = ?
    `).get(id)
    if (!row) throw new Error(`Sent message registry entry not found: ${id}`)
    return mapSentRegistryEntry(row)
  }

  private expireOldSentRegistry(): void {
    this.db.prepare(`
      UPDATE message_sent_registry
      SET status = 'expired', updated_at = datetime('now', 'localtime')
      WHERE status = 'pending'
        AND expires_at < datetime('now', 'localtime')
    `).run()
  }

  private matchPendingSentEcho(item: SourceMessage): boolean {
    const normalizedText = normalizeRegistryText(item.text)
    const normalizedHandle = normalizeRegistryHandle(item.handle)
    if (!normalizedText || !normalizedHandle) return false

    this.expireOldSentRegistry()

    const rows = this.db.prepare(`
      SELECT *
      FROM message_sent_registry
      WHERE source = ?
        AND status = 'pending'
        AND normalized_text = ?
        AND expires_at >= datetime('now', 'localtime')
      ORDER BY id ASC
      LIMIT 20
    `).all(item.source, normalizedText) as any[]

    const match = rows.find(row => handleMatchesRegistry(normalizedHandle, row.normalized_handle))
    if (!match) return false

    this.db.prepare(`
      UPDATE message_sent_registry
      SET status = 'matched',
          matched_source_rowid = ?,
          updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(item.sourceRowId, match.id)

    return true
  }
}
