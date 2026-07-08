/**
 * Provider Schema Layer
 *
 * Abstracts vendor-specific request/response formats for chat and media generation.
 * Each provider registers a ChatSchema, and optionally ImageGenSchema / VideoGenSchema.
 *
 * Supported providers: openai, claude, gemini, agnes, ollama
 */

// ─── Internal Normalized Format ─────────────────────────────────────

export interface NormalizedTextPart {
  type: 'text'
  text: string
}

export interface NormalizedImagePart {
  type: 'image'
  media_type: string  // image/jpeg, image/png, etc.
  data: string        // base64-encoded
}

export interface NormalizedImageUrlPart {
  type: 'image_url'
  url: string         // public URL (not base64)
}

export type NormalizedContentPart = NormalizedTextPart | NormalizedImagePart | NormalizedImageUrlPart

export interface NormalizedMessage {
  role: 'user' | 'assistant' | 'system'
  content: string | NormalizedContentPart[]
}

// ─── Chat Schema ────────────────────────────────────────────────────

export interface ChatSchema {
  /** Unique provider key: 'openai' | 'claude' | 'gemini' | 'agnes' | 'ollama' */
  readonly key: string
  /** Whether this provider supports multimodal image input */
  readonly supportsMultimodal: boolean
  /**
   * Build a vendor-specific request body from normalized messages.
   * The returned object is ready to POST to the provider's API.
   */
  buildRequest(messages: NormalizedMessage[], model: string, options?: ChatOptions): Record<string, any>
  /**
   * Parse an SSE stream from the provider and emit tokens via onToken.
   * Only needed for providers whose SSE format differs from OpenAI's standard.
   * If omitted, the default parser in registry.ts handles it.
   */
  parseSSE?(stream: ReadableStream<Uint8Array>, onToken: (text: string, type?: 'content' | 'thinking') => void, onDone?: () => void): Promise<void>
  /**
   * Parse a non-streaming response body.
   */
  parseContent?(json: Record<string, any>): string
  /**
   * Extract thinking/reasoning content from a response.
   */
  parseThinking?(json: Record<string, any>): string | null
}

export interface ChatOptions {
  temperature?: number
  maxTokens?: number
  stream?: boolean
  [key: string]: any
}

// ─── Image Generation Schema ────────────────────────────────────────

export interface ImageGenSchema {
  buildRequest(prompt: string, model: string, options?: ImageGenOptions): Record<string, any>
  parseResponse(data: Record<string, any>): Array<{ url?: string; b64_json?: string }>
}

export interface ImageGenOptions {
  n?: number
  size?: string
  responseFormat?: 'url' | 'b64_json'
  [key: string]: any
}

// ─── Video Generation Schema ────────────────────────────────────────

export interface VideoGenSchema {
  buildCreateRequest(prompt: string, model: string, options?: VideoGenOptions): Record<string, any>
  parseCreateResponse(data: Record<string, any>): { videoId: string; status: string }
  buildPollUrl(videoId: string): string
  parsePollResponse(data: Record<string, any>): { status: string; url?: string; error?: string }
}

export interface VideoGenOptions {
  image?: string
  images?: string[]
  mode?: string
  height?: number
  width?: number
  numFrames?: number
  frameRate?: number
  [key: string]: any
}
