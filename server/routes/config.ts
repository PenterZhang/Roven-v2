import { Router } from 'express'
import { loadConfig, saveConfig, type RovenConfig } from '../config.js'

const router = Router()

/**
 * 标准化 base URL：去掉末尾的 /chat/completions 和多余斜杠
 * 用户可能填完整端点（如 https://xxx/v1/chat/completions），需要裁成 base
 */
function normalizeBaseUrl(url: string): string {
  return url
    .replace(/\/chat\/completions\/?$/i, '')
    .replace(/\/+$/, '')
}

/**
 * GET /api/config
 * 返回完整配置
 */
router.get('/', (_req, res) => {
  try {
    const config = loadConfig()
    res.json({ success: true, config })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * PUT /api/config
 * 整体替换配置
 */
router.put('/', (req, res) => {
  try {
    const config = req.body as RovenConfig
    saveConfig(config)
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * PATCH /api/config
 * 局部更新配置（合并）
 */
router.patch('/', (req, res) => {
  try {
    const existing = loadConfig()
    const patch = req.body as Partial<RovenConfig>
    const merged: RovenConfig = {
      ...existing,
      ...patch,
      tavily: patch.tavily ? { ...existing.tavily, ...patch.tavily } : existing.tavily,
      imessage: patch.imessage ? { ...existing.imessage, ...patch.imessage } : existing.imessage,
    }
    saveConfig(merged)
    res.json({ success: true, config: merged })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * POST /api/config/test-provider
 * 测试 Provider 连通性
 */
router.post('/test-provider', async (req, res) => {
  const { baseUrl, apiKey, modelName } = req.body as {
    baseUrl?: string
    apiKey?: string
    modelName?: string
  }

  if (!baseUrl) {
    res.status(400).json({ success: false, error: 'baseUrl is required' })
    return
  }

  try {
    const url = `${normalizeBaseUrl(baseUrl)}/models`
    const headers: Record<string, string> = {}
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`

    const response = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      res.json({
        success: false,
        error: `API 返回 ${response.status}: ${text.slice(0, 200)}`,
      })
      return
    }

    const data = await response.json() as any
    const models = Array.isArray(data.data)
      ? data.data.map((m: any) => m.id).filter(Boolean)
      : []

    res.json({
      success: true,
      models,
      requestedModel: modelName,
      modelExists: modelName ? models.includes(modelName) : undefined,
    })
  } catch (err: any) {
    const msg = err.name === 'TimeoutError'
      ? '连接超时（10秒）'
      : err.message ?? '未知错误'
    res.json({ success: false, error: msg })
  }
})

/**
 * POST /api/config/test-tavily
 * 测试 Tavily API Key 是否可用。
 *
 * 优先使用请求体中的 apiKey；没有传时读取 ~/.roven/config.json。
 * 使用 /usage 做轻量检测，避免测试按钮消耗搜索额度。
 */
router.post('/test-tavily', async (req, res) => {
  const body = req.body as { apiKey?: string }
  const apiKey = (body.apiKey ?? loadConfig().tavily?.apiKey ?? '').trim()

  if (!apiKey) {
    res.status(400).json({ success: false, error: 'Tavily API Key is required' })
    return
  }

  try {
    const response = await fetch('https://api.tavily.com/usage', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      const text = await response.text().catch(() => '')
      res.json({
        success: false,
        error: `Tavily 返回 ${response.status}: ${text.slice(0, 200) || response.statusText}`,
      })
      return
    }

    const data = await response.json().catch(() => ({})) as any
    res.json({
      success: true,
      usage: data,
    })
  } catch (err: any) {
    const msg = err.name === 'TimeoutError'
      ? '连接超时（10秒）'
      : err.message ?? '未知错误'
    res.json({ success: false, error: msg })
  }
})

export default router
