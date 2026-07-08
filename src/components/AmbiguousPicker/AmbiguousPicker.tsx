import { useState } from 'react'
import { MapPin, Loader2, ArrowRight } from 'lucide-react'
import { useDraftStore } from '@/stores/draftStore'
import { actionApi } from '@/utils/api'
import type { ActionAmbiguous, ActionProposal } from '@/types'
import styles from './AmbiguousPicker.module.scss'

interface Props {
  action: ActionAmbiguous
  onSelect: (proposal: ActionProposal) => void
}

const KIND_LABELS: Record<string, string> = {
  function: '函数',
  variable: '变量',
  class: '类',
  interface: '接口',
  type: '类型',
  enum: '枚举',
  import: '导入',
  parameter: '参数',
  property: '属性',
  method: '方法',
}

export default function AmbiguousPicker({ action, onSelect }: Props) {
  const [loading, setLoading] = useState<number | null>(null)
  const { projectFolder } = useDraftStore()

  const handleSelect = async (symbolId: number) => {
    if (!projectFolder?.folderPath) return
    const sym = action.symbols.find(s => s.id === symbolId)
    if (!sym) return
    setLoading(symbolId)
    try {
      const res = await actionApi.selectSymbol(projectFolder.folderPath, sym.file, sym.line, action.newName)
      if (res.success && res.data?.plan) {
        const plan = res.data.plan
        onSelect({
          type: 'proposal',
          source: 'rename',
          planId: plan.id,
          oldName: action.oldName,
          newName: action.newName,
          risk: plan.risk,
          riskReasons: plan.impact.riskReasons || [],
          definitions: plan.impact.definitions || 0,
          references: plan.impact.references || 0,
          files: plan.impact.files,
          diffs: plan.patches.map(p => ({
            filePath: p.filePath,
            before: p.originalContent,
            after: p.modifiedContent,
            edits: p.edits || [],
          })),
          status: 'pending',
        })
      }
    } catch (err) {
      console.error('[AmbiguousPicker] select failed:', err)
    } finally {
      setLoading(null)
    }
  }

  return (
    <div className={styles.picker}>
      <div className={styles.header}>
        <span className={styles.title}>
          找到 {action.symbols.length} 个 "{action.oldName}"
        </span>
        <span className={styles.subtitle}>
          选择要重命名的符号 → {action.newName}
        </span>
      </div>

      <div className={styles.list}>
        {action.symbols.map((sym) => (
          <button
            key={sym.id}
            className={styles.item}
            onClick={() => handleSelect(sym.id)}
            disabled={loading !== null}
          >
            <div className={styles.itemMain}>
              <span className={styles.kind}>
                {KIND_LABELS[sym.kind] || sym.kind}
              </span>
              <span className={styles.name}>{sym.name}</span>
            </div>
            <div className={styles.itemMeta}>
              <MapPin size={12} />
              <span className={styles.location}>
                {sym.file}:{sym.line}
              </span>
              {loading === sym.id ? (
                <Loader2 size={14} className={styles.spin} />
              ) : (
                <ArrowRight size={14} className={styles.arrow} />
              )}
            </div>
          </button>
        ))}
      </div>
    </div>
  )
}
