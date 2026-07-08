/**
 * Roven Runtime System
 *
 * 架构：Planner → Runtime → Tool → Data
 * Runtime 是领域服务，不是工具函数
 *
 * 用法：
 *   import { runtimeManager, CodeRuntime } from './runtime/index.js'
 *   runtimeManager.register(new CodeRuntime())
 *   await runtimeManager.initializeAll()
 *   await runtimeManager.indexAll('/path/to/project')
 */

export { RuntimeManager } from './RuntimeManager.js'
export { CodeRuntime } from './runtimes/code/index.js'
export { GitRuntime } from './runtimes/git/index.js'
export type { Runtime, Capability, Query, Action, Result, Event, EventHandler } from './types.js'

import { RuntimeManager } from './RuntimeManager.js'
import { CodeRuntime } from './runtimes/code/index.js'
import { GitRuntime } from './runtimes/git/index.js'

/** 全局 Runtime Manager 实例 */
export const runtimeManager = new RuntimeManager()

/** 注册默认 Runtimes */
runtimeManager.register(new CodeRuntime())
runtimeManager.register(new GitRuntime())
