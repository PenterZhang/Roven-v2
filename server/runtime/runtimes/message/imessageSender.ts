import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export interface IMessageSendResult {
  handle: string
  stdout: string
  stderr: string
}

export async function sendIMessage(input: { handle: string; text: string }): Promise<IMessageSendResult> {
  const handle = input.handle.trim()
  const text = input.text.trim()
  if (!handle) throw new Error('iMessage recipient is empty.')
  if (!text) throw new Error('iMessage text is empty.')
  if (process.platform !== 'darwin') {
    throw new Error('iMessage sending only works on macOS.')
  }

  const script = `
on run argv
  set targetHandle to item 1 of argv
  set messageText to item 2 of argv
  tell application "Messages"
    set targetService to first service whose service type = iMessage
    set targetBuddy to buddy targetHandle of targetService
    send messageText to targetBuddy
  end tell
end run
`

  try {
    const { stdout, stderr } = await execFileAsync('osascript', ['-e', script, handle, text], {
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    })
    return { handle, stdout, stderr }
  } catch (err: any) {
    const detail = [err?.message, err?.stderr, err?.stdout].filter(Boolean).join('\n').trim()
    throw new Error(detail || 'Failed to send iMessage.')
  }
}
