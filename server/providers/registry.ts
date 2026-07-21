/**
 * Provider Schema Registry
 *
 * Maps provider keys to their ChatSchema / ImageGenSchema / VideoGenSchema implementations.
 * Also provides a unified stream() function that abstracts away vendor differences.
 */
import type {
  ChatSchema,
  ImageGenSchema,
  VideoGenSchema,
  NormalizedMessage,
  ChatOptions,
  ImageGenOptions,
  VideoGenOptions,
} from './schemas.js'
import { normalizeContent, normalizeImagePart } from './normalizer.js'
import { containsUnifiedDiff } from '../runtime/actions/diffDetection.js'

// ─── OpenAI-compatible Chat Schema ─────────────────────────────────

const OpenAIChatSchema: ChatSchema = {
  key: 'openai',
  supportsMultimodal: true,

  buildRequest(messages: NormalizedMessage[], model: string, options?: ChatOptions): Record<string, any> {
    const body: Record<string, any> = {
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content, // Already in OpenAI-compatible format
      })),
      stream: options?.stream ?? true,
    }
    if (options?.temperature !== undefined) body.temperature = options.temperature
    if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens
    return body
  },

  parseContent(json: Record<string, any>): string {
    return json.choices?.[0]?.delta?.content ?? ''
  },

  parseThinking(json: Record<string, any>): string | null {
    const delta = json.choices?.[0]?.delta
    return delta?.reasoning ?? delta?.reasoning_content ?? null
  },
}

// ─── Claude Chat Schema ─────────────────────────────────────────────

const ClaudeChatSchema: ChatSchema = {
  key: 'claude',
  supportsMultimodal: true,

  buildRequest(messages: NormalizedMessage[], model: string, options?: ChatOptions): Record<string, any> {
    const claudeMessages = messages.map((m) => ({
      role: m.role === 'system' ? 'assistant' : m.role,
      content: normalizeClaudeContent(m.content),
    }))

    // System message goes to top-level `system` field
    const systemMsg = messages.find((m) => m.role === 'system')
    const body: Record<string, any> = {
      model,
      messages: claudeMessages,
      stream: options?.stream ?? true,
      max_tokens: options?.maxTokens ?? 4096,
    }
    if (systemMsg && typeof systemMsg.content === 'string') {
      body.system = systemMsg.content
    }
    if (options?.temperature !== undefined) body.temperature = options.temperature
    return body
  },

  parseSSE(stream: ReadableStream<Uint8Array>, onToken: (text: string, type?: 'content' | 'thinking') => void, onDone?: () => void): Promise<void> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    return new Promise(async (resolve) => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const payload = line.slice(6)
          if (payload === '[DONE]') {
            onDone?.()
            continue
          }
          try {
            const json = JSON.parse(payload)
            const type = json.type

            if (type === 'content_block_delta') {
              const text = json.delta?.text
              if (text) onToken(text, 'content')
            } else if (type === 'message_stop') {
              onDone?.()
            } else if (type === 'ping') {
              // ignore
            }
          } catch {
            // skip malformed
          }
        }
      }
      resolve()
    })
  },

  parseThinking(json: Record<string, any>): string | null {
    if (json.type === 'thinking') {
      return json.thinking ?? null
    }
    return null
  },
}

function normalizeClaudeContent(
  content: string | NormalizedMessage['content'],
): Array<{ type: string; text?: string; source?: { type: string; media_type: string; data: string } }> {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }]
  }
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }]

  return content.map((part) => {
    if (part.type === 'text') {
      return { type: 'text', text: part.text }
    }
    if (part.type === 'image') {
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: part.media_type,
          data: part.data,
        },
      }
    }
    if (part.type === 'image_url') {
      // Claude needs base64, not URL — caller should convert
      const img = normalizeImagePart(part.url)
      return {
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mediaType,
          data: img.base64Data,
        },
      }
    }
    return { type: 'text', text: '' }
  })
}

// ─── Gemini Chat Schema ─────────────────────────────────────────────

const GeminiChatSchema: ChatSchema = {
  key: 'gemini',
  supportsMultimodal: true,

  buildRequest(messages: NormalizedMessage[], model: string, options?: ChatOptions): Record<string, any> {
    // Gemini only supports user/assistant roles
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: normalizeGeminiParts(m.content),
      }))

    const systemMsg = messages.find((m) => m.role === 'system')
    const body: Record<string, any> = {
      contents,
      generationConfig: {
        temperature: options?.temperature ?? 0.7,
        maxOutputTokens: options?.maxTokens ?? 4096,
      },
      stream: options?.stream ?? true,
    }
    if (systemMsg && typeof systemMsg.content === 'string') {
      body.systemInstruction = { parts: [{ text: systemMsg.content }] }
    }
    return body
  },

  parseSSE(stream: ReadableStream<Uint8Array>, onToken: (text: string, type?: 'content' | 'thinking') => void, onDone?: () => void): Promise<void> {
    const reader = stream.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    return new Promise(async (resolve) => {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue
          const payload = line.slice(6)
          if (!payload.trim()) continue
          try {
            const json = JSON.parse(payload)
            const candidates = json.candidates
            if (candidates?.[0]?.content?.parts?.[0]?.text) {
              onToken(candidates[0].content.parts[0].text, 'content')
            }
            if (candidates?.[0]?.finishReason === 'STOP') {
              onDone?.()
            }
          } catch {
            // skip
          }
        }
      }
      resolve()
    })
  },
}

function normalizeGeminiParts(
  content: string | NormalizedMessage['content'],
): Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> {
  if (typeof content === 'string') {
    return [{ text: content }]
  }
  if (!Array.isArray(content)) return [{ text: '' }]

  const parts: Array<{ text?: string; inline_data?: { mime_type: string; data: string } }> = []
  for (const part of content) {
    if (part.type === 'text') {
      parts.push({ text: part.text })
    } else if (part.type === 'image') {
      parts.push({
        inline_data: {
          mime_type: part.media_type,
          data: part.data,
        },
      })
    } else if (part.type === 'image_url') {
      // Gemini supports URL via file_data or inline base64 via inline_data
      const img = normalizeImagePart(part.url)
      if (img.publicUrl) {
        parts.push({ inline_data: { mime_type: 'image/jpeg', data: '' } })
        // For public URLs, Gemini needs a different approach — caller should download first
        // For simplicity, treat as inline base64
      }
      parts.push({
        inline_data: {
          mime_type: img.mediaType,
          data: img.base64Data,
        },
      })
    }
  }
  return parts.length > 0 ? parts : [{ text: '' }]
}

// ─── Agnes Chat Schema ──────────────────────────────────────────────

const AgnesChatSchema: ChatSchema = {
  key: 'agnes',
  supportsMultimodal: true,

  buildRequest(messages: NormalizedMessage[], model: string, options?: ChatOptions): Record<string, any> {
    const body: Record<string, any> = {
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: m.content, // Agnes uses the same format as OpenAI for messages
      })),
      stream: options?.stream ?? true,
    }
    if (options?.temperature !== undefined) body.temperature = options.temperature
    if (options?.maxTokens !== undefined) body.max_tokens = options.maxTokens

    // Thinking mode
    if (options?.thinking) {
      body.thinking = options.thinking
    }
    return body
  },

  parseContent(json: Record<string, any>): string {
    return json.choices?.[0]?.delta?.content ?? ''
  },

  parseThinking(json: Record<string, any>): string | null {
    // Agnes uses chat_template_kwargs for thinking in the request,
    // but response thinking is in a 'reasoning' field
    return json.choices?.[0]?.delta?.reasoning ?? null
  },
}

// ─── Ollama Chat Schema (passthrough) ───────────────────────────────

const OllamaChatSchema: ChatSchema = {
  key: 'ollama',
  supportsMultimodal: false,

  buildRequest(messages: NormalizedMessage[], model: string, options?: ChatOptions): Record<string, any> {
    return {
      model,
      messages: messages.map((m) => ({
        role: m.role,
        content: typeof m.content === 'string' ? m.content : m.content.map((p: any) => p.text).join(' '),
      })),
      stream: options?.stream ?? true,
    }
  },
}

// ─── Image Generation Schemas ───────────────────────────────────────

const OpenAIImageGenSchema: ImageGenSchema = {
  buildRequest(prompt: string, model: string, options?: ImageGenOptions): Record<string, any> {
    return {
      model,
      prompt,
      n: options?.n ?? 1,
      size: options?.size || '1024x1024',
      response_format: options?.responseFormat,
    }
  },

  parseResponse(data: Record<string, any>): Array<{ url?: string; b64_json?: string }> {
    const results = data.data || data.results || []
    return results.map((r: any) => ({ url: r.url, b64_json: r.b64_json }))
  },
}

const AgnesImageGenSchema: ImageGenSchema = {
  buildRequest(prompt: string, model: string, options?: ImageGenOptions): Record<string, any> {
    const body: Record<string, any> = {
      model,
      prompt,
      // Agnes 使用档位式 size：1K/2K/3K/4K，配合 ratio 指定宽高比
      size: options?.size || '1K',
    }
    // ratio 必须配合档位式 size 使用
    if (options?.ratio) {
      body.ratio = options.ratio
    }
    // Agnes requires response_format inside extra_body, NOT at top level
    if (options?.responseFormat) {
      body.extra_body = { response_format: options.responseFormat }
    }
    if (options?.n) {
      body.n = options.n
    }
    return body
  },

  parseResponse(data: Record<string, any>): Array<{ url?: string; b64_json?: string }> {
    const results = data.data || data.results || []
    return results.map((r: any) => ({ url: r.url, b64_json: r.b64_json }))
  },
}

// ─── Video Generation Schemas ───────────────────────────────────────

const AgnesVideoGenSchema: VideoGenSchema = {
  buildCreateRequest(prompt: string, model: string, options?: VideoGenOptions): Record<string, any> {
    const body: Record<string, any> = {
      model,
      prompt,
    }
    if (options?.image) {
      body.image = options.image
    }
    if (options?.height) body.height = options.height
    if (options?.width) body.width = options.width
    if (options?.numFrames) body.num_frames = options.numFrames
    if (options?.frameRate) body.frame_rate = options.frameRate
    if (options?.mode) {
      body.extra_body = { mode: options.mode }
    }
    if (options?.images && Array.isArray(options.images)) {
      body.extra_body = body.extra_body || {}
      body.extra_body.image = options.images
    }
    return body
  },

  parseCreateResponse(data: Record<string, any>): { videoId: string; status: string } {
    return {
      videoId: data.video_id || data.task_id || data.id || '',
      status: data.status || 'queued',
    }
  },

  buildPollUrl(videoId: string): string {
    return `/agnesapi?video_id=${encodeURIComponent(videoId)}`
  },

  parsePollResponse(data: Record<string, any>): { status: string; url?: string; error?: string } {
    return {
      status: data.status || 'unknown',
      url: extractVideoUrl(data),
      error: data.error?.message || data.error,
    }
  },
}

function extractVideoUrl(data: Record<string, any>): string | undefined {
  const direct = [
    data.url,
    data.video_url,
    data.output_url,
    data.download_url,
    data.file_url,
    data.remixed_from_video_id,
    data.video?.url,
    data.result?.url,
    data.output?.url,
    data.data?.url,
  ].find((v) => typeof v === 'string' && /^https?:\/\//i.test(v))
  if (direct) return direct

  const arrays = [data.urls, data.videos, data.results, data.outputs, data.data]
  for (const arr of arrays) {
    if (!Array.isArray(arr)) continue
    for (const item of arr) {
      if (typeof item === 'string' && /^https?:\/\//i.test(item)) return item
      if (item && typeof item === 'object') {
        const nested = extractVideoUrl(item)
        if (nested) return nested
      }
    }
  }
  return undefined
}

// ─── Registry ───────────────────────────────────────────────────────

export interface ProviderSchemas {
  chat: ChatSchema
  images?: ImageGenSchema
  videos?: VideoGenSchema
}

export const PROVIDER_SCHEMAS: Record<string, ProviderSchemas> = {
  openai: {
    chat: OpenAIChatSchema,
    images: OpenAIImageGenSchema,
  },
  claude: {
    chat: ClaudeChatSchema,
  },
  gemini: {
    chat: GeminiChatSchema,
  },
  agnes: {
    chat: AgnesChatSchema,
    images: AgnesImageGenSchema,
    videos: AgnesVideoGenSchema,
  },
  ollama: {
    chat: OllamaChatSchema,
  },
}

/**
 * Get the ChatSchema for a provider key.
 * Throws if the provider is not registered.
 */
export function getChatSchema(provider: string): ChatSchema {
  const schema = PROVIDER_SCHEMAS[provider]
  if (!schema?.chat) {
    throw new Error(`No chat schema registered for provider: ${provider}`)
  }
  return schema.chat
}

/**
 * Get the ImageGenSchema for a provider key.
 * Returns undefined if not available.
 */
export function getImageGenSchema(provider: string): ImageGenSchema | undefined {
  return PROVIDER_SCHEMAS[provider]?.images
}

/**
 * Get the VideoGenSchema for a provider key.
 * Returns undefined if not available.
 */
export function getVideoGenSchema(provider: string): VideoGenSchema | undefined {
  return PROVIDER_SCHEMAS[provider]?.videos
}

/**
 * Unified SSE stream parser.
 * Handles both OpenAI-compatible format and provider-specific formats.
 */
export async function streamProviderChat(
  provider: string,
  url: string,
  requestBody: Record<string, any>,
  headers: Record<string, string>,
  res: import('express').Response,
  abortController: AbortController,
  isClientDisconnected: () => boolean,
  onAction?: (content: string) => Record<string, any> | null,
  projectPath?: string,
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody),
    signal: abortController.signal,
  })

  if (!response.ok) {
    const errText = await response.text().catch(() => '')
    res.write(`data: ${JSON.stringify({ error: `API 返回 ${response.status}: ${errText.slice(0, 300)}` })}\n\n`)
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
  let accumulated = ''

  // Claude and Gemini have custom SSE parsers
  const schema = PROVIDER_SCHEMAS[provider]

  if (schema?.chat?.parseSSE) {
    // Custom SSE parser for this provider
    await schema.chat.parseSSE(
      response.body as ReadableStream<Uint8Array>,
      (text, type) => {
        if (type === 'thinking') {
          accumulated += text
        } else {
          accumulated += text
        }
        const payload: Record<string, any> = {}
        if (text) payload[type === 'thinking' ? 'thinking' : 'content'] = text
        res.write(`data: ${JSON.stringify(payload)}\n\n`)
      },
      () => {
        // Stream done
        let action: Record<string, any> | undefined
        if (projectPath && containsUnifiedDiff(accumulated)) {
          try {
            action = onAction?.(accumulated)
          } catch { /* ignore */ }
        }
        res.write(`data: ${JSON.stringify({ done: true, action })}\n\n`)
        res.end()
      },
    )
    return
  }

  // Default: OpenAI-compatible SSE format (works for OpenAI, Agnes, Ollama)
  while (true) {
    if (isClientDisconnected()) {
      reader.cancel()
      break
    }

    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })

    // Try provider-specific line splitting first, fall back to SSE
    if (provider === 'ollama') {
      // Ollama uses NDJSON (newline-delimited JSON)
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const json = JSON.parse(line)
          const content = json.message?.content ?? ''
          const thinking = json.message?.thinking ?? ''
          const isDone = json.done ?? false

          if (content) accumulated += content
          if (content || thinking || isDone) {
            const payload: Record<string, any> = { content, thinking, done: isDone }
            if (isDone && projectPath && containsUnifiedDiff(accumulated)) {
              try {
                const action = onAction?.(accumulated)
                if (action) payload.action = action
              } catch { /* ignore */ }
            }
            res.write(`data: ${JSON.stringify(payload)}\n\n`)
          }
          if (isDone) {
            res.end()
            return
          }
        } catch {
          // skip malformed
        }
      }
    } else {
      // OpenAI-compatible SSE format (OpenAI, Agnes, Gemini)
      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''

      for (const part of parts) {
        const line = part.trim()
        if (!line || !line.startsWith('data: ')) continue

        const payload = line.slice(6)
        if (payload === '[DONE]') {
          const donePayload: Record<string, any> = { done: true }
          if (projectPath && containsUnifiedDiff(accumulated)) {
            try {
              const action = onAction?.(accumulated)
              if (action) donePayload.action = action
            } catch { /* ignore */ }
          }
          res.write(`data: ${JSON.stringify(donePayload)}\n\n`)
          res.end()
          return
        }

        try {
          const json = JSON.parse(payload)
          const content = schema?.chat?.parseContent?.(json) ?? json.choices?.[0]?.delta?.content ?? ''
          const thinking = schema?.chat?.parseThinking?.(json) ?? json.choices?.[0]?.delta?.reasoning ?? json.choices?.[0]?.delta?.reasoning_content ?? ''

          if (content) accumulated += content
          if (content || thinking) {
            const ssePayload: Record<string, any> = {}
            if (content) ssePayload.content = content
            if (thinking) ssePayload.thinking = thinking
            res.write(`data: ${JSON.stringify(ssePayload)}\n\n`)
          }

          if (json.choices?.[0]?.finish_reason === 'stop' || json.choices?.[0]?.finish_reason === 'length') {
            if (projectPath && containsUnifiedDiff(accumulated)) {
              try {
                const action = onAction?.(accumulated)
                if (action) res.write(`data: ${JSON.stringify({ done: true, action })}\n\n`)
              } catch { /* ignore */ }
            }
            res.write(`data: ${JSON.stringify({ done: true })}\n\n`)
            res.end()
            return
          }
        } catch {
          // skip
        }
      }
    }
  }

  if (!isClientDisconnected()) {
    res.end()
  }
}
