/**
 * 媒体文件 API
 * - POST /api/media/save — 保存 base64/URL 图片或视频到本地 ~/.roven/files/images|video
 * - GET /api/media/file — 获取本地媒体文件
 */
import { Router } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'

const router = Router()

const BASE_DIR = path.join(os.homedir(), '.roven', 'files')
const IMAGES_DIR = path.join(BASE_DIR, 'images')
const VIDEOS_DIR = path.join(BASE_DIR, 'videos')

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

function getSubDir(ext: string): string {
  const videoExts = ['mp4', 'webm', 'mov', 'avi', 'mkv']
  return videoExts.includes(ext.toLowerCase()) ? 'videos' : 'images'
}

/**
 * POST /api/media/save
 * Body: { dataUrl?: string, url?: string, filename?: string }
 * - dataUrl: base64 data URL (data:image/...;base64,...)
 * - url: remote https URL to download
 * Returns: { success, filePath }
 */
router.post('/save', async (req, res) => {
  try {
    const { dataUrl, url, filename } = req.body as { dataUrl?: string; url?: string; filename?: string }
    if (!dataUrl && !url) {
      res.status(400).json({ success: false, error: 'dataUrl or url is required' })
      return
    }

    let buffer: Buffer
    let ext: string

    if (dataUrl) {
      // 解析 data URL: data:image/png;base64,xxxx
      const match = dataUrl.match(/^data:(image|video)\/(\w+);base64,(.+)$/)
      if (!match) {
        res.status(400).json({ success: false, error: 'Invalid data URL format' })
        return
      }
      ext = match[2] === 'jpeg' ? 'jpg' : match[2]
      buffer = Buffer.from(match[3], 'base64')
    } else if (url) {
      // 下载远程 URL
      if (!url.startsWith('https://')) {
        res.status(400).json({ success: false, error: 'Only HTTPS URLs are supported' })
        return
      }
      const resp = await fetch(url)
      if (!resp.ok) {
        res.status(400).json({ success: false, error: `Failed to download: ${resp.status}` })
        return
      }
      const arrayBuffer = await resp.arrayBuffer()
      buffer = Buffer.from(arrayBuffer)
      // 从 URL 或 Content-Type 推断扩展名
      ext = path.extname(new URL(url).pathname).slice(1) || extFromContentType(resp.headers.get('content-type'))
    }

    if (!ext) ext = 'bin'
    const subDir = getSubDir(ext)
    const dir = subDir === 'videos' ? VIDEOS_DIR : IMAGES_DIR
    ensureDir(dir)

    const hash = crypto.createHash('md5').update(buffer).digest('hex').slice(0, 8)
    const name = filename ? path.parse(filename).name : 'media'
    const savedName = `${name}-${Date.now()}-${hash}.${ext}`
    const filePath = path.join(dir, savedName)

    fs.writeFileSync(filePath, buffer)
    console.log(`[media] saved: ${filePath} (${buffer.length} bytes)`)

    res.json({ success: true, filePath })
  } catch (err: any) {
    console.error('[media] save error:', err)
    res.status(500).json({ success: false, error: err.message })
  }
})

function extFromContentType(ct: string | null): string {
  if (!ct) return 'bin'
  const map: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/svg+xml': 'svg',
    'video/mp4': 'mp4',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
  }
  return map[ct] || 'bin'
}

/**
 * GET /api/media/file?path=...
 * 返回本地媒体文件
 */
router.get('/file', (req, res) => {
  try {
    const filePath = req.query.path as string
    if (!filePath) {
      res.status(400).json({ success: false, error: 'path is required' })
      return
    }

    // 安全检查：只允许读取 ~/.roven/files/ 下的文件
    const resolved = path.resolve(filePath)
    if (!resolved.startsWith(BASE_DIR)) {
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
      '.mov': 'video/quicktime',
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
