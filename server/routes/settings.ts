import { Router } from 'express'
import db from '../db.js'

const router = Router()

/**
 * GET /api/settings
 * 返回所有 settings 键值对
 */
router.get('/', (_req, res) => {
  try {
    const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]
    const settings: Record<string, string> = {}
    for (const row of rows) {
      settings[row.key] = row.value
    }
    res.json({ success: true, settings })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * GET /api/settings/:key
 * 读取单个设置
 */
router.get('/:key', (req, res) => {
  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(req.params.key) as { value: string } | undefined
    if (row) {
      res.json({ success: true, value: row.value })
    } else {
      res.json({ success: true, value: null })
    }
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * PUT /api/settings/:key
 * Body: { value: string }
 * 写入/更新单个设置
 */
router.put('/:key', (req, res) => {
  try {
    const { value } = req.body
    if (value === undefined) {
      res.status(400).json({ success: false, error: 'value is required' })
      return
    }
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(req.params.key, value)
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * POST /api/settings/test-openai
 * Body: { baseUrl, apiKey, modelName }
 * 测试 OpenAI-compatible API 连接
 */
router.post('/test-openai', async (req, res) => {
  const { baseUrl, apiKey, modelName } = req.body as {
    baseUrl?: string
    apiKey?: string
    modelName?: string
  }

  if (!baseUrl || !apiKey) {
    res.status(400).json({ success: false, error: 'baseUrl and apiKey are required' })
    return
  }

  try {
    // 尝试列出模型（轻量请求验证连通性）
    const url = `${baseUrl.replace(/\/+$/, '')}/models`
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
      },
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
    // 提取可用模型列表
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

export default router
