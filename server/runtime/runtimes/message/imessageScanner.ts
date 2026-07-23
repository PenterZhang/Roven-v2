import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import type { MessageRuntimeStatus, SourceMessage } from './types.js'

const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1)

function messagesDbPath(): string {
  return path.join(os.homedir(), 'Library', 'Messages', 'chat.db')
}

function accessHint(error?: string): string {
  if (process.platform !== 'darwin') {
    return 'iMessage scanner only works on macOS.'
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

function cleanExtractedText(value: string): string {
  return value
    .replace(/\u0000/g, '')
    .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f�]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isLikelyMessageText(value: string): boolean {
  if (value.length === 0 || value.length > 1000) return false
  if (/^NS[A-Z][A-Za-z0-9_]*$/i.test(value)) return false
  if (/^(NSObject|NSString|NSAttributedString|NSDictionary|NSArray|NSNumber|NSColor|UIFont|NSKeyed|__kIM|kIM|NS\.)/i.test(value)) return false
  if (/^[\p{P}\p{S}\p{Zs}]+$/u.test(value)) return false
  return /[\p{L}\p{N}]/u.test(value)
}

function extractAttributedBodyText(value: unknown): string {
  if (!value || !Buffer.isBuffer(value)) return ''

  const binary = value.toString('latin1')
  const tokens = binary
    .match(/[\x20-\x7e]{1,1000}/g)
    ?.map(cleanExtractedText)
    .filter(isLikelyMessageText) ?? []

  const preferred = tokens.find(token => !/^(streamtyped|root|NSString|NSAttributedString|NSObject|NSDictionary|NSKeyedArchiver)$/i.test(token))
  if (preferred) return preferred

  for (const encoding of ['utf16le'] as const) {
    const token = value.toString(encoding)
      .split(/[^\p{L}\p{N}\p{P}\p{S}\p{Zs}]+/u)
      .map(cleanExtractedText)
      .filter(isLikelyMessageText)[0]
    if (token) return token
  }

  const utf8Tokens = value.toString('utf8')
    .split(/[^\p{L}\p{N}\p{P}\p{S}\p{Zs}]+/u)
    .map(cleanExtractedText)
    .filter(isLikelyMessageText)

  return utf8Tokens[0] ?? ''
}

function resolveMessageText(row: { text: string | null; attributedBody?: Buffer | null }): { text: string; source: 'text' | 'attributedBody' | 'empty' } {
  const directText = cleanExtractedText(row.text ?? '')
  if (directText) return { text: directText, source: 'text' }

  const attributedText = extractAttributedBodyText(row.attributedBody)
  if (attributedText) return { text: attributedText, source: 'attributedBody' }

  return { text: '', source: 'empty' }
}

export class IMessageScanner {
  getDbPath(): string {
    return messagesDbPath()
  }

  status(): MessageRuntimeStatus {
    const sourcePath = this.getDbPath()
    if (process.platform !== 'darwin') {
      return {
        source: 'imessage',
        platform: process.platform,
        sourcePath,
        exists: false,
        readable: false,
        ok: false,
        error: 'iMessage is only available on macOS.',
        hint: accessHint(),
      }
    }

    const exists = fs.existsSync(sourcePath)
    if (!exists) {
      return {
        source: 'imessage',
        platform: process.platform,
        sourcePath,
        exists: false,
        readable: false,
        ok: false,
        error: 'Messages database not found.',
        hint: accessHint(),
      }
    }

    try {
      fs.accessSync(sourcePath, fs.constants.R_OK)
      const db = openReadonlyDb(sourcePath)
      db.prepare('SELECT ROWID FROM message LIMIT 1').get()
      db.close()
      return {
        source: 'imessage',
        platform: process.platform,
        sourcePath,
        exists: true,
        readable: true,
        ok: true,
      }
    } catch (err: any) {
      const error = err?.message ?? 'Cannot read Messages database.'
      return {
        source: 'imessage',
        platform: process.platform,
        sourcePath,
        exists: true,
        readable: false,
        ok: false,
        error,
        hint: accessHint(error),
      }
    }
  }

  latestRowId(): number {
    const status = this.status()
    if (!status.ok) throw new Error(status.error || status.hint || 'Messages database is not available.')

    const db = openReadonlyDb(status.sourcePath)
    try {
      const row = db.prepare(`
        SELECT MAX(m.ROWID) AS latestId
        FROM message m
        WHERE (
          (m.text IS NOT NULL AND TRIM(m.text) != '')
          OR m.attributedBody IS NOT NULL
        )
      `).get() as { latestId: number | null } | undefined
      return typeof row?.latestId === 'number' ? row.latestId : 0
    } finally {
      db.close()
    }
  }

  scanAfter(afterRowId: number, limit = 50): SourceMessage[] {
    const status = this.status()
    if (!status.ok) throw new Error(status.error || status.hint || 'Messages database is not available.')

    const safeAfterRowId = Math.max(0, Math.floor(afterRowId))
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)))
    const db = openReadonlyDb(status.sourcePath)
    try {
      const rows = db.prepare(`
        SELECT
          m.ROWID AS id,
          m.guid AS guid,
          m.text AS text,
          m.attributedBody AS attributedBody,
          m.date AS date,
          m.is_from_me AS is_from_me,
          m.service AS service,
          h.id AS handle
        FROM message m
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE m.ROWID > ?
          AND (
            (m.text IS NOT NULL AND TRIM(m.text) != '')
            OR m.attributedBody IS NOT NULL
          )
        ORDER BY m.ROWID ASC
        LIMIT ?
      `).all(safeAfterRowId, safeLimit) as Array<{
        id: number
        guid: string
        text: string | null
        attributedBody: Buffer | null
        date: number
        is_from_me: number
        service: string | null
        handle: string | null
      }>

      return rows.map(row => {
        const resolved = resolveMessageText(row)
        return {
          source: 'imessage',
          sourceRowId: row.id,
          sourceGuid: row.guid,
          handle: row.handle ?? null,
          text: resolved.text,
          service: row.service ?? null,
          isFromMe: row.is_from_me === 1,
          messageDate: normalizeAppleDate(row.date),
          raw: {
            id: row.id,
            guid: row.guid,
            service: row.service,
            is_from_me: row.is_from_me,
            handle: row.handle,
            date: row.date,
            text_source: resolved.source,
          },
        }
      }).filter(item => item.text)
    } finally {
      db.close()
    }
  }

  recentRaw(limit = 10): SourceMessage[] {
    const status = this.status()
    if (!status.ok) throw new Error(status.error || status.hint || 'Messages database is not available.')

    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)))
    const db = openReadonlyDb(status.sourcePath)
    try {
      const rows = db.prepare(`
        SELECT
          m.ROWID AS id,
          m.guid AS guid,
          m.text AS text,
          m.attributedBody AS attributedBody,
          m.date AS date,
          m.is_from_me AS is_from_me,
          m.service AS service,
          h.id AS handle
        FROM message m
        LEFT JOIN handle h ON h.ROWID = m.handle_id
        WHERE (
          (m.text IS NOT NULL AND TRIM(m.text) != '')
          OR m.attributedBody IS NOT NULL
        )
        ORDER BY m.ROWID DESC
        LIMIT ?
      `).all(safeLimit) as Array<{
        id: number
        guid: string
        text: string | null
        attributedBody: Buffer | null
        date: number
        is_from_me: number
        service: string | null
        handle: string | null
      }>

      return rows.map(row => {
        const resolved = resolveMessageText(row)
        return {
          source: 'imessage',
          sourceRowId: row.id,
          sourceGuid: row.guid,
          handle: row.handle ?? null,
          text: resolved.text,
          service: row.service ?? null,
          isFromMe: row.is_from_me === 1,
          messageDate: normalizeAppleDate(row.date),
          raw: {
            id: row.id,
            guid: row.guid,
            service: row.service,
            is_from_me: row.is_from_me,
            handle: row.handle,
            date: row.date,
            text_source: resolved.source,
          },
        }
      }).filter(item => item.text)
    } finally {
      db.close()
    }
  }
}
