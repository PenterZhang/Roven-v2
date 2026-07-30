import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface IMessageSendResult {
  handle: string
  transport: 'imsg'
  stdout: string
  stderr: string
  json?: unknown
}

function parseJsonOutput(stdout: string): unknown {
  const text = stdout.trim()
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export async function sendIMessage(input: { handle: string; text: string }): Promise<IMessageSendResult> {
  const handle = input.handle.trim()
  const text = input.text.trim()
  if (!handle) throw new Error('iMessage recipient is empty.')
  if (!text) throw new Error('iMessage text is empty.')
  if (process.platform !== 'darwin') {
    throw new Error('iMessage sending only works on macOS.')
  }

  try {
    const { stdout, stderr } = await execFileAsync('imsg', [
      'send',
      '--to',
      handle,
      '--text',
      text,
    ], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    })
    return {
      handle,
      transport: 'imsg',
      stdout,
      stderr,
      json: parseJsonOutput(stdout),
    }
  } catch (err: any) {
    const detail = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n').trim()
    throw new Error(detail || 'Failed to send iMessage with imsg.')
  }
}
