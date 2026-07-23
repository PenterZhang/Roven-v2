import type { ActionState, DiffRejection } from '@/types'

/**
 * 真实流式对话 —— 从后端 SSE 流中逐块读取 AI 回复
 * yields { content?, thinking?, status?, action?, diffRejection? }
 */
export async function* streamChat(
  messages: { role: string; content: any }[],
  model: string,
  options?: {
    provider?: 'ollama' | 'openai'
    ollamaHost?: string
    baseUrl?: string
    apiKey?: string
    endpoint?: string
    webSearchMode?: 'off' | 'force' | 'auto'
  },
  signal?: AbortSignal,
  projectPath?: string,
): AsyncGenerator<{ content?: string; thinking?: string; status?: 'checking_sources' | 'searching' | 'waiting_model'; action?: ActionState; diffRejection?: DiffRejection }> {
  const resp = await fetch('http://localhost:3900/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messages,
      model,
      provider: options?.provider,
      ollamaHost: options?.ollamaHost,
      baseUrl: options?.baseUrl,
      apiKey: options?.apiKey,
      projectPath,
      endpoint: options?.endpoint,
      webSearchMode: options?.webSearchMode,
    }),
    signal,
  })

  if (!resp.ok) {
    throw new Error(`Chat API error: ${resp.status}`)
  }

  const reader = resp.body?.getReader()
  if (!reader) throw new Error('No response body')

  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break

    buffer += decoder.decode(value, { stream: true })

    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''

    for (const part of parts) {
      const line = part.trim()
      if (!line || !line.startsWith('data: ')) continue

      const jsonStr = line.slice(6)
      try {
        const data = JSON.parse(jsonStr)
        if (data.error) throw new Error(data.error)

        const hasContent = data.content && data.content.length > 0
        const hasThinking = data.thinking && data.thinking.length > 0
        const hasStatus = data.status === 'checking_sources' || data.status === 'searching' || data.status === 'waiting_model'

        if (hasContent || hasThinking || hasStatus || data.action || data.diffRejection) {
          yield {
            content: hasContent ? data.content : undefined,
            thinking: hasThinking ? data.thinking : undefined,
            status: hasStatus ? data.status : undefined,
            action: data.action || undefined,
            diffRejection: data.diffRejection || undefined,
          }
        }

        if (data.done) return
      } catch (e) {
        if (e instanceof Error && e.message !== 'Unexpected end of JSON input') {
          throw e
        }
      }
    }
  }
}
