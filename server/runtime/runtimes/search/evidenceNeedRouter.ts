import { stripUiMetadata } from './searchDecision.js'

export interface EvidenceNeedRouteInput {
  message: string
  hasProject?: boolean
  hasFiles?: boolean
  currentDate?: string
}

export type EvidenceNeedSource =
  | 'local_project'
  | 'local_files'
  | 'conversation'
  | 'general_knowledge'
  | 'external_current'
  | 'external_reference'
  | 'unknown'

export interface EvidenceNeedDecision {
  requiresWeb: boolean
  source: EvidenceNeedSource
  query: string | null
  confidence: number
  reason: string
}

export interface EvidenceNeedMessage {
  role: 'system' | 'user'
  content: string
}

export type EvidenceNeedLLMCall = (messages: EvidenceNeedMessage[]) => Promise<string>

const DEFAULT_DECISION: EvidenceNeedDecision = {
  requiresWeb: false,
  source: 'unknown',
  query: null,
  confidence: 0,
  reason: 'router returned no usable decision',
}

export function buildEvidenceNeedMessages(input: EvidenceNeedRouteInput): EvidenceNeedMessage[] {
  const payload = {
    message: stripUiMetadata(input.message),
    hasProject: Boolean(input.hasProject),
    hasFiles: Boolean(input.hasFiles),
    currentDate: input.currentDate ?? new Date().toISOString().slice(0, 10),
  }

  return [
    {
      role: 'system',
      content: [
        'You are an evidence need router. Do not answer the user.',
        'Decide whether the answer requires external web evidence.',
        'Use local project/files/conversation evidence when that is sufficient.',
        'Require web evidence only when the missing evidence is outside local context or time-sensitive/current.',
        'Questions about today, latest/recent/current public events, news, markets, weather, schedules, releases, or other live facts require web evidence unless local files already provide the answer.',
        'For broad current-event questions, create a concise search query that preserves the user intent and scope.',
        'When creating a query for broad news/current-event requests, include the current date and news scope, and avoid vague "what happened today" wording that can retrieve calendar or history-on-this-day pages.',
        'For international or global current-event requests, prefer a query like "international news top stories <currentDate>" in the user language or English.',
        'Output strict JSON only with keys: requiresWeb, source, query, confidence, reason.',
        'source must be one of: local_project, local_files, conversation, general_knowledge, external_current, external_reference, unknown.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: JSON.stringify(payload),
    },
  ]
}

function clampConfidence(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    // Some local models wrap JSON in prose or markdown; try the first object.
  }

  const match = trimmed.match(/\{[\s\S]*\}/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[0])
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch {
    return null
  }
  return null
}

function isEvidenceNeedSource(value: unknown): value is EvidenceNeedSource {
  return typeof value === 'string' && [
    'local_project',
    'local_files',
    'conversation',
    'general_knowledge',
    'external_current',
    'external_reference',
    'unknown',
  ].includes(value)
}

export function parseEvidenceNeedDecision(raw: string, fallbackQuery: string): EvidenceNeedDecision {
  const parsed = extractJsonObject(raw)
  if (!parsed) return { ...DEFAULT_DECISION, reason: 'router output was not valid JSON' }

  const requiresWeb = parsed.requiresWeb === true
  const source = isEvidenceNeedSource(parsed.source) ? parsed.source : 'unknown'
  const query = typeof parsed.query === 'string' && parsed.query.trim()
    ? parsed.query.trim()
    : requiresWeb
      ? fallbackQuery
      : null
  const reason = typeof parsed.reason === 'string' && parsed.reason.trim()
    ? parsed.reason.trim()
    : DEFAULT_DECISION.reason

  return {
    requiresWeb,
    source,
    query,
    confidence: clampConfidence(parsed.confidence),
    reason,
  }
}

export class EvidenceNeedRouter {
  constructor(private readonly callLLM: EvidenceNeedLLMCall) {}

  async route(input: EvidenceNeedRouteInput): Promise<EvidenceNeedDecision> {
    const query = stripUiMetadata(input.message)
    const raw = await this.callLLM(buildEvidenceNeedMessages(input))
    return parseEvidenceNeedDecision(raw, query)
  }
}
