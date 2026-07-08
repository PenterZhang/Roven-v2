import { Router } from 'express'
import db from '../db.js'

const router = Router()

const DEFAULT_OLLAMA_HOST = 'http://localhost:11434'

interface OllamaTag {
  name: string
  size: number
  digest: string
  modified_at: string
  details?: {
    family: string
    parameter_size: string
    quantization_level: string
  }
}

interface OllamaTagsResponse {
  models: OllamaTag[]
}

/**
 * 扫描 Ollama 模型
 * GET /api/ollama/scan?host=http://localhost:11434
 */
router.get('/scan', async (req, res) => {
  const host = (req.query.host as string) || DEFAULT_OLLAMA_HOST

  try {
    const response = await fetch(`${host}/api/tags`, {
      signal: AbortSignal.timeout(5000),
    })

    if (!response.ok) {
      return res.status(502).json({
        success: false,
        error: `Ollama 返回状态码 ${response.status}`,
      })
    }

    const data = (await response.json()) as OllamaTagsResponse

    // 清空旧数据，写入新扫描结果
    db.exec('DELETE FROM ollama_models')

    const insert = db.prepare(`
      INSERT INTO ollama_models (name, size, family, parameter_size, quantization, digest, modified_at)
      VALUES (@name, @size, @family, @parameter_size, @quantization, @digest, @modified_at)
    `)

    const insertMany = db.transaction((models: OllamaTag[]) => {
      for (const m of models) {
        insert.run({
          name: m.name,
          size: formatBytes(m.size),
          family: m.details?.family ?? 'Unknown',
          parameter_size: m.details?.parameter_size ?? '-',
          quantization: m.details?.quantization_level ?? '-',
          digest: m.digest ?? '',
          modified_at: m.modified_at ?? '',
        })
      }
    })

    insertMany(data.models ?? [])

    // 返回结果
    const rows = db.prepare('SELECT * FROM ollama_models ORDER BY modified_at DESC').all()

    return res.json({
      success: true,
      count: rows.length,
      models: rows,
    })
  } catch (err: any) {
    const msg =
      err?.code === 'ECONNREFUSED'
        ? '无法连接到 Ollama 服务，请确保 Ollama 已启动'
        : err?.name === 'TimeoutError'
          ? '连接 Ollama 超时'
          : err?.message ?? '未知错误'

    return res.status(502).json({ success: false, error: msg })
  }
})

/**
 * 获取已缓存的模型列表
 * GET /api/ollama/models
 */
router.get('/models', (_req, res) => {
  const rows = db.prepare('SELECT * FROM ollama_models ORDER BY modified_at DESC').all()
  return res.json({ success: true, count: rows.length, models: rows })
})

/**
 * 检测 Ollama 服务状态
 * GET /api/ollama/status?host=http://localhost:11434
 */
router.get('/status', async (req, res) => {
  const host = (req.query.host as string) || DEFAULT_OLLAMA_HOST

  try {
    const response = await fetch(`${host}/api/tags`, {
      method: 'GET',
      signal: AbortSignal.timeout(3000),
    })

    if (response.ok) {
      return res.json({ success: true, status: 'connected', host })
    }

    return res.json({ success: true, status: 'error', host, code: response.status })
  } catch {
    return res.json({ success: true, status: 'disconnected', host })
  }
})

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}

export default router
