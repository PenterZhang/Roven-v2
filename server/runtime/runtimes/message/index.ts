import { IMessageScanner } from './imessageScanner.js'
import { MessageStore } from './store.js'
import type { MatchedRuntimeMessage, MessageContactProfile, MessageRuntimeStatus, MessageScanResult, RuntimeMessage, SourceMessage } from './types.js'

const IMESSAGE_RAW_SCAN_LIMIT = 200
const IMESSAGE_INBOUND_BACKFILL_LIMIT = 1000
const IMESSAGE_INBOUND_BACKFILL_ROW_WINDOW = 1000
const IMESSAGE_INBOUND_BACKFILL_RECENCY_MS = 2 * 60 * 60 * 1000

function normalizeContact(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase()
}

function normalizePhoneLike(value: string): string {
  return value.replace(/[^\d@a-z.]/gi, '').toLowerCase()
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

function filterByContacts(messages: RuntimeMessage[], contacts: string[] | undefined): RuntimeMessage[] {
  const allowed = (contacts ?? []).map(normalizeContact).filter(Boolean)
  if (allowed.length === 0) return messages
  return messages.filter(message => allowed.some(contact => contactMatches(message.handle, contact)))
}

function contactProfileAliases(profile: MessageContactProfile): string[] {
  return [
    profile.name,
    ...(profile.phones ?? []),
    ...(profile.emails ?? []),
  ].map(normalizeContact).filter(Boolean)
}

function matchContactName(handle: string | null, profiles: MessageContactProfile[] | undefined): string | undefined {
  const validProfiles = (profiles ?? []).filter(profile => normalizeContact(profile.name))
  for (const profile of validProfiles) {
    if (contactProfileAliases(profile).some(alias => contactMatches(handle, alias))) {
      return profile.name.trim()
    }
  }
  return undefined
}

function filterByContactProfiles(messages: RuntimeMessage[], profiles: MessageContactProfile[] | undefined): MatchedRuntimeMessage[] {
  const validProfiles = (profiles ?? []).filter(profile => normalizeContact(profile.name))
  if (validProfiles.length === 0) return []

  const matched: MatchedRuntimeMessage[] = []
  for (const message of messages) {
    const contactName = matchContactName(message.handle, validProfiles)
    if (contactName) {
      matched.push({ ...message, contactName, contactMatchReason: 'profile' })
    }
  }
  return matched
}

function hasContactProfiles(profiles: MessageContactProfile[] | undefined): boolean {
  return (profiles ?? []).some(profile => normalizeContact(profile.name))
}

function filterSourceMessagesByContactProfiles(messages: SourceMessage[], profiles: MessageContactProfile[] | undefined): SourceMessage[] {
  if (!hasContactProfiles(profiles)) return []
  return messages.filter(message => Boolean(matchContactName(message.handle, profiles)))
}

function dedupeSourceMessages(messages: SourceMessage[]): SourceMessage[] {
  const seen = new Set<number>()
  const deduped: SourceMessage[] = []
  for (const message of messages) {
    if (seen.has(message.sourceRowId)) continue
    seen.add(message.sourceRowId)
    deduped.push(message)
  }
  return deduped
}

function isRecentBackfillCandidate(message: SourceMessage, cursor: number): boolean {
  if (message.isFromMe) return false
  if (message.sourceRowId <= Math.max(0, cursor - IMESSAGE_INBOUND_BACKFILL_ROW_WINDOW)) return false
  if (!message.messageDate) return false

  const timestamp = Date.parse(message.messageDate)
  if (!Number.isFinite(timestamp)) return false
  return Date.now() - timestamp <= IMESSAGE_INBOUND_BACKFILL_RECENCY_MS
}

export class MessageRuntime {
  readonly scanner = new IMessageScanner()
  private readonly store = new MessageStore()

  status(): MessageRuntimeStatus {
    return this.scanner.status()
  }

  primeCursor(): number {
    const existing = this.store.getCursor('imessage')
    if (existing > 0) return existing
    const cursor = this.scanner.latestRowId()
    this.store.setCursor('imessage', cursor)
    return cursor
  }

  scan(limit = 100, contactProfiles?: MessageContactProfile[]): MessageScanResult {
    this.store.purgeInvalidExtractedTexts()
    this.store.reconcileSentEchoes('imessage')
    const cursor = this.store.getCursor('imessage')

    if (!hasContactProfiles(contactProfiles)) {
      const latestCursor = Math.max(cursor, this.scanner.latestRowId())
      this.store.setCursor('imessage', latestCursor)
      return {
        source: 'imessage',
        scannedCount: 0,
        extractedCount: 0,
        backfilledCount: 0,
        insertedCount: 0,
        sentEchoCount: 0,
        latestCursor,
      }
    }

    const sourceScan = this.scanner.scanAfter(cursor, Math.max(IMESSAGE_RAW_SCAN_LIMIT, limit))
    const backfillMessages = cursor > 0
      ? this.scanner.recentInbound(IMESSAGE_INBOUND_BACKFILL_LIMIT)
          .filter(message => isRecentBackfillCandidate(message, cursor))
      : []
    const sourceMessages = filterSourceMessagesByContactProfiles(dedupeSourceMessages([
      ...sourceScan.messages,
      ...backfillMessages,
    ]), contactProfiles)
    const inserted = this.store.insertSourceMessages(sourceMessages)
    const reconciledEchoes = this.store.reconcileSentEchoes('imessage')
    const latestCursor = Math.max(cursor, sourceScan.scannedThroughRowId)
    this.store.setCursor('imessage', latestCursor)

    return {
      source: 'imessage',
      scannedCount: sourceScan.rawScannedCount,
      extractedCount: sourceScan.messages.length,
      backfilledCount: backfillMessages.length,
      insertedCount: inserted.insertedCount,
      sentEchoCount: inserted.sentEchoCount + reconciledEchoes,
      latestCursor,
    }
  }

  recent(limit = 10): RuntimeMessage[] {
    return this.store.listMessages({ source: 'imessage', limit })
  }

  debug(limit = 10): {
    cursor: number
    sourceLatestRowId: number
    sourceRecent: ReturnType<IMessageScanner['recentRaw']>
    sourceOutboundRecent: Array<{ sourceRowId: number; guid: string; handle: string | null; text: string; textSource: string; service: string | null; date: string | null }>
    mirrorRecent: RuntimeMessage[]
  } {
    this.store.purgeInvalidExtractedTexts()
    this.store.reconcileSentEchoes('imessage')
    const cursor = this.store.getCursor('imessage')
    const sourceRecent = this.scanner.recentRaw(limit)
    const sourceLatestRowId = this.scanner.latestRowId()
    return {
      cursor,
      sourceLatestRowId,
      sourceRecent,
      sourceOutboundRecent: sourceRecent
        .filter(item => item.isFromMe)
        .map(item => ({
          sourceRowId: item.sourceRowId,
          guid: item.sourceGuid,
          handle: item.handle,
          text: item.text,
          textSource: item.raw?.text_source ?? 'unknown',
          service: item.service,
          date: item.messageDate,
        })),
      mirrorRecent: this.store.listMessages({ source: 'imessage', limit }),
    }
  }

  poll(options: { limit?: number; contactProfiles?: MessageContactProfile[] } = {}): {
    messages: MatchedRuntimeMessage[]
    scannedCount: number
    insertedCount: number
    filteredCount: number
    candidateCount: number
    filteredCandidates: RuntimeMessage[]
    outboundEchoCount: number
    sentEchoCount: number
    latestId: number
    extractedCount: number
    backfilledCount: number
  } {
    const scan = this.scan(Math.max(20, options.limit ?? 20), options.contactProfiles)
    const inboundCandidates = this.store.listMessages({
      source: 'imessage',
      status: 'new',
      direction: 'inbound',
      limit: options.limit ?? 20,
    })
    const candidates = inboundCandidates
      .sort((a, b) => b.sourceRowId - a.sourceRowId)
      .slice(0, options.limit ?? 20)

    // iMessage 必须命中联系人档案才进入 UI/自动回复；无联系人时只扫描入库和推进 cursor。
    const messages = filterByContactProfiles(candidates, options.contactProfiles)
    const matchedIds = new Set(messages.map(message => message.id))
    const filteredCandidates = candidates.filter(message => !matchedIds.has(message.id))

    const outboundEchoCount = this.store.countMessages({
      source: 'imessage',
      status: 'outbound_echo',
      direction: 'outbound',
    })

    return {
      messages,
      scannedCount: scan.scannedCount,
      insertedCount: scan.insertedCount,
      filteredCount: filteredCandidates.length,
      candidateCount: inboundCandidates.length,
      filteredCandidates,
      outboundEchoCount,
      sentEchoCount: scan.sentEchoCount ?? 0,
      latestId: scan.latestCursor,
      extractedCount: scan.extractedCount ?? 0,
      backfilledCount: scan.backfilledCount ?? 0,
    }
  }

  markDraft(messageId: number, draft: string): void {
    this.store.markDraft(messageId, draft, 'ready')
  }

  markSeen(messageIds: number[]): void {
    this.store.markStatus(messageIds, 'seen')
  }

  markFailed(messageIds: number[]): void {
    this.store.markStatus(messageIds, 'failed')
  }

  recordSentMessage(input: { handle: string | null; text: string; ttlMinutes?: number }) {
    return this.store.recordSentMessage({
      source: 'imessage',
      handle: input.handle,
      text: input.text,
      ttlMinutes: input.ttlMinutes,
    })
  }

  expireSentRegistryEntry(id: number): void {
    this.store.expireSentRegistryEntry(id)
  }

  reconcileSentEchoes(): number {
    return this.store.reconcileSentEchoes('imessage')
  }

  sentRegistry(limit = 20) {
    this.store.reconcileSentEchoes('imessage')
    return this.store.listSentRegistry({ source: 'imessage', limit })
  }

  sentRegistryDebug(limit = 10) {
    this.store.reconcileSentEchoes('imessage')
    return this.store.sentRegistryDebug('imessage', limit)
  }

  debugStats(): { outboundEchoCount: number; outboundSentCount: number; pendingRegistryCount: number } {
    return {
      outboundEchoCount: this.store.countMessages({ source: 'imessage', status: 'outbound_echo', direction: 'outbound' }),
      outboundSentCount: this.store.countMessages({ source: 'imessage', status: 'sent', direction: 'outbound' }),
      pendingRegistryCount: this.store.listSentRegistry({ source: 'imessage', status: 'pending' }).length,
    }
  }
}

export type { RuntimeMessage }
