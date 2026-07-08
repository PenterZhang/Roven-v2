/**
 * Data normalization layer.
 *
 * Converts between frontend ContentPart[] format and internal NormalizedMessage[],
 * then translates to vendor-specific request bodies via ChatSchema.
 */
import type { NormalizedMessage, NormalizedContentPart } from './schemas.js'

/**
 * Convert frontend ContentPart[] (string or TextPart/ImagePart[]) to NormalizedMessage[].
 */
export function normalizeContent(
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>,
  role: string,
): NormalizedMessage {
  if (typeof content === 'string') {
    return { role: role as NormalizedMessage['role'], content }
  }

  const parts: NormalizedContentPart[] = []
  for (const part of content) {
    if (part.type === 'text' && part.text) {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image_url' && part.image_url?.url) {
      parts.push({ type: 'image_url', url: part.image_url.url })
    }
  }

  return { role: role as NormalizedMessage['role'], content: parts.length > 0 ? parts : '' }
}

/**
 * Convert a frontend ContentPart[] to NormalizedContentPart[].
 * Handles the conversion from data URLs to the format each provider expects.
 *
 * For providers that support data URLs inline (OpenAI, Agnes):
 *   image_url.url = dataUrl (data:image/png;base64,...)
 * For providers that need base64 with media_type (Claude):
 *   { type: 'image', media_type: 'image/png', data: 'base64string' }
 * For providers that need inline_data (Gemini):
 *   handled separately in the Gemini schema
 */
export function normalizeImagePart(
  dataUrl: string,
  mimeType?: string,
): { mediaType: string; base64Data: string; publicUrl?: string } {
  // Parse data URL: data:image/png;base64,xxxx
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  if (match) {
    return {
      mediaType: match[1],
      base64Data: match[2],
    }
  }

  // If it's already a public URL, return as-is
  if (/^https?:\/\//i.test(dataUrl)) {
    return {
      mediaType: mimeType || 'image/jpeg',
      base64Data: '',
      publicUrl: dataUrl,
    }
  }

  // Fallback: treat as base64 JPEG
  return {
    mediaType: mimeType || 'image/jpeg',
    base64Data: dataUrl,
  }
}

/**
 * Convert a data URL to a public URL reference.
 * Returns the data URL as-is (caller should upload to server first if provider requires public URL).
 */
export function resolveImageUrl(dataUrl: string): string {
  return dataUrl
}
