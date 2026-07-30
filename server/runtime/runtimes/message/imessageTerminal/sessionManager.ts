import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { diffTerminalSnapshot, fingerprintTerminalOutput, sanitizeTerminalOutput, splitTerminalOutput } from './sanitizer.js'
import type { TerminalCommandResult, TerminalOutputChunk, TerminalSessionIdentity, TerminalSessionStatus } from './types.js'

const execFileAsync = promisify(execFile)

interface ManagedTerminalSession {
  key: string
  label: string
  handle: string | null
  conversationKey: string
  sendHandle: string | null
  tmuxName: string
  bridgeActive: boolean
  lastCommand: string | null
  lastSnapshot: string
  lastOutputAt: string | null
  recentOutputFingerprints: string[]
  startedAt: string
}

const CAPTURE_INTERVAL_MS = 2000
const CAPTURE_HISTORY_LINES = 240
const COMMAND_TIMEOUT_MS = 10000
const RECENT_OUTPUT_FINGERPRINTS = 20

function nowText(): string {
  return new Date().toISOString()
}

function slugPart(value: string): string {
  const ascii = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii) return ascii.slice(0, 32)

  let hash = 0
  for (const char of value) {
    hash = ((hash << 5) - hash + char.charCodeAt(0)) | 0
  }
  return `u${Math.abs(hash).toString(36)}`
}

export function buildTerminalIdentity(input: { contactName?: string | null; handle?: string | null }): TerminalSessionIdentity {
  const label = (input.contactName || input.handle || 'unknown').trim()
  const handle = input.handle?.trim() || null
  const numeric = handle?.replace(/\D/g, '')
  const suffix = numeric && numeric.length >= 4 ? numeric.slice(-5) : slugPart(label)
  return {
    key: suffix || 'unknown',
    label: label || 'unknown',
    handle,
  }
}

export class IMessageTerminalSessionManager {
  private sessions = new Map<string, ManagedTerminalSession>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly onOutput: (chunk: TerminalOutputChunk) => Promise<void>) {}

  async run(identity: TerminalSessionIdentity, command: string): Promise<TerminalCommandResult> {
    const normalizedCommand = command.trim()
    if (!normalizedCommand) throw new Error('请输入要运行的命令，例如：/tm codex')
    await this.ensureTmux()

    const session = await this.ensureSession(identity)
    await this.sendKeys(session.tmuxName, normalizedCommand)
    session.bridgeActive = true
    session.lastCommand = normalizedCommand
    this.startPolling()

    return {
      status: await this.statusFor(session),
      message: [
        `已发送到 tmux：${normalizedCommand}`,
        `session：${session.tmuxName}`,
        `接管：${this.attachCommand(session.tmuxName)}`,
      ].join('\n'),
    }
  }

  async write(identity: TerminalSessionIdentity, input: string): Promise<boolean> {
    const session = this.sessions.get(identity.key)
    if (!session?.bridgeActive) return false
    if (!(await this.tmuxSessionExists(session.tmuxName))) return false
    await this.sendKeys(session.tmuxName, input)
    session.lastCommand = input
    return true
  }

  async status(identity: TerminalSessionIdentity): Promise<TerminalSessionStatus | null> {
    const session = this.sessions.get(identity.key)
    if (!session) return null
    return this.statusFor(session)
  }

  async disconnect(identity: TerminalSessionIdentity): Promise<TerminalSessionStatus | null> {
    const session = this.sessions.get(identity.key)
    if (!session) return null
    session.bridgeActive = false
    return this.statusFor(session)
  }

  async kill(identity: TerminalSessionIdentity): Promise<boolean> {
    const session = this.sessions.get(identity.key)
    if (!session) return false
    try {
      await execFileAsync('tmux', ['kill-session', '-t', session.tmuxName], { timeout: COMMAND_TIMEOUT_MS })
    } catch {}
    this.sessions.delete(identity.key)
    return true
  }

  hasActiveBridge(identity: TerminalSessionIdentity): boolean {
    return Boolean(this.sessions.get(identity.key)?.bridgeActive)
  }

  private async ensureTmux(): Promise<void> {
    try {
      await execFileAsync('tmux', ['-V'], { timeout: COMMAND_TIMEOUT_MS })
    } catch {
      throw new Error('未找到 tmux。请先在 Mac 上安装 tmux，例如：brew install tmux')
    }
  }

  private async ensureSession(identity: TerminalSessionIdentity): Promise<ManagedTerminalSession> {
    const existing = this.sessions.get(identity.key)
    if (existing && await this.tmuxSessionExists(existing.tmuxName)) return existing

    const tmuxName = `roven-imessage-${identity.key}`
    if (!(await this.tmuxSessionExists(tmuxName))) {
      await execFileAsync('tmux', ['new-session', '-d', '-s', tmuxName], { timeout: COMMAND_TIMEOUT_MS })
    }

    const session: ManagedTerminalSession = {
      key: identity.key,
      label: identity.label,
      handle: identity.handle,
      conversationKey: identity.conversationKey || identity.label,
      sendHandle: identity.sendHandle ?? identity.handle,
      tmuxName,
      bridgeActive: true,
      lastCommand: null,
      lastSnapshot: await this.capture(tmuxName),
      lastOutputAt: null,
      recentOutputFingerprints: [],
      startedAt: nowText(),
    }
    this.sessions.set(identity.key, session)
    return session
  }

  private async statusFor(session: ManagedTerminalSession): Promise<TerminalSessionStatus> {
    const active = await this.tmuxSessionExists(session.tmuxName)
    return {
      key: session.key,
      label: session.label,
      tmuxName: session.tmuxName,
      active,
      bridgeActive: session.bridgeActive,
      attachCommand: this.attachCommand(session.tmuxName),
      lastCommand: session.lastCommand,
      lastOutputAt: session.lastOutputAt,
      startedAt: session.startedAt,
    }
  }

  private attachCommand(tmuxName: string): string {
    return `tmux attach -t ${tmuxName}`
  }

  private async tmuxSessionExists(tmuxName: string): Promise<boolean> {
    try {
      await execFileAsync('tmux', ['has-session', '-t', tmuxName], { timeout: COMMAND_TIMEOUT_MS })
      return true
    } catch {
      return false
    }
  }

  private async sendKeys(tmuxName: string, command: string): Promise<void> {
    await execFileAsync('tmux', ['send-keys', '-t', tmuxName, command, 'Enter'], { timeout: COMMAND_TIMEOUT_MS })
  }

  private async capture(tmuxName: string): Promise<string> {
    const { stdout } = await execFileAsync('tmux', [
      'capture-pane',
      '-p',
      '-J',
      '-t',
      tmuxName,
      '-S',
      `-${CAPTURE_HISTORY_LINES}`,
    ], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    })
    return sanitizeTerminalOutput(stdout)
  }

  private startPolling(): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      void this.poll().catch(err => {
        process.stdout.write(`[iMessageTerminal] poll failed: ${err?.message ?? 'unknown error'}\n`)
      })
    }, CAPTURE_INTERVAL_MS)
  }

  private async poll(): Promise<void> {
    if (this.sessions.size === 0) {
      this.stopPolling()
      return
    }

    for (const session of this.sessions.values()) {
      if (!session.bridgeActive) continue
      if (!(await this.tmuxSessionExists(session.tmuxName))) {
        session.bridgeActive = false
        continue
      }

      const snapshot = await this.capture(session.tmuxName)
      const delta = diffTerminalSnapshot(session.lastSnapshot, snapshot)
      session.lastSnapshot = snapshot
      for (const text of splitTerminalOutput(delta)) {
        if (this.wasRecentlySent(session, text)) continue
        session.lastOutputAt = nowText()
        await this.onOutput({
          key: session.key,
          label: session.label,
          handle: session.sendHandle ?? session.handle,
          conversationKey: session.conversationKey,
          text,
        })
      }
    }
  }

  private stopPolling(): void {
    if (!this.timer) return
    clearInterval(this.timer)
    this.timer = null
  }

  private wasRecentlySent(session: ManagedTerminalSession, text: string): boolean {
    const fingerprint = fingerprintTerminalOutput(text)
    if (!fingerprint) return true
    if (session.recentOutputFingerprints.includes(fingerprint)) return true
    session.recentOutputFingerprints.push(fingerprint)
    if (session.recentOutputFingerprints.length > RECENT_OUTPUT_FINGERPRINTS) {
      session.recentOutputFingerprints.splice(0, session.recentOutputFingerprints.length - RECENT_OUTPUT_FINGERPRINTS)
    }
    return false
  }
}
