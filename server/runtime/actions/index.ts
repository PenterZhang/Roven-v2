/**
 * Action Layer 入口 v2
 *
 * 架构：
 *   ActionManager
 *   ├── IntentClassifier    # 意图分类
 *   ├── RenameEngine        # AST 级重命名（内存中）
 *   └── DiffEngine          # 变更预览
 *
 * 流程：
 *   用户输入 → classify → rename → PatchPlan → Diff UI → Apply
 */

export { IntentClassifier } from './intentClassifier.js'
export { RenameEngine } from './renameEngine.js'
export { DiffEngine } from './diffEngine.js'
export { IntentType } from './types.js'
export type {
  ConfidenceResult,
  FilePatch,
  PatchPlan,
  RiskLevel,
  ImpactAnalysis,
  EditSnapshot,
  ProposeRequest,
  ProposeResponse,
  ApplyRequest,
  RollbackRequest,
} from './types.js'

import { IntentClassifier } from './intentClassifier.js'
import { RenameEngine } from './renameEngine.js'
import { DiffEngine } from './diffEngine.js'
import type { CodeRuntime } from '../runtimes/code/index.js'
import type { PatchPlan } from './types.js'

/**
 * ActionManager
 *
 * 统一入口
 */
export class ActionManager {
  readonly classifier: IntentClassifier
  readonly rename: RenameEngine
  readonly diff: DiffEngine
  private rootPath: string
  private plans = new Map<string, PatchPlan>()

  constructor(rootPath: string, codeRuntime: CodeRuntime) {
    this.rootPath = rootPath
    this.classifier = new IntentClassifier(codeRuntime)
    this.rename = new RenameEngine(rootPath, codeRuntime)
    this.diff = new DiffEngine(rootPath)
  }

  /** 获取项目根路径 */
  getRootPath(): string {
    return this.rootPath
  }

  /** 保存 PatchPlan */
  savePlan(plan: PatchPlan): void {
    this.plans.set(plan.id, plan)
  }

  /** 获取 PatchPlan */
  getPlan(planId: string): PatchPlan | undefined {
    return this.plans.get(planId)
  }
}
