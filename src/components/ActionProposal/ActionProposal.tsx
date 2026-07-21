import { useState, useEffect, useMemo } from 'react'
import {
  FileCode,
  CheckCircle,
  RotateCcw,
  Loader2,
  GitBranch,
  Zap,
  ShieldCheck,
  AlertTriangle,
  Info
} from 'lucide-react'
import { diffLines } from 'diff'
import { useDraftStore } from '@/stores/draftStore'
import { actionApi } from '@/utils/api'
import type { ActionProposal as ActionProposalType } from '@/types'
import styles from './ActionProposal.module.scss'

// ─── Diff 计算工具 ───

interface DiffLine {
  type: 'context' | 'removed' | 'added'
  content: string
  lineNum?: number
}

interface DiffHunk {
  beforeStart: number
  afterStart: number
  lines: DiffLine[]
}

/**
 * 计算两个文本的 diff，返回裁剪后的代码片段
 * 使用 diff 库的 LCS 算法，正确处理行插入/删除导致的行号偏移
 */
function computeDiff(before: string, after: string, contextLines = 3): DiffHunk[] {
  const changes = diffLines(before, after)

  // 展开为带行号的 DiffLine[]
  const allLines: DiffLine[] = []
  let beforeLine = 1
  let afterLine = 1

  for (const part of changes) {
    const lines = part.value.split('\n')
    // diffLines 末尾可能产生空字符串（因为尾部换行）
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()

    if (part.added) {
      for (const line of lines) {
        allLines.push({ type: 'added', content: line, lineNum: afterLine++ })
      }
    } else if (part.removed) {
      for (const line of lines) {
        allLines.push({ type: 'removed', content: line, lineNum: beforeLine++ })
      }
    } else {
      for (const line of lines) {
        allLines.push({ type: 'context', content: line, lineNum: beforeLine })
        beforeLine++
        afterLine++
      }
    }
  }

  // 找到变更行索引，按 contextLines 扩展为 hunk
  const changedIndices: number[] = []
  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i].type !== 'context') changedIndices.push(i)
  }

  if (changedIndices.length === 0) return []

  // 合并相邻变更区域为 hunk
  const hunks: DiffHunk[] = []
  let hunkStart = Math.max(0, changedIndices[0] - contextLines)
  let hunkEnd = changedIndices[0]

  for (let ci = 1; ci < changedIndices.length; ci++) {
    const idx = changedIndices[ci]
    if (idx - hunkEnd <= contextLines * 2 + 1) {
      hunkEnd = idx
    } else {
      hunks.push(buildHunkFromLines(allLines, hunkStart, Math.min(allLines.length - 1, hunkEnd + contextLines)))
      hunkStart = Math.max(0, idx - contextLines)
      hunkEnd = idx
    }
  }
  hunks.push(buildHunkFromLines(allLines, hunkStart, Math.min(allLines.length - 1, hunkEnd + contextLines)))

  return hunks
}

function buildHunkFromLines(allLines: DiffLine[], start: number, end: number): DiffHunk {
  const lines = allLines.slice(start, end + 1)
  // 找 hunk 内第一个 context 行的行号作为 beforeStart/afterStart
  let beforeStart = 1
  let afterStart = 1
  for (const l of lines) {
    if (l.type === 'context' || l.type === 'removed') { beforeStart = l.lineNum ?? 1; break }
  }
  for (const l of lines) {
    if (l.type === 'context' || l.type === 'added') { afterStart = l.lineNum ?? 1; break }
  }
  return { beforeStart, afterStart, lines }
}

/**
 * 分离 before 和 after 行
 */
function splitDiffLines(lines: DiffLine[]): { before: DiffLine[]; after: DiffLine[] } {
  const before: DiffLine[] = []
  const after: DiffLine[] = []

  for (const line of lines) {
    if (line.type === 'removed' || line.type === 'context') {
      before.push(line)
    }
    if (line.type === 'added' || line.type === 'context') {
      after.push(line)
    }
  }

  return { before, after }
}

interface Props {
  action: ActionProposalType
  onUpdate: (action: ActionProposalType) => void
  onCancel?: () => void
}

const RISK_CONFIG = {
  low: { label: 'Low', color: '#4ade80' },
  medium: { label: 'Medium', color: '#fbbf24' },
  high: { label: 'High', color: '#f87171' },
}

export default function ActionProposal({ action, onUpdate, onCancel }: Props) {
  const [loading, setLoading] = useState(false)
  const [selectedFile, setSelectedFile] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { projectFolder } = useDraftStore()

  const isApplied = action.status === 'applied'
  const isRolledBack = action.status === 'rolled_back'
  const isPending = action.status === 'pending'
  const risk = RISK_CONFIG[action.risk]

  // 默认选中第一个文件
  useEffect(() => {
    if (action.files.length > 0 && !selectedFile) {
      setSelectedFile(action.files[0])
    }
  }, [action.files])

  const handleApply = async () => {
    if (!projectFolder?.folderPath) return
    setLoading(true)
    setError(null)
    try {
      if (isFix) {
        // fix 模式：CodeEdit 精确替换
        const res = await actionApi.applyPatches(
          projectFolder.folderPath,
          action.diffs.map(d => ({ filePath: d.filePath, edits: d.edits }))
        )
        if (res.success) {
          onUpdate({ ...action, status: 'applied' })
        } else {
          setError(`应用失败：${res.errors.join('；') || '未能匹配到可替换代码'}`)
        }
      } else {
        // rename 模式：通过服务端 plan
        const res = await actionApi.apply(projectFolder.folderPath, action.planId)
        if (res.success) {
          onUpdate({ ...action, status: 'applied' })
        } else {
          setError(`应用失败：${res.errors.join('；') || '服务端未返回具体错误'}`)
        }
      }
    } catch (err) {
      console.error('[ActionProposal] apply failed:', err)
      setError(`应用失败：${err instanceof Error ? err.message : '未知错误'}`)
    } finally {
      setLoading(false)
    }
  }

  const handleRollback = async () => {
    if (!projectFolder?.folderPath) return
    setLoading(true)
    setError(null)
    try {
      if (isFix) {
        // fix 模式：把原始 edits 交给后端，后端统一反转撤销
        const res = await actionApi.rollbackPatches(
          projectFolder.folderPath,
          action.diffs.map(d => ({ filePath: d.filePath, edits: d.edits }))
        )
        if (res.success) {
          onUpdate({ ...action, status: 'rolled_back' })
        } else {
          setError(`回滚失败：${res.errors.join('；') || '未能匹配到已应用代码'}`)
        }
      } else {
        // rename 模式：通过服务端 plan
        const res = await actionApi.rollback(projectFolder.folderPath, action.planId)
        if (res.success) {
          onUpdate({ ...action, status: 'rolled_back' })
        } else {
          setError(`回滚失败：${res.errors.join('；') || '服务端未返回具体错误'}`)
        }
      }
    } catch (err) {
      console.error('[ActionProposal] rollback failed:', err)
      setError(`回滚失败：${err instanceof Error ? err.message : '未知错误'}`)
    } finally {
      setLoading(false)
    }
  }

  // 获取选中文件的 diff
  const selectedDiff = selectedFile
    ? action.diffs.find(d => d.filePath === selectedFile)
    : null

  // 计算裁剪后的 diff hunks
  const diffHunks = useMemo(() => {
    if (!selectedDiff) return []
    return computeDiff(selectedDiff.before, selectedDiff.after)
  }, [selectedDiff])

  // 计算每个文件的变更点数
  const getChangeCount = (filePath: string) => {
    const diff = action.diffs.find(d => d.filePath === filePath)
    if (!diff) return 0
    const hunks = computeDiff(diff.before, diff.after)
    let count = 0
    for (const hunk of hunks) {
      count += hunk.lines.filter(l => l.type === 'removed' || l.type === 'added').length
    }
    return count
  }

  // 状态文本
  const getStatusText = () => {
    switch (action.status) {
      case 'applied': return '已应用'
      case 'rolled_back': return '已回滚'
      default: return '待确认'
    }
  }

  const getStatusClass = () => {
    switch (action.status) {
      case 'applied': return styles.applied
      case 'rolled_back': return styles.rolledBack
      default: return styles.pending
    }
  }

  const isFix = action.source === 'fix'

  return (
    <div className={styles.proposal}>
      {/* Header: 修复建议 或 Rename 信息 */}
      <div className={styles.header}>
        <div className={styles.titleRow}>
          <span className={styles.titleLabel}>{isFix ? 'Fix Proposal' : 'Rename Symbol'}</span>
          <span className={`${styles.riskBadge} ${styles[action.risk]}`}>
            <ShieldCheck size={12} />
            {risk.label} Risk
          </span>
        </div>
        {isFix ? (
          <div className={styles.renameInfo}>
            <span className={styles.newName}>{action.summary || '修复建议'}</span>
          </div>
        ) : (
          <div className={styles.renameInfo}>
            <span className={styles.oldName}>{action.oldName}</span>
            <span className={styles.arrow}>→</span>
            <span className={styles.newName}>{action.newName}</span>
          </div>
        )}
      </div>

      {/* 核心统计（rename 模式显示定义/引用/文件，fix 模式只显示文件数） */}
      <div className={styles.statsBar}>
        {action.definitions != null && (
          <div className={styles.statItem}>
            <span className={styles.statValue}>{action.definitions}</span>
            <span className={styles.statLabel}>定义</span>
          </div>
        )}
        {action.references != null && (
          <div className={styles.statItem}>
            <span className={styles.statValue}>{action.references}</span>
            <span className={styles.statLabel}>引用</span>
          </div>
        )}
        <div className={styles.statItem}>
          <span className={styles.statValue}>{action.files.length}</span>
          <span className={styles.statLabel}>文件</span>
        </div>
      </div>

      {/* 风险评估（数据化） */}
      <div className={styles.riskSection}>
        <div className={styles.riskTitle}>
          <Info size={13} />
          风险评估
        </div>
        <div className={styles.riskGrid}>
          <div className={styles.riskMetric}>
            <span className={styles.riskMetricLabel}>影响文件</span>
            <span className={styles.riskMetricValue}>{action.files.length}</span>
          </div>
          {action.definitions != null && action.references != null && (
            <div className={styles.riskMetric}>
              <span className={styles.riskMetricLabel}>总修改点</span>
              <span className={styles.riskMetricValue}>{action.definitions + action.references}</span>
            </div>
          )}
        </div>
        {action.riskReasons && action.riskReasons.length > 0 && (
          <div className={styles.riskReasons}>
            {action.riskReasons.map((reason, i) => (
              <div key={i} className={styles.riskReason}>
                <ShieldCheck size={13} className={styles.checkIcon} />
                <span>{reason}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 文件列表 */}
      <div className={styles.fileSection}>
        <div className={styles.fileSectionHeader}>
          <span className={styles.fileSectionTitle}>影响文件</span>
        </div>
        <div className={styles.fileList}>
          {action.files.map((filePath) => {
            const changeCount = getChangeCount(filePath)
            return (
              <div
                key={filePath}
                className={`${styles.fileItem} ${selectedFile === filePath ? styles.active : ''}`}
                onClick={() => setSelectedFile(filePath)}
              >
                <FileCode size={14} className={styles.fileIcon} />
                <span className={styles.filePath}>{filePath}</span>
                <span className={styles.fileChangeCount}>{changeCount} 处</span>
              </div>
            )
          })}
        </div>
      </div>

      {/* Diff 视图（裁剪后的代码片段） */}
      {selectedDiff && diffHunks.length > 0 && (
        <div className={styles.diffSection}>
          <div className={styles.diffSectionHeader}>
            <span className={styles.diffSectionTitle}>修改预览</span>
            <span className={styles.diffHunkCount}>{diffHunks.length} 处变更</span>
          </div>
          {diffHunks.map((hunk, hunkIdx) => {
            const { before, after } = splitDiffLines(hunk.lines)
            return (
              <div key={hunkIdx} className={styles.diffHunk}>
                <div className={styles.diffView}>
                  <div className={styles.diffSide}>
                    <div className={`${styles.diffLabel} ${styles.before}`}>
                      <GitBranch size={11} />
                      Before
                    </div>
                    <div className={styles.diffCode}>
                      {before.map((line, i) => (
                        <div
                          key={i}
                          className={`${styles.diffLine} ${line.type === 'removed' ? styles.diffLineRemoved : ''}`}
                        >
                          <span className={styles.diffLineNum}>{line.lineNum}</span>
                          <span className={styles.diffLineContent}>{line.content || ' '}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                  <div className={styles.diffSide}>
                    <div className={`${styles.diffLabel} ${styles.after}`}>
                      <Zap size={11} />
                      After
                    </div>
                    <div className={styles.diffCode}>
                      {after.map((line, i) => (
                        <div
                          key={i}
                          className={`${styles.diffLine} ${line.type === 'added' ? styles.diffLineAdded : ''}`}
                        >
                          <span className={styles.diffLineNum}>{line.lineNum}</span>
                          <span className={styles.diffLineContent}>{line.content || ' '}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      )}

      {/* 状态栏 */}
      <div className={styles.statusBar}>
        <span className={`${styles.statusBadge} ${getStatusClass()}`}>
          {isApplied && <CheckCircle size={13} />}
          {isRolledBack && <RotateCcw size={13} />}
          {isPending && <AlertTriangle size={13} />}
          {getStatusText()}
        </span>
        {isApplied && (
          <button className={styles.rollbackBtn} onClick={handleRollback} disabled={loading}>
            {loading ? (
              <Loader2 size={14} className={styles.spin} />
            ) : (
              <>
                <RotateCcw size={13} />
                回滚
              </>
            )}
          </button>
        )}
      </div>
      {error && <div className={styles.errorMessage}>{error}</div>}

      {/* 操作按钮 */}
      {isPending && (
        <div className={styles.actions}>
          <button className={styles.cancelBtn} onClick={onCancel} disabled={loading}>
            取消
          </button>
          <button className={styles.applyBtn} onClick={handleApply} disabled={loading}>
            {loading ? (
              <Loader2 size={14} className={styles.spin} />
            ) : (
              <>
                <Zap size={14} />
                应用修改
              </>
            )}
          </button>
        </div>
      )}
    </div>
  )
}
