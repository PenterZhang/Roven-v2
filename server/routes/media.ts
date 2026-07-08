/**
 * 媒体文件 API
 * - POST /api/media/save — 保存 base64 图片到本地
 * - GET /api/media/file — 获取本地图片
 */
import { Router } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const router = Router()

const MEDIA_DIR = path.join(os.homedir(), '.roven', 'media')

function ensureMediaDir(): void {
  fs.mkdirSync(MEDIA_DIR, { recursive: true })
}

/**
 * POST /api/media/save
 * Body: { dataUrl: string, filename?: string }
 * Returns: { success, filePath }
 */
router.post('/save', (req, res) => {
  try {
    const { dataUrl, filename } = req.body as { dataUrl?: string; filename?: string }
    if (!dataUrl) {
      res.status(400).json({ success: false, error: 'dataUrl is required' })
      return
    }

    ensureMediaDir()

    // 解析 data URL: data:image/png;base64,xxxx
    const match = dataUrl.match(/^data:(image|video)\/(\w+);base64,(.+)$/)
    if (!match) {
      res.status(400).json({ success: false, error: 'Invalid data URL format' })
      return
    }

    const ext = match[2] === 'jpeg' ? 'jpg' : match[2]
    const buffer = Buffer.from(match[3], 'base64')
    const hash = crypto.createHash('md5').update(buffer).digest('hex').slice(0, 8)
    const name = filename ? path.parse(filename).name : 'img'
    const savedName = `${name}-${Date.now()}-${hash}.${ext}`
    const filePath = path.join(MEDIA_DIR, savedName)

    fs.writeFileSync(filePath, buffer)
    console.log(`[media] saved: ${filePath} (${buffer.length} bytes)`)

    res.json({ success: true, filePath })
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

/**
 * GET /api/media/file?path=...
 * 返回本地图片文件
 */
router.get('/file', (req, res) => {
  try {
    const filePath = req.query.path as string
    if (!filePath) {
      res.status(400).json({ success: false, error: 'path is required' })
      return
    }

    // 安全检查：只允许读取 ~/.roven/media/ 下的文件
    const resolved = path.resolve(filePath)
    if (!resolved.startsWith(MEDIA_DIR)) {
      res.status(403).json({ success: false, error: 'Access denied' })
      return
    }

    if (!fs.existsSync(resolved)) {
      res.status(404).json({ success: false, error: 'File not found' })
      return
    }

    const ext = path.extname(resolved).toLowerCase()
    const mimeMap: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
    }
    const mime = mimeMap[ext] || 'application/octet-stream'

    res.setHeader('Content-Type', mime)
    res.setHeader('Cache-Control', 'public, max-age=86400')
    fs.createReadStream(resolved).pipe(res)
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message })
  }
})

export default router
