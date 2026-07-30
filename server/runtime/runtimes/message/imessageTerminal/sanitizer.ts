const SPINNER_LINE = /^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠁⠂⠄⡿⣟⣯⣷⣾⣽⣻⢿\-\\|/]\s*$/
const TUI_NOISE_PATTERNS = [
  /^▐▛.*Claude Code/i,
  /^▝▜.*API Usage Billing/i,
  /^▘▘/,
  /^❯\s*$/,
  /^[─━═\-_\s]{8,}$/,
  /^\[[^\]]+\].*ctx:/i,
  /^⏸\s*manual mode/i,
  /^✻\s*(Baked|Baking)\b/i,
]

export function sanitizeTerminalOutput(raw: string): string {
  return raw
    // OSC sequences, often used for terminal title updates.
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, '')
    // CSI sequences: colors, cursor movement, erase line, etc.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    // Other ESC single-char sequences.
    .replace(/\x1b[@-_]/g, '')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .filter(line => !SPINNER_LINE.test(line))
    .join('\n')
    .replace(/[^\S\n]+$/gm, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

export function diffTerminalSnapshot(previous: string, current: string): string {
  if (!current || current === previous) return ''
  if (!previous) return current
  if (current.startsWith(previous)) return current.slice(previous.length).trim()

  const previousLines = previous.split('\n')
  const currentLines = current.split('\n')
  const maxOverlap = Math.min(previousLines.length, currentLines.length)
  for (let overlap = maxOverlap; overlap > 0; overlap -= 1) {
    const previousTail = previousLines.slice(previousLines.length - overlap).join('\n')
    const currentHead = currentLines.slice(0, overlap).join('\n')
    if (previousTail === currentHead) {
      return currentLines.slice(overlap).join('\n').trim()
    }
  }

  return current.trim()
}

export function splitTerminalOutput(text: string, maxChars = 1200): string[] {
  const clean = formatTerminalOutputForMessage(text).trim()
  if (!clean) return []

  const chunks: string[] = []
  let current = ''
  for (const line of clean.split('\n')) {
    const next = current ? `${current}\n${line}` : line
    if (next.length <= maxChars) {
      current = next
      continue
    }
    if (current) chunks.push(current)
    if (line.length <= maxChars) {
      current = line
      continue
    }
    for (let index = 0; index < line.length; index += maxChars) {
      chunks.push(line.slice(index, index + maxChars))
    }
    current = ''
  }
  if (current) chunks.push(current)
  return chunks
}

export function fingerprintTerminalOutput(text: string): string {
  return formatTerminalOutputForMessage(text)
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !/^[─━═\-_\s]{8,}$/.test(line))
    .join('\n')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^\p{L}\p{N}%/@:._+\-\s]/gu, '')
    .trim()
    .slice(0, 1200)
}

export function formatTerminalOutputForMessage(raw: string): string {
  const clean = sanitizeTerminalOutput(raw)
  const transcript = extractTuiTranscript(clean)
  if (transcript) return transcript
  if (looksLikeTuiScreen(clean)) return ''

  return clean
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => !isTuiNoiseLine(line.trim()))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function looksLikeTuiScreen(text: string): boolean {
  return /Claude Code|Codex|API Usage Billing|ctx:\d+%|manual mode|^❯/im.test(text)
}

function extractTuiTranscript(text: string): string | null {
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
  let question: string | null = null
  let thought: string | null = null
  const answers: string[] = []

  for (const line of lines) {
    if (isTuiNoiseLine(line)) continue

    const questionMatch = line.match(/^❯\s+(.+)$/)
    if (questionMatch) {
      question = questionMatch[1].trim()
      continue
    }

    if (/^Thought for\b/i.test(line)) {
      thought = line
      continue
    }

    const answerMatch = line.match(/^(?:⏺|●)\s*(.+)$/)
    if (answerMatch) {
      answers.push(answerMatch[1].trim())
      continue
    }

    if (answers.length > 0 && !/^✻\s*/.test(line)) {
      answers.push(line)
    }
  }

  if (!question && answers.length === 0) return null

  const output: string[] = []
  if (question) output.push(`Q：${question}`)
  if (thought) output.push(thought)
  if (answers.length > 0) output.push(`A：${answers.join('\n')}`)
  return output.join('\n').trim()
}

function isTuiNoiseLine(line: string): boolean {
  if (!line) return true
  return TUI_NOISE_PATTERNS.some(pattern => pattern.test(line))
}
