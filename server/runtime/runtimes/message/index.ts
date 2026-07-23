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
      matched.push({ ...message, contactName })
    }
  }
  return matched
}

export class MessageRuntime {
  private readonly scanner = new IMessageScanner()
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
    sourceRecent: ReturnType<IMessageScanner['recentRaw']>
    mirrorRecent: RuntimeMessage[]
  } {
    this.store.purgeInvalidExtractedTexts()
    this.store.reconcileSentEchoes('imessage')
    return {
      cursor: this.store.getCursor('imessage'),
      sourceRecent: this.scanner.recentRaw(limit),
      mirrorRecent: this.store.listMessages({ source: 'imessage', limit }),
    }
  }

  poll(options: { limit?: number; contacts?: string[]; contactProfiles?: MessageContactProfile[] } = {}): {
    messages: MatchedRuntimeMessage[]
    scannedCount: number
    insertedCount: number
    filteredCount: number
    candidateCount: number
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
    const hasProfiles = (options.contactProfiles ?? []).some(profile => normalizeContact(profile.name))
    const profileMessages = filterByContactProfiles(candidates, options.contactProfiles)
    const outboundEchoCount = this.store.countMessages({
      source: 'imessage',
      status: 'outbound_echo',
      direction: 'outbound',
    })
    const messages = hasProfiles
      ? profileMessages
      : filterByContacts(candidates, options.contacts).map(message => ({
          ...message,
          contactName: message.handle ?? undefined,
        }))
    this.store.markStatus(messages.map(message => message.id), 'seen')
    return {
      messages,
      scannedCount: scan.scannedCount,
      insertedCount: scan.insertedCount,
      filteredCount: inboundCandidates.length + selfCandidates.length - messages.length,
      candidateCount: inboundCandidates.length + selfCandidates.length,
      outboundEchoCount,
      sentEchoCount: scan.sentEchoCount ?? 0,
      latestId: scan.latestCursor,
    }
  }

  markDraft(messageId: number, draft: string): void {
    this.store.markDraft(messageId, draft, 'ready')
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
}

export type { RuntimeMessage }
