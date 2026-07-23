import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'

const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1)

export interface IMessageStatus {
  platform: NodeJS.Platform
  dbPath: string
  exists: boolean
  readable: boolean
  ok: boolean
  error?: string
  hint?: string
}

export interface IMessageRecord {
  id: number
  guid: string
  text: string
  handle: string | null
  service: string | null
  isFromMe: boolean
  date: string | null
}

export interface IMessagePollOptions {
  afterId?: number
  limit?: number
  contacts?: string[]
  includeFromMe?: boolean
}

export interface IMessagePollResult {
  messages: IMessageRecord[]
  latestScannedId: number
  scannedCount: number
  filteredCount: number
}

function messagesDbPath(): string {
  return path.join(os.homedir(), 'Library', 'Messages', 'chat.db')
}

function accessHint(error?: string): string {
  if (process.platform !== 'darwin') {
    return 'iMessage runtime only works on macOS.'
  }
  if (error && /permission|operation not permitted|not authorized|eacces|eperm/i.test(error)) {
    return '需要给 Roven / 终端 / Electron 授予“完全磁盘访问权限”，然后重启应用。'
  }
  return '确认本机已登录 Messages，并且 ~/Library/Messages/chat.db 存在。'
}

function normalizeAppleDate(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  const seconds = Math.abs(value) > 1e12 ? value / 1_000_000_000 : value
  return new Date(APPLE_EPOCH_MS + seconds * 1000).toISOString()
}

function openReadonlyDb(dbPath: string): Database.Database {
  return new Database(dbPath, {
    readonly: true,
    fileMustExist: true,
  })
}

function normalizeContact(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

function normalizePhoneLike(value: string): string {
  return value.replace(/[^\d@a-z.]/gi, '').toLowerCase()
}

function normalizeContacts(contacts: string[] | undefined): string[] {
  return (contacts ?? [])
    .map(normalizeContact)
    .filter(Boolean)
}

function contactMatches(handle: string | null, contact: string): boolean {
  const normalizedHandle = normalizeContact(handle)
  const normalizedContact = normalizeContact(contact)
  if (!normalizedHandle || !normalizedContact) return false
  if (normalizedHandle.includes(normalizedContact) || normalizedContact.includes(normalizedHandle)) return true

  const phoneHandle = normalizePhoneLike(normalizedHandle)
  const phoneContact = normalizePhoneLike(normalizedContact)
  if (!phoneHandle || !phoneContact) return false
  return phoneHandle.includes(phoneContact) || phoneContact.includes(phoneHandle)
}

function rowToRecord(row: {
  id: number
  guid: string
  text: string
  date: number
  is_from_me: number
  service: string | null
  handle: string | null
}): IMessageRecord {
  return {
    id: row.id,
    guid: row.guid,
    text: row.text,
    handle: row.handle ?? null,
    service: row.service ?? null,
    isFromMe: row.is_from_me === 1,
    date: normalizeAppleDate(row.date),
  }
}

export class IMessageRuntime {
  getDbPath(): string {
    return messagesDbPath()
  }

  status(): IMessageStatus {
    const dbPath = this.getDbPath()
    if (process.platform !== 'darwin') {
      return {
        platform: process.platform,
        dbPath,
        exists: false,
        readable: false,
        ok: false,
        error: 'iMessage is only available on macOS.',
        hint: accessHint(),
      }
    }

    const exists = fs.existsSync(dbPath)
    if (!exists) {
      return {
        platform: process.platform,
        dbPath,
        exists: false,
        readable: false,
        ok: false,
        error: 'Messages database not found.',
        hint: accessHint(),
      }
    }

    try {
      fs.accessSync(dbPath, fs.constants.R_OK)
      const db = openReadonlyDb(dbPath)
      db.prepare('SELECT ROWID FROM message LIMIT 1').get()
      db.close()
      return {
        platform: process.platform,
        dbPath,
        exists: true,
        readable: true,
        ok: true,
      }
    } catch (err: any) {
      const error = err?.message ?? 'Cannot read Messages database.'
      return {
        platform: process.platform,
        dbPath,
        exists: true,
        readable: false,
        ok: false,
        error,
        hint: accessHint(error),
      }
    }
  }

  recent(limit = 10): IMessageRecord[] {
    const status = this.status()
    if (!status.ok) {
      throw new Error(status.error || status.hint || 'iMessage database is not available.')
    }

    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const db = openReadonlyDb(status.dbPath)
    try {
      const rows = db.prepare(`
        SELECT
          m.ROWID AS id,
          m.guid AS guid,
          m.text AS text,
          m.date AS date,
          m.is_from_me AS is_from_me,
          m.service AS service,
          h.id AS handle
        FROM message m
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE m.text IS NOT NULL
          AND TRIM(m.text) != ''
        ORDER BY m.date DESC
        LIMIT ?
      `).all(safeLimit) as Array<{
        id: number
        guid: string
        text: string
        date: number
        is_from_me: number
        service: string | null
        handle: string | null
      }>

      return rows.map(rowToRecord)
    } finally {
      db.close()
    }
  }

  poll(options: IMessagePollOptions = {}): IMessagePollResult {
    const status = this.status()
    if (!status.ok) {
      throw new Error(status.error || status.hint || 'iMessage database is not available.')
    }

    const safeAfterId = Math.max(0, Math.floor(options.afterId ?? 0))
    const safeLimit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 20)))
    const allowedContacts = normalizeContacts(options.contacts)
    const includeFromMe = options.includeFromMe === true
    const db = openReadonlyDb(status.dbPath)
    try {
      const rows = db.prepare(`
        SELECT
          m.ROWID AS id,
          m.guid AS guid,
          m.text AS text,
          m.date AS date,
          m.is_from_me AS is_from_me,
          m.service AS service,
          h.id AS handle
        FROM message m
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE m.ROWID > ?
          AND (? = 1 OR m.is_from_me = 0)
          AND m.text IS NOT NULL
          AND TRIM(m.text) != ''
        ORDER BY m.ROWID ASC
        LIMIT ?
      `).all(safeAfterId, includeFromMe ? 1 : 0, safeLimit) as Array<{
        id: number
        guid: string
        text: string
        date: number
        is_from_me: number
        service: string | null
        handle: string | null
      }>

      const records = rows.map(rowToRecord)
      const latestScannedId = records.length > 0
        ? Math.max(...records.map(record => record.id))
        : safeAfterId

      if (allowedContacts.length === 0) {
        return { messages: records, latestScannedId, scannedCount: records.length, filteredCount: 0 }
      }

      const messages = records.filter(record => allowedContacts.some(contact => contactMatches(record.handle, contact)))
      return {
        messages,
        latestScannedId,
        scannedCount: records.length,
        filteredCount: records.length - messages.length,
      }
    } finally {
      db.close()
    }
  }

  latestIncomingId(): number {
    const status = this.status()
    if (!status.ok) {
      throw new Error(status.error || status.hint || 'iMessage database is not available.')
    }

    const db = openReadonlyDb(status.dbPath)
    try {
      const row = db.prepare(`
        SELECT MAX(m.ROWID) AS latestId
        FROM message m
        WHERE m.text IS NOT NULL
          AND TRIM(m.text) != ''
      `).get() as { latestId: number | null } | undefined

      return typeof row?.latestId === 'number' ? row.latestId : 0
    } finally {
      db.close()
    }
  }
}
