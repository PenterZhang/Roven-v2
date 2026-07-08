import { execSync } from 'node:child_process'

/**
 * Git Scanner
 *
 * 用 git CLI 提取项目版本数据
 * 不依赖第三方库，直接执行 git 命令
 */

function runGit(args: string, cwd: string): string {
  try {
    return execSync(`git ${args}`, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }).trim()
  } catch {
    return ''
  }
}

export interface CommitInfo {
  hash: string
  shortHash: string
  author: string
  email: string
  date: string
  message: string
}

export interface FileChange {
  filePath: string
  changeType: string  // A/M/D/R
  additions: number
  deletions: number
}

export interface CommitWithFiles extends CommitInfo {
  files: FileChange[]
}

export interface BranchInfo {
  name: string
  isCurrent: boolean
  isRemote: boolean
  headHash?: string
}

export interface BlameLine {
  line: number
  hash: string
  author: string
  date: string
  content: string
}

/**
 * 检查路径是否是 git 仓库
 */
export function isGitRepo(rootPath: string): boolean {
  const result = runGit('rev-parse --is-inside-work-tree', rootPath)
  return result === 'true'
}

/**
 * 扫描最近的提交历史（带文件变更）
 * 用 git log --format + --numstat 一次拿到提交信息和文件变更
 */
export function scanCommits(rootPath: string, limit: number = 200): CommitWithFiles[] {
  // 格式: hash|short|author|email|date|subject
  // 然后是 numstat 行: additions\tdeletions\tpath
  // 用 %x00 (NULL) 做分隔符，避免和文件名冲突
  const format = '%H%x00%h%x00%an%x00%ae%x00%aI%x00%s'
  const raw = runGit(`log --format="${format}" --numstat -${limit}`, rootPath)
  if (!raw) return []

  const commits: CommitWithFiles[] = []
  let current: CommitWithFiles | null = null

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue

    // 提交头行：包含 NULL 分隔符
    if (line.includes('\x00')) {
      const parts = line.split('\x00')
      if (parts.length >= 6) {
        current = {
          hash: parts[0],
          shortHash: parts[1],
          author: parts[2],
          email: parts[3],
          date: parts[4],
          message: parts[5],
          files: [],
        }
        commits.push(current)
      }
      continue
    }

    // numstat 行: additions\tdeletions\tpath
    if (current && line.includes('\t')) {
      const parts = line.split('\t')
      if (parts.length >= 3) {
        const additions = parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0
        const deletions = parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0
        const filePath = parts[2]

        // 处理重命名: "old => new" 或 "{old => new}"
        let changeType = 'M'
        if (additions > 0 && deletions === 0) changeType = 'A'
        if (filePath.includes(' => ')) changeType = 'R'

        current.files.push({ filePath, changeType, additions, deletions })
      }
    }
  }

  return commits
}

/**
 * 扫描分支列表
 */
export function scanBranches(rootPath: string): BranchInfo[] {
  const branches: BranchInfo[] = []

  // 本地分支: * main, feature/xxx
  const localRaw = runGit('branch --format=%(refname:short)%00%(objectname:short)%00%(HEAD)', rootPath)
  if (localRaw) {
    for (const line of localRaw.split('\n')) {
      if (!line.trim()) continue
      const parts = line.split('\x00')
      if (parts.length >= 3) {
        branches.push({
          name: parts[0],
          isCurrent: parts[2] === '*',
          isRemote: false,
          headHash: parts[1],
        })
      }
    }
  }

  // 远程分支: origin/main, origin/feature/xxx
  const remoteRaw = runGit('branch -r --format=%(refname:short)%00%(objectname:short)', rootPath)
  if (remoteRaw) {
    for (const line of remoteRaw.split('\n')) {
      if (!line.trim()) continue
      // 跳过 HEAD 指针
      if (line.includes('HEAD ->')) continue
      const parts = line.split('\x00')
      if (parts.length >= 2) {
        branches.push({
          name: parts[0],
          isCurrent: false,
          isRemote: true,
          headHash: parts[1],
        })
      }
    }
  }

  return branches
}

/**
 * 获取文件的 blame 信息
 */
export function getBlame(rootPath: string, filePath: string): BlameLine[] {
  const raw = runGit(`blame --porcelain "${filePath}"`, rootPath)
  if (!raw) return []

  const lines: BlameLine[] = []
  const commits: Record<string, { hash: string; author: string; date: string }> = {}
  let currentHash = ''
  let currentLine = 0

  for (const line of raw.split('\n')) {
    // 提交头行: 40-char hash orig-line final-line [count]
    const headerMatch = line.match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)/)
    if (headerMatch) {
      currentHash = headerMatch[1]
      currentLine = parseInt(headerMatch[3], 10)
      if (!commits[currentHash]) {
        commits[currentHash] = { hash: currentHash.slice(0, 8), author: '', date: '' }
      }
      continue
    }

    // 作者行
    if (line.startsWith('author ')) {
      if (commits[currentHash]) commits[currentHash].author = line.slice(7)
      continue
    }

    // 时间行
    if (line.startsWith('author-time ')) {
      if (commits[currentHash]) {
        const ts = parseInt(line.slice(12), 10)
        commits[currentHash].date = new Date(ts * 1000).toISOString().slice(0, 10)
      }
      continue
    }

    // 内容行（以 \t 开头）
    if (line.startsWith('\t')) {
      const info = commits[currentHash]
      if (info) {
        lines.push({
          line: currentLine,
          hash: info.hash,
          author: info.author,
          date: info.date,
          content: line.slice(1),
        })
      }
    }
  }

  return lines
}

/**
 * 获取两个提交之间的 diff 概要
 */
export function getDiffStat(rootPath: string, hash1: string, hash2: string): FileChange[] {
  const raw = runGit(`diff --numstat ${hash1} ${hash2}`, rootPath)
  if (!raw) return []

  const changes: FileChange[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length >= 3) {
      changes.push({
        filePath: parts[2],
        changeType: 'M',
        additions: parts[0] === '-' ? 0 : parseInt(parts[0], 10) || 0,
        deletions: parts[1] === '-' ? 0 : parseInt(parts[1], 10) || 0,
      })
    }
  }

  return changes
}
