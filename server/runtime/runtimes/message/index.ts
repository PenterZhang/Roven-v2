import { IMessageScanner } from './imessageScanner.js'
import { MessageStore } from './store.js'
import type { MatchedRuntimeMessage, MessageContactProfile, MessageRuntimeStatus, MessageScanResult, RuntimeMessage } from './types.js'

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
    } else if (validProfiles.length === 1) {
      matched.push({ ...message, contactName: validProfiles[0].name.trim(), contactMatchReason: 'single_profile_fallback' })
    }
  }
  return matched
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

  scan(limit = 100): MessageScanResult {
    this.store.purgeInvalidExtractedTexts()
    this.store.reconcileSentEchoes('imessage')
    const cursor = this.store.getCursor('imessage')
    const sourceMessages = this.scanner.scanAfter(cursor, limit)
    const inserted = this.store.insertSourceMessages(sourceMessages)
    const reconciledEchoes = this.store.reconcileSentEchoes('imessage')
    const latestCursor = Math.max(cursor, inserted.latestCursor)
    this.store.setCursor('imessage', latestCursor)

    return {
      source: 'imessage',
      scannedCount: sourceMessages.length,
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
  } {
    const scan = this.scan(Math.max(20, options.limit ?? 20))
    const inboundCandidates = this.store.listMessages({
      source: 'imessage',
      status: 'new',
      direction: 'inbound',
      limit: options.limit ?? 20,
    })
    const selfCandidates = this.store.listMessages({
      source: 'imessage',
      status: 'outbound_echo',
      direction: 'outbound',
      limit: options.limit ?? 20,
    })
    const candidates = [...inboundCandidates, ...selfCandidates]
      .sort((a, b) => b.sourceRowId - a.sourceRowId)
      .slice(0, options.limit ?? 20)

    // 用 contactProfiles 匹配 contactName
    const hasProfiles = (options.contactProfiles ?? []).some(profile => normalizeContact(profile.name))
    const messages = hasProfiles
      ? filterByContactProfiles(candidates, options.contactProfiles)
      : candidates.map(message => ({
          ...message,
          contactName: message.handle ?? undefined,  // 无 profile 时用 handle 作为 contactName
          contactMatchReason: 'handle' as const,
        }))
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
      candidateCount: inboundCandidates.length + selfCandidates.length,
      filteredCandidates,
      outboundEchoCount,
      sentEchoCount: scan.sentEchoCount ?? 0,
      latestId: scan.latestCursor,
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
