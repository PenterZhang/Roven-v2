import { Router } from 'express'
import { CodeRuntime } from '../runtime/runtimes/code/index.js'
import { GitRuntime } from '../runtime/runtimes/git/index.js'
import { IntentClassifier } from '../runtime/actions/intentClassifier.js'
import { RenameEngine } from '../runtime/actions/renameEngine.js'
import { ToolExecutor, ContextBuilder, PromptBuilder } from '../runtime/planner/index.js'
import { detectProjectMetadata } from '../runtime/planner/metadataDetector.js'
import { DiffEngine, type DiffDiagnostic } from '../runtime/actions/diffEngine.js'
import { containsUnifiedDiff } from '../runtime/actions/diffDetection.js'
import { ReasoningProtocol } from '../runtime/planner/reasoningProtocol.js'
import { buildChatPromptRuntime } from '../runtime/planner/promptRuntime.js'
import { compileEvidenceRequirements, renderEvidenceRequirementPlan } from '../runtime/planner/evidenceRequirements.js'
import { IntentType } from '../runtime/actions/types.js'
import { renderWebSearchEvidence, TavilySearchRuntime } from '../runtime/runtimes/search/tavily.js'
import { EvidenceNeedRouter } from '../runtime/runtimes/search/evidenceNeedRouter.js'
import { decideStaticSearch, type SearchDecision } from '../runtime/runtimes/search/searchDecision.js'
import { WebEvidenceFilter } from '../runtime/runtimes/search/webEvidenceFilter.js'
import type { LLMCallFn, StreamingLLMCallFn, LLMMessage } from '../runtime/planner/reasoningProtocol.js'
const router = Router()

const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'

// ─── 非流式 LLM 调用（ReasoningProtocol 用）────────────────

async function callOllamaForProtocol(
  messages: LLMMessage[],
  model: string,
  host: string,
): Promise<string> {
  console.log(`[callOllamaForProtocol] model=${model}, host=${host}, messages=${messages.length}`)
  const response = await fetch(`${host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, stream: true }),
  })
  console.log(`[callOllamaForProtocol] response status: ${response.status}`)
  if (!response.ok) throw new Error(`Ollama 返回 ${response.status}`)

  // 流式收集完整输出
  const reader = response.body?.getReader()
  if (!reader) throw new Error('No reader')

  const decoder = new TextDecoder()
  let accumulated = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    const chunk = decoder.decode(value, { stream: true })
    for (const line of chunk.split('\n').filter(Boolean)) {
      try {
        const data = JSON.parse(line)
        if (data.message?.content) {
          accumulated += data.message.content
        }
      } catch { /* skip malformed lines */ }
    }
  }

  console.log(`[callOllamaForProtocol] accumulated ${accumulated.length} chars`)
  return accumulated
}

// ─── 流式 LLM 调用（ReasoningProtocol Streaming 用）──────────

/**
 * 流式调用 Ollama，通过回调逐 token 输出
 * 使用 callback 模式而非 async generator，避免微任务调度延迟
 */
async function streamOllamaWithCallback(
  messages: LLMMessage[],
  model: string,
  host: string,
  onToken: (token: string, type?: 'content' | 'thinking') => void,
  options?: { signal?: AbortSignal; temperature?: number; maxTokens?: number },
): Promise<void> {
  console.log(`[streamOllamaWithCallback] model=${model}, host=${host}`)
  const ollamaOptions: Record<string, unknown> = {}
  if (typeof options?.temperature === 'number') ollamaOptions.temperature = options.temperature
  if (typeof options?.maxTokens === 'number') ollamaOptions.num_predict = options.maxTokens
  const body: Record<string, unknown> = { model, messages, stream: true }
  if (Object.keys(ollamaOptions).length > 0) body.options = ollamaOptions
  const response = await fetch(`${host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: options?.signal,
  })

  if (!response.ok) throw new Error(`Ollama 返回 ${response.status}`)

  const reader = response.body?.getReader()
  if (!reader) throw new Error('No reader')

  const decoder = new TextDecoder()
  let buffer = ''
  let contentChunks = 0
  let promptEvalCount: number | undefined
  let evalCount: number | undefined
  let promptEvalDuration: number | undefined
  let evalDuration: number | undefined
  const startTime = Date.now()

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim()) continue
      try {
        const data = JSON.parse(line)
        const content = data.message?.content
        const thinking = data.message?.thinking

        if (data.done) {
          if (typeof data.prompt_eval_count === 'number') promptEvalCount = data.prompt_eval_count
          if (typeof data.eval_count === 'number') evalCount = data.eval_count
          if (typeof data.prompt_eval_duration === 'number') promptEvalDuration = data.prompt_eval_duration
          if (typeof data.eval_duration === 'number') evalDuration = data.eval_duration
        }

        if (content) {
          contentChunks++
          if (contentChunks === 1) {
            console.log(`[streamOllamaWithCallback] first token from Ollama at ${Date.now() - startTime}ms`)
          }
          onToken(content, 'content')
        }
        if (thinking) {
          onToken(thinking, 'thinking')
        }
      } catch { /* skip malformed lines */ }
    }
  }

  console.log(`[streamOllamaWithCallback] done, ${contentChunks} content chunks`)
  if (contentChunks === 0 && (evalCount ?? 0) > 0) {
    console.warn('[streamOllamaWithCallback] warning: model generated tokens but no content chunks; output may have been truncated during thinking')
  }
  console.log(`[streamOllamaWithCallback] token usage: prompt=${promptEvalCount ?? 'unavailable'}, generated=${evalCount ?? 'unavailable'}, total=${promptEvalCount !== undefined && evalCount !== undefined ? promptEvalCount + evalCount : 'unavailable'}`)
  if (promptEvalDuration !== undefined || evalDuration !== undefined) {
    console.log(`[streamOllamaWithCallback] timing: prompt=${promptEvalDuration !== undefined ? `${(promptEvalDuration / 1e9).toFixed(2)}s` : 'unavailable'}, generation=${evalDuration !== undefined ? `${(evalDuration / 1e9).toFixed(2)}s` : 'unavailable'}`)
  }
}

// 共享 Runtime 实例（与 runtime.ts 同一个）
let codeRuntime: CodeRuntime | null = null
let gitRuntime: GitRuntime | null = null
let intentClassifier: IntentClassifier | null = null
let toolExecutor: ToolExecutor | null = null
const searchRuntime = new TavilySearchRuntime()
const projectMetadataCache = new Map<string, string | null>()

function ensureChatStream(res: any) {
  if (res.headersSent) return
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()
}

function writeChatEvent(res: any, payload: Record<string, unknown>) {
  ensureChatStream(res)
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

async function resolveSearchDecision(input: {
  message: string
  mode?: 'off' | 'force' | 'auto'
  hasProject: boolean
  model: string
  ollamaHost?: string
}): Promise<SearchDecision> {
  const staticDecision = decideStaticSearch({ message: input.message, mode: input.mode })
  if (staticDecision.decision === 'search' || input.mode !== 'auto') {
    return staticDecision
  }

  try {
    const router = new EvidenceNeedRouter(async (routerMessages) => {
      return callOllamaForProtocol(routerMessages as LLMMessage[], input.model, input.ollamaHost || DEFAULT_OLLAMA_HOST)
    })
    const routed = await router.route({
      message: input.message,
      hasProject: input.hasProject,
      currentDate: new Date().toISOString().slice(0, 10),
    })

    process.stdout.write(`[EvidenceNeedRouter] requiresWeb=${routed.requiresWeb ? 'yes' : 'no'} source=${routed.source} confidence=${routed.confidence} query="${routed.query ?? ''}" reason="${routed.reason}"\n`)

    if (routed.requiresWeb) {
      return {
        decision: 'search',
        query: routed.query || staticDecision.query,
        reason: 'auto-evidence-router',
        confidence: routed.confidence,
      }
    }

    return {
      decision: 'skip',
      query: staticDecision.query,
      reason: 'not-needed',
      confidence: routed.confidence,
    }
  } catch (err: any) {
    process.stdout.write(`[EvidenceNeedRouter] failed: ${err?.message ?? 'unknown error'}\n`)
    return {
      decision: 'skip',
      query: staticDecision.query,
      reason: 'auto-router-failed',
      confidence: 0,
    }
  }
}

export function setCodeRuntime(rt: CodeRuntime) {
  codeRuntime = rt
  intentClassifier = new IntentClassifier(rt)
  toolExecutor = new ToolExecutor(rt, gitRuntime, null)
}

export function setGitRuntime(rt: GitRuntime) {
  gitRuntime = rt
  if (toolExecutor) {
    toolExecutor = new ToolExecutor(codeRuntime, rt, null)
  }
}

interface ChatMessage {
  role: 'user' | 'assistant' | 'system'
  content: string
}

interface DiffRejection {
  reason: 'parse-failed' | 'validation-failed' | 'detection-error'
  errors: string[]
  diagnostics?: DiffDiagnostic[]
}

interface DiffActionDetection {
  action?: Record<string, any>
  rejection?: DiffRejection
}

// ─── Ollama 流式调用 ─────────────────────────────────────

/**
 * 从 LLM 累积输出中检测 unified diff 并构建 action 元数据
 */
async function detectDiffAction(
  fullText: string,
  projectPath: string,
): Promise<DiffActionDetection> {
  const diffEngine = new DiffEngine(projectPath)
  const parsed = await diffEngine.parseUnifiedDiffWithDiagnostics(fullText)
  const patches = parsed.patches

  console.log(`[DiffAction] parsed ${patches.length} patch(es) from LLM output`)
  if (patches.length === 0) {
    return {
      rejection: {
        reason: 'parse-failed',
        errors: parsed.errors.length > 0
          ? parsed.errors
          : ['DiffEngine could not create any applicable patch from the model output'],
        diagnostics: parsed.diagnostics,
      },
    }
  }

  const guard = diffEngine.validatePatches(patches)
  if (!guard.ok) {
    console.warn(`[DiffAction] rejected unsafe patch: ${guard.errors.join('; ')}`)
    return { rejection: { reason: 'validation-failed', errors: guard.errors, diagnostics: guard.diagnostics } }
  }

  const summary = diffEngine.summarize(patches)
  return { action: {
    type: 'proposal',
    source: 'fix',
    planId: `fix-${Date.now()}`,
    risk: 'low',
    riskReasons: [],
    files: patches.map(p => p.filePath),
    diffs: patches.map(p => ({
      filePath: p.filePath,
      before: p.originalContent,
      after: p.modifiedContent,
      edits: p.edits,
    })),
    status: 'pending',
    summary: `${summary.totalFiles} 个文件，+${summary.totalAdditions} -${summary.totalDeletions}`,
  } }
}

function containsActionCandidate(text: string): boolean {
  return containsUnifiedDiff(text)
}

function applyDiffDetectionPayload(payload: Record<string, any>, detection: DiffActionDetection) {
  if (detection.action) payload.action = detection.action
  if (detection.rejection) payload.diffRejection = detection.rejection
}

export class WebCitationOutputFormatter {
  private pending = ''
  private stopped = false

  constructor(private readonly citationUrls: string[]) {}

  push(content: string): string {
    if (!content || this.stopped) return ''

    this.pending += content
    const sourceIndex = this.findSourceSectionIndex(this.pending)
    if (sourceIndex >= 0) {
      const output = this.pending.slice(0, sourceIndex)
      this.pending = ''
      this.stopped = true
      return this.linkCitations(output)
    }

    const keepChars = 64
    if (this.pending.length <= keepChars) return ''

    const output = this.pending.slice(0, -keepChars)
    this.pending = this.pending.slice(-keepChars)
    return this.linkCitations(output)
  }

  flush(): string {
    if (this.stopped) return ''

    const sourceIndex = this.findSourceSectionIndex(this.pending)
    const output = sourceIndex >= 0 ? this.pending.slice(0, sourceIndex) : this.pending
    this.pending = ''
    this.stopped = sourceIndex >= 0
    return this.linkCitations(output)
  }

  private findSourceSectionIndex(text: string): number {
    const match = text.match(/(?:^|\n)\s*(来源|参考来源|Sources?|References)\s*[:：]/i)
    return match?.index ?? -1
  }

  private linkCitations(text: string): string {
    return this.citationUrls.reduce((current, url, index) => {
      const label = `W${index + 1}`
      const markdownUrl = url.replace(/>/g, '%3E')
      return current.replace(new RegExp(`\\[${label}\\](?!\\()`, 'g'), `[${label}](<${markdownUrl}>)`)
    }, text)
  }
}

async function streamOllama(
  res: import('express').Response,
  enrichedMessages: ChatMessage[],
  model: string,
  host: string,
  abortController: AbortController,
  isClientDisconnected: () => boolean,
  projectPath?: string,
  citationUrls: string[] = [],
) {
  console.log('[Chat:Ollama] Requesting from:', `${host}/api/chat`)
  console.log('[Chat:Ollama] Model:', model)
  const response = await fetch(`${host}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: enrichedMessages,
      stream: true,
    }),
    signal: abortController.signal,
  })

  console.log('[Chat:Ollama] Response status:', response.status)

  if (!response.ok) {
    res.write(`data: ${JSON.stringify({ error: `Ollama 返回 ${response.status}` })}\n\n`)
    res.end()
    return
  }

  const reader = response.body?.getReader()
  if (!reader) {
    res.write(`data: ${JSON.stringify({ error: '无法读取响应流' })}\n\n`)
    res.end()
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let chunkCount = 0
  let accumulated = ''  // 累积 LLM 输出，用于 diff 检测
  const citationFormatter = citationUrls.length > 0 ? new WebCitationOutputFormatter(citationUrls) : null

  while (true) {
    if (isClientDisconnected()) {
      reader.cancel()
      break
    }

    const { done, value } = await reader.read()
    if (done) break

    chunkCount++
    buffer += decoder.decode(value, { stream: true })

    // Ollama 返回 NDJSON，按行分割
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (!line.trim()) continue

      try {
        const json = JSON.parse(line)

        if (json.error) {
          res.write(`data: ${JSON.stringify({ error: json.error })}\n\n`)
          res.end()
          return
        }

        const content = json.message?.content ?? ''
        const thinking = json.message?.thinking ?? ''
        const isDone = json.done ?? false
        let outgoingContent = citationFormatter ? citationFormatter.push(content) : content
        if (isDone && citationFormatter) {
          outgoingContent += citationFormatter.flush()
        }

        if (outgoingContent) accumulated += outgoingContent

        if (outgoingContent || thinking || isDone) {
          const payload: Record<string, any> = { content: outgoingContent, thinking, done: isDone }
          // 流结束时检测 unified diff
          if (isDone && projectPath && containsActionCandidate(accumulated)) {
            try {
              applyDiffDetectionPayload(payload, await detectDiffAction(accumulated, projectPath))
            } catch (e: any) {
              payload.diffRejection = { reason: 'detection-error', errors: [e?.message ?? 'Diff detection failed'] }
            }
          }
          res.write(`data: ${JSON.stringify(payload)}\n\n`)
        }

        if (isDone) {
          res.end()
          return
        }
      } catch {
        // 解析失败跳过
      }
    }
  }

  if (!isClientDisconnected()) {
    res.end()
  }
}

// ─── OpenAI-compatible 流式调用 ───────────────────────────

async function streamOpenAI(
  res: import('express').Response,
  enrichedMessages: ChatMessage[],
  model: string,
  baseUrl: string,
  apiKey: string,
  abortController: AbortController,
  isClientDisconnected: () => boolean,
  endpoint: string = '/chat/completions',
  projectPath?: string,
  citationUrls: string[] = [],
) {
  const normalizedBase = baseUrl.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '')
  const url = `${normalizedBase}${endpoint}`
  console.log('[Chat:OpenAI] Requesting from:', url)

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: enrichedMessages,
      stream: true,
    }),
    signal: abortController.signal,
  })

  console.log('[Chat:OpenAI] Response status:', response.status)

  if (!response.ok) {
    const errText = await response.text().catch(() => '')
    const errMsg = errText.slice(0, 300)
    res.write(`data: ${JSON.stringify({ error: `API 返回 ${response.status}: ${errMsg}` })}\n\n`)
    res.end()
    return
  }

  const reader = response.body?.getReader()
  if (!reader) {
    res.write(`data: ${JSON.stringify({ error: '无法读取响应流' })}\n\n`)
    res.end()
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let accumulated = ''  // 累积 LLM 输出，用于 diff 检测
  const citationFormatter = citationUrls.length > 0 ? new WebCitationOutputFormatter(citationUrls) : null

  while (true) {
    if (isClientDisconnected()) {
      reader.cancel()
      break
    }

    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })

    // OpenAI SSE 格式: data: {...}\n\n
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''

    for (const part of parts) {
      const line = part.trim()
      if (!line || !line.startsWith('data: ')) continue

      const payload = line.slice(6)

      // 流结束标记
      if (payload === '[DONE]') {
        const finalContent = citationFormatter ? citationFormatter.flush() : ''
        if (finalContent) accumulated += finalContent
        const donePayload: Record<string, any> = { content: finalContent || undefined, done: true }
        // 流结束时检测 unified diff
        if (projectPath && containsActionCandidate(accumulated)) {
          try {
            applyDiffDetectionPayload(donePayload, await detectDiffAction(accumulated, projectPath))
          } catch (e: any) {
            donePayload.diffRejection = { reason: 'detection-error', errors: [e?.message ?? 'Diff detection failed'] }
          }
        }
        res.write(`data: ${JSON.stringify(donePayload)}\n\n`)
        res.end()
        return
      }

      try {
        const json = JSON.parse(payload)

        // 提取 delta content
        const delta = json.choices?.[0]?.delta
        const content = delta?.content ?? ''
        const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? ''
        const finishReason = json.choices?.[0]?.finish_reason
        let outgoingContent = citationFormatter ? citationFormatter.push(content) : content
        if (finishReason === 'stop' && citationFormatter) {
          outgoingContent += citationFormatter.flush()
        }

        if (outgoingContent) accumulated += outgoingContent

        if (outgoingContent || reasoning || finishReason === 'stop') {
          const ssePayload: Record<string, any> = {
            content: outgoingContent || undefined,
            thinking: reasoning || undefined,
            done: finishReason === 'stop',
          }
          // 流结束时检测 unified diff
          if (finishReason === 'stop' && projectPath && containsActionCandidate(accumulated)) {
            try {
              applyDiffDetectionPayload(ssePayload, await detectDiffAction(accumulated, projectPath))
            } catch (e: any) {
              ssePayload.diffRejection = { reason: 'detection-error', errors: [e?.message ?? 'Diff detection failed'] }
            }
          }
          res.write(`data: ${JSON.stringify(ssePayload)}\n\n`)
        }

        if (finishReason === 'stop') {
          res.end()
          return
        }
      } catch {
        // 解析失败跳过
      }
    }
  }

  if (!isClientDisconnected()) {
    res.end()
  }
}

// ─── 主路由 ──────────────────────────────────────────────

/**
 * POST /
 * Body: { messages, model, provider?, ollamaHost?, baseUrl?, apiKey?, projectPath?, webSearchMode? }
 * Returns: SSE stream
 */
router.post('/', async (req, res) => {
  const { messages, model, provider, ollamaHost, baseUrl, apiKey, projectPath, endpoint, webSearchMode } = req.body as {
    messages: ChatMessage[]
    model: string
    provider?: 'ollama' | 'openai'
    ollamaHost?: string
    baseUrl?: string
    apiKey?: string
    projectPath?: string
    endpoint?: string
    webSearchMode?: 'off' | 'force' | 'auto'
  }

  if (!messages || !model) {
    res.status(400).json({ error: 'messages and model are required' })
    return
  }

  console.log(`[Chat] Received request: model=${model}, provider=${provider ?? 'ollama'}, ollamaHost=${ollamaHost ?? 'default'}`)

  // OpenAI 模式需要 baseUrl 和 apiKey
  if (provider === 'openai' && (!baseUrl || !apiKey)) {
    res.status(400).json({ error: 'openai provider requires baseUrl and apiKey' })
    return
  }

  // 如果有关联项目，查询 CodeRuntime 注入代码上下文
  let enrichedMessages = messages
  const lastUserMsg = messages.filter(m => m.role === 'user').pop()
  let webSearchPrompt: string | null = null
  let webSearchRequested = false
  let webCitationUrls: string[] = []

  // 自动恢复 CodeRuntime 索引（服务器重启后）
  if (projectPath && codeRuntime) {
    codeRuntime.setRootPath(projectPath)
    // 如果 setRootPath 后仍然是 idle，说明 DB 为空，需要触发索引
    if (codeRuntime.status !== 'ready') {
      process.stdout.write(`[Chat] CodeRuntime idle, triggering auto-index...\n`)
      try {
        await codeRuntime.index(projectPath)
        process.stdout.write(`[Chat] Auto-index complete: ${projectPath}\n`)
      } catch (err: any) {
        process.stdout.write(`[Chat] Auto-index failed: ${err.message}\n`)
      }
    }
  }
  if (projectPath && gitRuntime) {
    gitRuntime.setRootPath(projectPath)
  }

  process.stdout.write(`[Chat] projectPath: ${projectPath} | codeRuntime status: ${codeRuntime?.status}\n`)
  if (lastUserMsg) {
    if ((webSearchMode ?? 'off') === 'auto') {
      process.stdout.write(`[EvidenceNeedRouter] checking: mode=auto, project=${projectPath ? 'yes' : 'no'}\n`)
      writeChatEvent(res, { status: 'checking_sources', done: false })
    }

    const searchDecision = await resolveSearchDecision({
      message: lastUserMsg.content,
      mode: webSearchMode ?? 'off',
      hasProject: Boolean(projectPath),
      model,
      ollamaHost,
    })
    webSearchRequested = searchDecision.decision === 'search'
    process.stdout.write(`[SearchDecision] decision=${searchDecision.decision} mode=${webSearchMode ?? 'off'} reason=${searchDecision.reason} confidence=${searchDecision.confidence} project=${projectPath ? 'yes' : 'no'} query="${searchDecision.query}"\n`)

    if (webSearchRequested) {
      process.stdout.write(`[SearchDecision] search: mode=${webSearchMode ?? 'off'}, reason=${searchDecision.reason}, confidence=${searchDecision.confidence}, query="${searchDecision.query}"\n`)
      writeChatEvent(res, { status: 'searching', done: false })
      try {
        process.stdout.write(`[SearchRuntime] Tavily search start: query="${searchDecision.query}"\n`)
        const bundle = await searchRuntime.search(searchDecision.query, { maxResults: 5, searchDepth: 'basic' })
        const evidenceFilter = new WebEvidenceFilter(async (filterMessages) => {
          return callOllamaForProtocol(filterMessages as LLMMessage[], model, ollamaHost || DEFAULT_OLLAMA_HOST)
        })
        const filteredBundle = await evidenceFilter.filter(bundle)
        webCitationUrls = filteredBundle.results.map(result => result.url)
        webSearchPrompt = renderWebSearchEvidence(filteredBundle)
        process.stdout.write(`[SearchRuntime] Tavily results=${bundle.results.length}, primary=${filteredBundle.results.length}, related=${filteredBundle.relatedResults?.length ?? 0}, rejected=${filteredBundle.rejectedResults?.length ?? 0}, chars=${webSearchPrompt.length}\n`)
        process.stdout.write(`[WebEvidence] injected provider=${filteredBundle.provider}, query="${filteredBundle.query}", sourceIds=${filteredBundle.results.map(result => result.id).join(',') || 'none'}\n`)
      } catch (err: any) {
        process.stdout.write(`[SearchRuntime] failed: ${err?.message ?? 'unknown error'}\n`)
        writeChatEvent(res, { content: `联网搜索失败：${err?.message ?? '未知错误'}`, done: true })
        res.end()
        return
      }
    }
  }

  if (projectPath && !webSearchRequested) {
    process.stdout.write(`[RouteDecision] codePlanner=enabled reason=project-selected-and-web-search-skipped\n`)
    if (lastUserMsg) {
      const projectName = projectPath.split('/').pop() || projectPath
      let plannerPrompt: string | null = null

      const editContext = codeRuntime ? await codeRuntime.buildEditContext(lastUserMsg.content) : null
      if (editContext?.prompt) {
        process.stdout.write(`[Chat] code runtime edit context: files=${editContext.mentionedFiles.join(', ') || 'none'}, targets=${editContext.targets.length}, chars=${editContext.prompt.length}\n`)
      }

      // ─── Planner 管道：Intent → Tool → Context → Prompt ───
      if (intentClassifier && toolExecutor) {
        toolExecutor.setRootPath(projectPath)

        // ─── 优先检测 rename 意图：简单符号修改不走 LLM ───
        if (codeRuntime && intentClassifier) {
          try {
            const renameResult = await intentClassifier.classify(projectPath, lastUserMsg.content)
            // 简单 rename：符号唯一存在于索引中，置信度 >= 0.8
            // → 直接用 RenameEngine 生成 diff，不走 LLM
            if (
              renameResult.type === IntentType.Rename &&
              renameResult.symbolFile &&
              renameResult.symbolLine &&
              renameResult.confidence >= 0.8
            ) {
              console.log(`[Chat] Simple rename detected: ${renameResult.oldName} → ${renameResult.newName} (confidence=${renameResult.confidence}), skipping LLM`)
              const renameEngine = new RenameEngine(projectPath, codeRuntime)
              const plan = await renameEngine.rename(
                renameResult.symbolFile,
                renameResult.symbolLine,
                1,
                renameResult.newName!,
              )
              const diffs = plan.patches.map((patch) => {
                const snippet = DiffEngine.extractSnippet(patch, 10)
                return { filePath: patch.filePath, before: snippet.before, after: snippet.after, edits: patch.edits }
              })
              const summary = plan.patches.length === 1
                ? `修改 ${plan.patches[0].filePath}`
                : `${plan.patches.length} 个文件`
              res.setHeader('Content-Type', 'text/event-stream')
              res.setHeader('Cache-Control', 'no-cache')
              res.setHeader('Connection', 'keep-alive')
              res.flushHeaders()
              res.write(`data: ${JSON.stringify({ content: `已生成修改预览（来源：符号索引）：\n`, done: false })}\n\n`)
              res.write(`data: ${JSON.stringify({ content: '', done: true, action: {
                type: 'proposal',
                source: 'rename',
                planId: plan.id,
                oldName: renameResult.oldName,
                newName: renameResult.newName,
                risk: plan.risk,
                riskReasons: plan.impact.riskReasons,
                definitions: plan.impact.definitions,
                references: plan.impact.references,
                files: plan.patches.map(p => p.filePath),
                diffs,
                status: 'pending',
                summary: `${summary}，+${plan.impact.referenceCount - plan.impact.definitions} 处引用`,
              } })}\n\n`)
              res.end()
              return
            }
            // 歧义 rename：多个同名符号 → 返回候选列表
            if (renameResult.type === IntentType.Ambiguous && renameResult.ambiguousSymbols) {
              console.log(`[Chat] Ambiguous rename: ${renameResult.oldName} → ${renameResult.newName}, ${renameResult.ambiguousSymbols.length} candidates`)
              res.setHeader('Content-Type', 'text/event-stream')
              res.setHeader('Cache-Control', 'no-cache')
              res.setHeader('Connection', 'keep-alive')
              res.flushHeaders()
              const candidates = renameResult.ambiguousSymbols.map(s => ({ name: s.name, file: s.file, line: s.line, kind: s.kind }))
              res.write(`data: ${JSON.stringify({ content: `找到 ${candidates.length} 个同名符号 "${renameResult.oldName}"，请选择要修改的具体位置：\n\n${candidates.map((c, i) => `${i + 1}. ${c.file}:${c.line} (${c.kind})`).join('\n')}\n`, done: false })}\n\n`)
              res.write(`data: ${JSON.stringify({ content: '', done: true, action: {
                type: 'ambiguous',
                oldName: renameResult.oldName,
                newName: renameResult.newName,
                candidates,
              } })}\n\n`)
              res.end()
              return
            }
          } catch (renameErr: any) {
            console.log(`[Chat] Rename detection failed (falling through to LLM): ${renameErr.message}`)
          }
        }

        try {
          const t0 = Date.now()
          const intentResult = await intentClassifier.classifyQuery(lastUserMsg.content)
          const t1 = Date.now()
          process.stdout.write(`[Planner] intent=${intentResult.intent} confidence=${intentResult.confidence} entity=${intentResult.entity?.name ?? 'none'} (${t1 - t0}ms)\n`)

          if (intentResult.entity && intentResult.confidence >= 0.7) {
            if (intentResult.intent === 'investigate') {
              // ─── investigate：Question Planner → 信息分层证据 → LLM ──
              const questionPlan = intentResult.questionPlan
              const entities = intentResult.entities || [intentResult.entity]
              const requirementPlan = compileEvidenceRequirements(questionPlan, entities)
              const allKnowledge: any[] = []
              const tracedEntityNames = new Set<string>()
              const reasoningEntities = [...entities]

              if (questionPlan) {
                process.stdout.write(`[Planner] core question: ${questionPlan.coreQuestion}\n`)
                process.stdout.write(`[Planner] information layers: ${questionPlan.informationLayers.map(layer => layer.title).join(', ')}\n`)
              }
              process.stdout.write(`[Planner] explicit entities to trace: ${entities.map(e => `${e.name}(${e.type})`).join(', ')}\n`)
              process.stdout.write(`[EvidenceRequirement] slots=${renderEvidenceRequirementPlan(requirementPlan)}\n`)
              for (const entity of entities) {
                if (entity.type === 'semantic-entity' || entity.type === 'ui-label' || entity.type === 'unknown') {
                  process.stdout.write(`[Planner]   ~ ${entity.name} is ${entity.type}; kept as semantic context, not traced as code symbol\n`)
                  continue
                }
                tracedEntityNames.add(entity.name)
                const traceResult = await toolExecutor.trace(entity)
                if (traceResult.success && traceResult.data) {
                  const traceData = traceResult.data
                  // shape guard: 只有 VariableKnowledge（有 definition 字段）才能进 multiKnowledge
                  // trace fallback 到 lookup 返回的是 LookupSymbolResult，结构不同
	                  if (traceData && typeof traceData === 'object' && 'definition' in traceData && (traceData as { definition?: unknown }).definition) {
	                    allKnowledge.push(traceData)
	                    process.stdout.write(`[Planner]   ✓ ${entity.name} traced OK (VariableKnowledge)\n`)
	                  } else {
	                    process.stdout.write(`[Planner]   ~ ${entity.name} trace returned lookup result (skipped)\n`)
	                  }
                } else {
                  process.stdout.write(`[Planner]   ✗ ${entity.name} trace failed\n`)
                }
              }

              if (codeRuntime && allKnowledge.length > 0) {
                const filled = codeRuntime.fillInvestigationRequirements(requirementPlan, allKnowledge)
                if (filled.notes.length > 0) {
                  process.stdout.write(`[CodeRuntime] filled evidence slots: ${filled.notes.map(note => `${note.slot}->${note.entity}`).join(', ')}\n`)
                }

                for (const entity of filled.entities) {
                  if (tracedEntityNames.has(entity.name)) continue
                  tracedEntityNames.add(entity.name)
                  reasoningEntities.push(entity)

                  const traceResult = await toolExecutor.trace(entity)
                  if (traceResult.success && traceResult.data) {
                    const traceData = traceResult.data
                    if (traceData && typeof traceData === 'object' && 'definition' in traceData && (traceData as { definition?: unknown }).definition) {
                      allKnowledge.push(traceData)
                      process.stdout.write(`[CodeRuntime]   ✓ ${entity.name} traced from evidence slot (VariableKnowledge)\n`)
                    } else {
                      process.stdout.write(`[CodeRuntime]   ~ ${entity.name} slot trace returned lookup result (skipped)\n`)
                    }
                  } else {
                    process.stdout.write(`[CodeRuntime]   ✗ ${entity.name} slot trace failed\n`)
                  }
                }
              }

              const t2 = Date.now()
              process.stdout.write(`[Planner] trace done: ${allKnowledge.length}/${reasoningEntities.length} entities (${t2 - t1}ms)\n`)

              if (allKnowledge.length > 0) {
                const ctxBuilder = new ContextBuilder()
                const context = ctxBuilder.addVariableKnowledge(allKnowledge).build()

                if (!projectMetadataCache.has(projectPath)) {
                  projectMetadataCache.set(projectPath, detectProjectMetadata(projectPath))
                }
                const metadata = projectMetadataCache.get(projectPath) ?? null

                // 设置 SSE 响应头（立即开始流式推送）
                res.setHeader('Content-Type', 'text/event-stream')
                res.setHeader('Cache-Control', 'no-cache')
                res.setHeader('Connection', 'keep-alive')
                res.flushHeaders()

                // 构建流式 LLM 调用函数（callback 模式）
                const host = ollamaHost || DEFAULT_OLLAMA_HOST
                const streamingCall: StreamingLLMCallFn = async (messages, onToken, options) => {
                  await streamOllamaWithCallback(messages, model, host, onToken, options)
                }

                // 构建非流式 LLM 调用函数（fallback）
                const llmCall: LLMCallFn = async (messages) => {
                  return callOllamaForProtocol(messages, model, host)
                }

                // 跑流式 Reasoning Protocol（1 次 LLM 调用）
                const abortController = new AbortController()
                const protocol = new ReasoningProtocol(llmCall, streamingCall)

                let accumulated = ''  // 累积完整输出，用于 diff 检测
                let firstTokenTime = 0

                // 获取模板实体名和 Symbol Map
                const templateEntityNames = reasoningEntities.map(e => e.name)
                const symbolMapEntries = codeRuntime ? allKnowledge.map(k => ({
                  name: k.name,
                  file: k.definition.file,
                  line: k.definition.line,
                  kind: k.kind || 'variable',
                })) : []

                const reasoningResult = await protocol.runStreaming(
                  context,
                  metadata,
                  (chunk) => {
                    if (!firstTokenTime && (chunk.content || chunk.thinking)) {
                      firstTokenTime = Date.now()
                      process.stdout.write(`[ReasoningProtocol] first token at ${firstTokenTime - t2}ms\n`)
                    }
                    accumulated += chunk.content
                    // 每个 token 立即推送给前端（content + thinking）
                    const payload: Record<string, any> = {}
                    if (chunk.content) payload.content = chunk.content
                    if (chunk.thinking) payload.thinking = chunk.thinking
                    if (Object.keys(payload).length > 0) {
                      res.write(`data: ${JSON.stringify(payload)}\n\n`)
                    }
                  },
                  abortController,
                  lastUserMsg.content,
                  templateEntityNames,
                  symbolMapEntries,
                  questionPlan,
                )

                const t3 = Date.now()
                process.stdout.write(`[ReasoningProtocol] streaming done (${t3 - t2}ms), firstToken=${firstTokenTime - t2}ms, ${accumulated.length} chars, rejected=${reasoningResult.rejected}\n`)

                // rejected → 发送错误信息，不发 diff action
                if (reasoningResult.rejected) {
                  const reason = reasoningResult.reason || '证据不足，无法分析'
                  res.write(`data: ${JSON.stringify({ content: `\n\n⚠️ ${reason}，请尝试提供更多信息或具体文件路径。`, done: true })}\n\n`)
                  res.end()
                  return
                }

                // 流结束，检测 diff action
                let action: any = undefined
                let diffRejection: DiffRejection | undefined
                if (!reasoningResult.rejected && containsActionCandidate(accumulated)) {
                  try {
                    const detection = await detectDiffAction(accumulated, projectPath!)
                    action = detection.action
                    diffRejection = detection.rejection
                  } catch (e: any) {
                    console.error('[ReasoningProtocol] diff parse failed:', e)
                    diffRejection = { reason: 'detection-error', errors: [e?.message ?? 'Diff detection failed'] }
                  }
                }

                // 发送最终 SSE 事件（done + action）
                res.write(`data: ${JSON.stringify({ content: '', done: true, action, diffRejection })}\n\n`)
                res.end()
                return // 跳过正常流式流程
              }
            } else if (intentResult.intent === 'lookup') {
              // ─── lookup：符号查找 ──────────────────────
              const toolResult = await toolExecutor.lookup(intentResult.entity)
              const t2 = Date.now()
              process.stdout.write(`[Planner] lookup done (${t2 - t1}ms)\n`)

              // 构建结构化 Context
              const ctxBuilder = new ContextBuilder()
              ctxBuilder.addResult(toolResult)
              const context = ctxBuilder.build()

              // 项目元数据（P3，带缓存）
              if (!projectMetadataCache.has(projectPath)) {
                projectMetadataCache.set(projectPath, detectProjectMetadata(projectPath))
              }
              const metadata = projectMetadataCache.get(projectPath) ?? null

              // Context → Markdown
              const contextMarkdown = PromptBuilder.build(context, metadata, undefined, 'lookup')
              const t3 = Date.now()
              process.stdout.write(`[Planner] prompt built (${t3 - t2}ms), total pipeline: ${t3 - t0}ms\n`)
              if (contextMarkdown) {
                plannerPrompt = contextMarkdown
              }

              // 不注入文件全文 — Symbol Card 已经包含符号定义和代码片段
            }
          }
        } catch (plannerErr: any) {
          process.stdout.write(`[Planner] error: ${plannerErr.message}\n`)
        }
      }

      const promptRuntime = buildChatPromptRuntime({
        projectName,
        projectPath,
        editContextPrompt: editContext?.prompt,
        plannerPrompt,
        includeDiffOutput: Boolean(editContext && editContext.targets.length > 0),
      })
      process.stdout.write(`[PromptRuntime] skills=${promptRuntime.selectedSkills.join(', ')}, chars=${promptRuntime.content.length}\n`)

      enrichedMessages = [
        ...messages.slice(0, -1),
        { role: 'system' as const, content: promptRuntime.content },
        lastUserMsg,
      ]
    }
  } else if (projectPath && webSearchRequested) {
    process.stdout.write(`[RouteDecision] codePlanner=skipped reason=web-search-selected\n`)
  } else {
    process.stdout.write(`[RouteDecision] codePlanner=skipped reason=no-project\n`)
  }

  if (lastUserMsg && webSearchPrompt) {
    enrichedMessages = [
      ...enrichedMessages.slice(0, -1),
      { role: 'system' as const, content: webSearchPrompt },
      lastUserMsg,
    ]
  }

  // 设置 SSE 响应头
  ensureChatStream(res)
  writeChatEvent(res, { status: 'waiting_model', done: false })

  // 调试：记录发送给 Ollama 的消息长度
  const totalChars = enrichedMessages.reduce((sum, m) => sum + (m.content?.length || 0), 0)
  console.log(`[Chat] Sending to LLM: ${enrichedMessages.length} messages, ${totalChars} chars total`)
  console.log(`[Chat] System prompt length: ${enrichedMessages.find(m => m.role === 'system')?.content?.length || 0} chars`)
  console.log(`[Chat] History length: ${messages.length - 1} messages`)

  const abortController = new AbortController()

  let clientDisconnected = false
  const onClose = () => {
    if (!req.socket.destroyed) return
    clientDisconnected = true
    abortController.abort()
  }
  res.on('close', onClose)

  const isClientDisconnected = () => clientDisconnected

  try {
    if (provider === 'openai') {
      await streamOpenAI(res, enrichedMessages, model, baseUrl!, apiKey!, abortController, isClientDisconnected, endpoint || '/chat/completions', projectPath, webCitationUrls)
    } else {
      const host = ollamaHost || DEFAULT_OLLAMA_HOST
      await streamOllama(res, enrichedMessages, model, host, abortController, isClientDisconnected, projectPath, webCitationUrls)
    }
  } catch (err: any) {
    if (clientDisconnected || err.name === 'AbortError') return

    const providerLabel = provider === 'openai' ? 'OpenAI API' : 'Ollama'
    const msg =
      err?.code === 'ECONNREFUSED'
        ? `无法连接到 ${providerLabel} 服务`
        : err?.message ?? '未知错误'

    res.write(`data: ${JSON.stringify({ error: msg })}\n\n`)
    res.end()
  }
})

// ─── 图片/视频生成 ─────────────────────────────────────────

/**
 * POST /api/generate
 * Body: { type?, prompt, model, baseUrl, apiKey, endpoint, n?, size?, ...extra }
 * type: 'images' | 'videos' (default: 'images')
 *
 * 图片生成：同步返回 URL
 * 视频生成：异步轮询，等到 completed 后返回视频 URL
 */
router.post('/generate', async (req, res) => {
  const { type, prompt, model, baseUrl, apiKey, endpoint, n, size, ratio, ...extra } = req.body as {
    type?: string
    prompt?: string
    model?: string
    baseUrl?: string
    apiKey?: string
    endpoint?: string
    n?: number
    size?: string
    ratio?: string
    [key: string]: any
  }

  if (!prompt || !baseUrl || !apiKey || !endpoint) {
    res.status(400).json({ success: false, error: 'prompt, baseUrl, apiKey, endpoint are required' })
    return
  }

  const normalizedBase = baseUrl.replace(/\/chat\/completions\/?$/i, '').replace(/\/+$/, '')
  const url = `${normalizedBase}${endpoint}`
  console.log(`[Generate] POST ${url} | type: ${type || 'images'} | model: ${model} | prompt: ${prompt.slice(0, 50)}...`)

  try {
    // Agnes 图片使用档位式 size：1K/2K/3K/4K
    const sizeMap: Record<string, string> = {
      '1080p': '1K',
      '2k': '2K',
      '4k': '4K',
    }
    // 视频使用真实像素尺寸（Agnes 必填）
    const videoSizeMap: Record<string, { width: number; height: number }> = {
      '1080p': { width: 1920, height: 1080 },
      '2k': { width: 2048, height: 1080 },
      '4k': { width: 3840, height: 2160 },
    }
    const body: Record<string, any> = { prompt, ...extra }
    if (model) body.model = model
    if (n) body.n = n
    // 视频：传真实像素；图片：传档位式 size
    if (type === 'videos' && size) {
      const dims = videoSizeMap[size]
      if (dims) { body.width = dims.width; body.height = dims.height }
    } else if (size) {
      body.size = sizeMap[size] || size
    }
    if (ratio) body.ratio = ratio
    // 视频参数：camelCase → snake_case
    if (body.numFrames) { body.num_frames = body.numFrames; delete body.numFrames }
    if (body.frameRate) { body.frame_rate = body.frameRate; delete body.frameRate }

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(300000), // 5 分钟（视频创建 API 响应很慢）
    })

    if (!response.ok) {
      const errText = await response.text().catch(() => '')
      console.error(`[Generate] Error ${response.status}: ${errText.slice(0, 300)}`)
      res.json({ success: false, error: `API 返回 ${response.status}: ${errText.slice(0, 200)}` })
      return
    }

    const data = await response.json() as any

    // ── 视频生成：异步轮询 ──
    if (type === 'videos' && data.video_id) {
      console.log(`[Generate] Video task created: ${data.video_id}, polling...`)
      const videoId = data.video_id
      const pollUrl = `${normalizedBase.replace(/\/v1$/, '')}/agnesapi?video_id=${videoId}`
      const maxPolls = 60 // 最多轮询 60 次 × 10 秒 = 10 分钟
      const pollInterval = 10000

      for (let i = 0; i < maxPolls; i++) {
        await new Promise(r => setTimeout(r, pollInterval))

        const pollResp = await fetch(pollUrl, {
          headers: { 'Authorization': `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(30000),
        })

        if (!pollResp.ok) {
          console.error(`[Generate] Poll failed: ${pollResp.status}`)
          continue
        }

        const pollData = await pollResp.json() as any
        const status = pollData.status
        const progress = pollData.progress ?? 0
        console.log(`[Generate] Poll ${i + 1}: status=${status}, progress=${progress}%`)

        if (status === 'completed') {
          const videoUrl = pollData.url
          if (videoUrl) {
            console.log(`[Generate] Video completed: ${videoUrl}`)
            res.json({ success: true, data: [{ url: videoUrl }] })
            return
          }
          res.json({ success: false, error: '视频生成完成但未返回 URL' })
          return
        }

        if (status === 'failed') {
          const errMsg = pollData.error?.message || '视频生成失败'
          console.error(`[Generate] Video failed: ${errMsg}`)
          res.json({ success: false, error: errMsg })
          return
        }
        // queued / in_progress → 继续轮询
      }

      res.json({ success: false, error: '视频生成超时（10分钟）' })
      return
    }

    // ── 图片生成：同步返回 ──
    const results = data.data || data.results || [data]
    console.log(`[Generate] Success: ${results.length} result(s)`)
    res.json({ success: true, data: results })
  } catch (err: any) {
    const msg = err.name === 'TimeoutError' ? '生成超时' : err.message ?? '未知错误'
    console.error('[Generate] Failed:', msg)
    res.json({ success: false, error: msg })
  }
})

export default router
