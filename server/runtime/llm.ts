import type { RovenConfig } from '../config.js'

const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'

function normalizeBaseUrl(url: string): string {
  return url
    .replace(/\/chat\/completions\/?$/i, '')
    .replace(/\/+$/, '')
}

export function resolveActiveModel(config: RovenConfig):
  | { kind: 'ollama'; model: string; host: string }
  | { kind: 'openai'; model: string; baseUrl: string; apiKey: string; endpoint: string } {
  if (config.activeModel?.source === 'online') {
    const entry = config.onlineModels.find(model => model.id === config.activeModel.ref)
    if (!entry) throw new Error('当前在线模型配置不存在')
    const provider = config.providers[entry.provider]
    if (!provider?.baseUrl || !provider?.apiKey) {
      throw new Error('当前在线模型缺少 baseUrl 或 API Key')
    }
    return {
      kind: 'openai',
      model: entry.modelName,
      baseUrl: normalizeBaseUrl(provider.baseUrl),
      apiKey: provider.apiKey,
      endpoint: provider.endpoints?.chat || '/chat/completions',
    }
  }

  const model = config.activeModel?.ref || config.localModel
  if (!model) throw new Error('当前没有可用模型，请先在模型配置中选择模型')
  return { kind: 'ollama', model, host: DEFAULT_OLLAMA_HOST }
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export async function callLLM(
  messages: LLMMessage[],
  options?: {
    temperature?: number
    maxTokens?: number
  }
): Promise<string> {
  const { loadConfig } = await import('../config.js')
  const config = loadConfig()
  const target = resolveActiveModel(config)

  if (target.kind === 'ollama') {
    const response = await fetch(`${target.host}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: target.model,
        messages,
        stream: false,
        options: {
          temperature: options?.temperature ?? 0.4,
          num_predict: options?.maxTokens ?? 200,
        },
      }),
      signal: AbortSignal.timeout(60000),
    })
    if (!response.ok) throw new Error(`Ollama 返回 ${response.status}`)
    const data = await response.json() as any
    return String(data.message?.content ?? '').trim()
  }

  const response = await fetch(`${target.baseUrl}${target.endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.apiKey}`,
    },
    body: JSON.stringify({
      model: target.model,
      messages,
      temperature: options?.temperature ?? 0.4,
      max_tokens: options?.maxTokens ?? 200,
      stream: false,
    }),
    signal: AbortSignal.timeout(60000),
  })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`在线模型返回 ${response.status}: ${detail.slice(0, 120)}`)
  }
  const data = await response.json() as any
  return String(data.choices?.[0]?.message?.content ?? '').trim()
}
