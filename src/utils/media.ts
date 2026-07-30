/**
 * 媒体文件工具
 * - 读取图片为 base64 data URL
 * - 保存图片到本地 ~/.roven/media/
 */

const MEDIA_API = 'http://localhost:3900/api/media'

/**
 * 读取 File 为 base64 data URL
 */
export function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = reject
    reader.readAsDataURL(file)
  })
}

/**
 * 保存 base64 图片到服务器本地 ~/.roven/files/images/
 * 或下载远程 URL 并保存到本地
 * 返回保存后的本地文件路径
 */
export async function saveMediaToServer(params: {
  dataUrl?: string
  url?: string
  filename?: string
}): Promise<string> {
  const resp = await fetch(`${MEDIA_API}/save`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const data = await resp.json()
  if (!data.success) throw new Error(data.error || 'Failed to save media')
  return data.filePath
}

/**
 * 保存 base64 图片（兼容旧接口）
 */
export async function saveImageToServer(dataUrl: string, filename?: string): Promise<string> {
  return saveMediaToServer({ dataUrl, filename })
}

/**
 * 保存远程视频 URL 到本地
 */
export async function saveVideoToServer(url: string, filename?: string): Promise<string> {
  return saveMediaToServer({ url, filename })
}

/**
 * 获取本地图片的访问 URL（用于 <img src>）
 */
export function getMediaUrl(filePath: string): string {
  return `${MEDIA_API}/file?path=${encodeURIComponent(filePath)}`
}

/**
 * 检查文件是否是图片
 */
export function isImageFile(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name)
}

/**
 * 检查文件是否是视频
 */
export function isVideoFile(name: string): boolean {
  return /\.(mp4|webm|mov|avi|mkv)$/i.test(name)
}

/**
 * 调用后端生成接口（图片/视频）
 * 视频生成会轮询等待，可能需要几分钟
 */
export async function generateMedia(params: {
  type: 'images' | 'videos'
  prompt: string
  model: string
  baseUrl: string
  apiKey: string
  endpoint: string
  n?: number
  size?: string
  ratio?: string
  numFrames?: number
  frameRate?: number
}): Promise<{ url?: string; b64_json?: string }[]> {
  // 视频生成可能需要很长时间，不用 AbortSignal 超时
  const resp = await fetch('http://localhost:3900/api/chat/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })
  const data = await resp.json()
  if (!data.success) throw new Error(data.error || 'Generation failed')
  return data.data
}

/**
 * 检测用户消息是否是图片生成意图
 */
export function detectImageIntent(text: string): boolean {
  return /生成.*图|画一[张幅个]|制作.*图|generate.*image|create.*image|draw|imagine|dall/i.test(text)
}

/**
 * 检测用户消息是否是视频生成意图
 */
export function detectVideoIntent(text: string): boolean {
  return /生成.*视频|制作.*视频|make.*video|create.*video/i.test(text)
}
