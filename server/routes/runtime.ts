import { Router } from 'express'
import { CodeRuntime } from '../runtime/runtimes/code/index.js'
import { GitRuntime } from '../runtime/runtimes/git/index.js'
import { runtimeManager } from '../runtime/index.js'
import { setCodeRuntime, setGitRuntime } from './chat.js'
import { setCodeRuntimeForAction } from './action.js'

const router = Router()

// 全局 Runtime 实例
const codeRuntime = new CodeRuntime()
const gitRuntime = new GitRuntime()

// 注册到 runtimeManager（供 pipeline.ts 使用）
// 先注销默认的空实例，再注册真实的
try { runtimeManager.unregister('code') } catch {}
try { runtimeManager.unregister('git') } catch {}
runtimeManager.register(codeRuntime)
runtimeManager.register(gitRuntime)

setCodeRuntime(codeRuntime)       // 共享给 chat.ts
setGitRuntime(gitRuntime)         // 共享给 chat.ts
setCodeRuntimeForAction(codeRuntime) // 共享给 action.ts

let codeInitialized = false
let gitInitialized = false

async function ensureCodeInit() {
  if (!codeInitialized) {
    await codeRuntime.initialize()
    codeInitialized = true
  }
}

async function ensureGitInit() {
  if (!gitInitialized) {
    await gitRuntime.initialize()
    gitInitialized = true
  }
}

// ═══════════════════════════════════════════════════════
// Code Runtime 路由
// ═══════════════════════════════════════════════════════

router.post('/index', async (req, res) => {
  try {
    const { rootPath } = req.body
    if (!rootPath) {
      res.status(400).json({ error: 'rootPath is required' })
      return
    }

    await ensureCodeInit()
    await ensureGitInit()

    // 异步索引，立即返回
    res.json({ success: true, message: 'Indexing started' })

    // 后台并行执行索引
    codeRuntime.index(rootPath).then(() => {
      console.log(`[Runtime] Code indexing complete: ${rootPath}`)
    }).catch((err) => {
      console.error(`[Runtime] Code indexing failed:`, err)
    })

    gitRuntime.index(rootPath).then(() => {
      console.log(`[Runtime] Git indexing complete: ${rootPath}`)
    }).catch((err) => {
      console.error(`[Runtime] Git indexing failed:`, err)
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/index-sync', async (req, res) => {
  try {
    const { rootPath } = req.body
    if (!rootPath) {
      res.status(400).json({ error: 'rootPath is required' })
      return
    }

    await ensureCodeInit()
    await ensureGitInit()

    const [codeResult, gitResult] = await Promise.allSettled([
      codeRuntime.index(rootPath),
      gitRuntime.index(rootPath),
    ])

    res.json({
      success: codeResult.status === 'fulfilled',
      message: gitResult.status === 'fulfilled' ? 'Indexing complete' : 'Code indexing complete; Git unavailable or failed',
      code: codeResult.status === 'fulfilled'
        ? { success: true, state: codeRuntime.getIndexState() }
        : { success: false, error: codeResult.reason?.message ?? String(codeResult.reason), state: codeRuntime.getIndexState() },
      git: gitResult.status === 'fulfilled'
        ? { success: true, state: gitRuntime.getIndexState() }
        : { success: false, error: gitResult.reason?.message ?? String(gitResult.reason), state: gitRuntime.getIndexState() },
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.post('/query', async (req, res) => {
  try {
    const { type, ...params } = req.body
    if (!type) {
      res.status(400).json({ error: 'query type is required' })
      return
    }

    await ensureCodeInit()
    const result = await codeRuntime.search({ type, ...params })
    res.json(result)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

router.get('/status', (_req, res) => {
  res.json({
    code: { status: codeRuntime.status, state: codeRuntime.getIndexState(), capabilities: codeRuntime.getCapabilities() },
    git: { status: gitRuntime.status, state: gitRuntime.getIndexState(), capabilities: gitRuntime.getCapabilities() },
  })
})

// ═══════════════════════════════════════════════════════
// Git Runtime 路由
// ═══════════════════════════════════════════════════════

router.post('/git/query', async (req, res) => {
  try {
    const { type, ...params } = req.body
    if (!type) {
      res.status(400).json({ error: 'query type is required' })
      return
    }

    await ensureGitInit()
    const result = await gitRuntime.search({ type, ...params })
    res.json(result)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
