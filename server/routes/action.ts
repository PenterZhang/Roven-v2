import { Router } from 'express'
import { IntentClassifier } from '../runtime/actions/intentClassifier.js'
import { RenameEngine } from '../runtime/actions/renameEngine.js'
import { DiffEngine } from '../runtime/actions/diffEngine.js'
import { IntentType } from '../runtime/actions/types.js'
import { CodeRuntime } from '../runtime/runtimes/code/index.js'
import type { PatchPlan, ProposeResponse } from '../runtime/actions/types.js'

const router = Router()

// 共享的 CodeRuntime 实例（由 runtime.ts 注入）
let codeRuntime: CodeRuntime | null = null

export function setCodeRuntimeForAction(rt: CodeRuntime) {
  codeRuntime = rt
}

// ─── 内存中的 PatchPlan 存储 ───────────────────────────────

const plans = new Map<string, PatchPlan>()

// ─── Propose（合并 classify + rename）───────────────────────

/**
 * POST /api/action/propose
 * Body: { rootPath, message }
 * Returns: { intent, plan? }
 *
 * 流程：
 *   1. classifyIntent → 识别意图
 *   2. 如果是 Rename → 执行 rename → 返回 PatchPlan
 *   3. 如果是 Ambiguous → 返回候选符号列表
 *   4. 如果是 AiEdit → 返回意图（前端引导用户）
 */
router.post('/propose', async (req, res) => {
  try {
    const { rootPath, message } = req.body as { rootPath: string; message: string }

    if (!rootPath || !message) {
      res.status(400).json({ error: 'rootPath and message are required' })
      return
    }

    if (!codeRuntime) {
      res.status(500).json({ error: 'CodeRuntime not initialized' })
      return
    }

    // 1. 分类意图
    const classifier = new IntentClassifier(codeRuntime)
    const intent = await classifier.classify(rootPath, message)

    const response: ProposeResponse = { success: true, data: { intent } }

    // 2. 如果是 Rename 且有唯一符号，执行 rename
    if (intent.type === IntentType.Rename && intent.symbolFile && intent.symbolLine) {
      const renameEngine = new RenameEngine(rootPath, codeRuntime!)
      const plan = await renameEngine.rename(
        intent.symbolFile,
        intent.symbolLine,
        1, // column 从 1 开始
        intent.newName!,
      )

      plans.set(plan.id, plan)
      response.data!.plan = plan
    }

    res.json(response)
  } catch (err: any) {
    console.error('[Action] Propose failed:', err)
    res.status(500).json({ error: err.message })
  }
})

// ─── Select Symbol（歧义选择后执行 rename）──────────────────

/**
 * POST /api/action/select-symbol
 * Body: { rootPath, symbolId, newName }
 * Returns: { plan }
 *
 * 流程：
 *   1. 从 CodeRuntime 查找符号定义位置
 *   2. 执行 rename → 返回 PatchPlan
 */
router.post('/select-symbol', async (req, res) => {
  try {
    const { rootPath, symbolFile, symbolLine, newName } = req.body as {
      rootPath: string
      symbolFile: string
      symbolLine: number
      newName: string
    }

    if (!rootPath || !symbolFile || !symbolLine || !newName) {
      res.status(400).json({ error: 'rootPath, symbolFile, symbolLine, newName are required' })
      return
    }

    if (!codeRuntime) {
      res.status(500).json({ error: 'CodeRuntime not initialized' })
      return
    }

    const renameEngine = new RenameEngine(rootPath, codeRuntime)
    const plan = await renameEngine.rename(symbolFile, symbolLine, 1, newName)

    plans.set(plan.id, plan)
    res.json({ success: true, data: { plan } })
  } catch (err: any) {
    console.error('[Action] Select symbol failed:', err)
    res.status(500).json({ error: err.message })
  }
})

// ─── Apply ─────────────────────────────────────────────────

/**
 * POST /api/action/apply
 * Body: { planId }
 * Returns: { success, errors }
 *
 * 流程：
 *   1. 获取 PatchPlan
 *   2. 创建快照
 *   3. 写入文件
 *   4. 更新状态
 */
router.post('/apply', async (req, res) => {
  try {
    const { planId } = req.body as { planId: string }

    if (!planId) {
      res.status(400).json({ error: 'planId is required' })
      return
    }

    const plan = plans.get(planId)
    if (!plan) {
      res.status(404).json({ error: 'Plan not found' })
      return
    }

    if (plan.status !== 'pending') {
      res.status(400).json({ error: `Plan is already ${plan.status}` })
      return
    }

    const { rootPath } = req.body as { rootPath: string }
    if (!rootPath) {
      res.status(400).json({ error: 'rootPath is required' })
      return
    }

    const errors: string[] = []
    const fs = await import('fs/promises')
    const path = await import('path')

    // 创建快照
    const snapshotId = `snap_${Date.now()}`
    const snapshotFiles: Array<{ filePath: string; contentBefore: string }> = []

    // 写入文件
    for (const patch of plan.patches) {
      const absPath = path.resolve(rootPath, patch.filePath)

      try {
        // 保存快照
        snapshotFiles.push({
          filePath: patch.filePath,
          contentBefore: patch.originalContent,
        })

        // 确保目录存在
        await fs.mkdir(path.dirname(absPath), { recursive: true })
        await fs.writeFile(absPath, patch.modifiedContent, 'utf-8')
      } catch (err: any) {
        errors.push(`Failed to apply ${patch.filePath}: ${err.message}`)
      }
    }

    // 更新状态
    if (errors.length === 0) {
      plan.status = 'applied'
      plan.snapshotId = snapshotId

      // 保存快照到内存（未来可以持久化到 edit.db）
      plans.set(planId, plan)
    }

    res.json({ success: errors.length === 0, errors, snapshotId })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ─── Rollback ──────────────────────────────────────────────

/**
 * POST /api/action/rollback
 * Body: { planId }
 * Returns: { success, errors }
 */
router.post('/rollback', async (req, res) => {
  try {
    const { planId } = req.body as { planId: string }

    if (!planId) {
      res.status(400).json({ error: 'planId is required' })
      return
    }

    const plan = plans.get(planId)
    if (!plan) {
      res.status(404).json({ error: 'Plan not found' })
      return
    }

    if (plan.status !== 'applied') {
      res.status(400).json({ error: `Plan is ${plan.status}, cannot rollback` })
      return
    }

    const { rootPath } = req.body as { rootPath: string }
    if (!rootPath) {
      res.status(400).json({ error: 'rootPath is required' })
      return
    }

    const fs = await import('fs/promises')
    const path = await import('path')

    const errors: string[] = []

    // 恢复文件
    for (const patch of plan.patches) {
      const absPath = path.resolve(rootPath, patch.filePath)

      try {
        await fs.writeFile(absPath, patch.originalContent, 'utf-8')
      } catch (err: any) {
        errors.push(`Failed to rollback ${patch.filePath}: ${err.message}`)
      }
    }

    if (errors.length === 0) {
      plan.status = 'rolled_back'
    }

    res.json({ success: errors.length === 0, errors })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ─── Diff 预览 ─────────────────────────────────────────────

/**
 * POST /api/action/diff
 * Body: { planId }
 * Returns: { filePath, before, after }[]
 */
router.post('/diff', async (req, res) => {
  try {
    const { planId } = req.body as { planId: string }

    if (!planId) {
      res.status(400).json({ error: 'planId is required' })
      return
    }

    const plan = plans.get(planId)
    if (!plan) {
      res.status(404).json({ error: 'Plan not found' })
      return
    }

    // 返回 snippet（变更区域 ±10 行），不是完整文件
    const diffs = plan.patches.map((patch) => {
      const snippet = DiffEngine.extractSnippet(patch, 10)
      return {
        filePath: patch.filePath,
        before: snippet.before,
        after: snippet.after,
      }
    })

    res.json({ success: true, data: diffs })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// ─── Apply Patches（直接应用，用于 investigate diff 提案）──

/**
 * POST /api/action/apply-patches
 * Body: { rootPath, patches: Array<{filePath, edits: CodeEdit[]}> }
 * Returns: { success, errors }
 *
 * CodeEdit 方案：只替换变更行，不重写整个文件
 */
router.post('/apply-patches', async (req, res) => {
  try {
    const { rootPath, patches } = req.body as {
      rootPath: string
      patches: Array<{ filePath: string; edits: Array<{ oldText: string; newText: string }> }>
    }

    if (!rootPath || !patches?.length) {
      res.status(400).json({ error: 'rootPath and patches are required' })
      return
    }

    const diffEngine = new DiffEngine(rootPath)
    const errors: string[] = []

    for (const patch of patches) {
      const ok = await diffEngine.applyEditsToFile(patch.filePath, patch.edits)
      if (!ok) {
        errors.push(`Failed to apply edits to ${patch.filePath}`)
      }
    }

    res.json({ success: errors.length === 0, errors })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

/**
 * POST /api/action/rollback-patches
 * Body: { rootPath, patches: Array<{filePath, edits: CodeEdit[]}> }
 * Returns: { success, errors }
 *
 * 反转 edits（newText ↔ oldText）来撤销修改
 */
router.post('/rollback-patches', async (req, res) => {
  try {
    const { rootPath, patches } = req.body as {
      rootPath: string
      patches: Array<{ filePath: string; edits: Array<{ oldText: string; newText: string }> }>
    }

    if (!rootPath || !patches?.length) {
      res.status(400).json({ error: 'rootPath and patches are required' })
      return
    }

    const diffEngine = new DiffEngine(rootPath)
    const errors: string[] = []

    for (const patch of patches) {
      // 反转 edits：把 oldText ↔ new互换
      const reversed = patch.edits.map(e => ({ oldText: e.newText, newText: e.oldText }))
      const ok = await diffEngine.applyEditsToFile(patch.filePath, reversed)
      if (!ok) {
        errors.push(`Failed to rollback ${patch.filePath}`)
      }
    }

    res.json({ success: errors.length === 0, errors })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
