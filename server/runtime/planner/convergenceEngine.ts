/**
 * ConvergenceEngine — 基于全局证据图的竞争因果候选生成
 *
 * 输入：MergedEvidence（来自 EvidenceMerger）
 * 输出：ConvergenceResult（竞争因果空间）
 *
 * 职责：
 *   1. Grouping — 基于全局证据图分组
 *   2. Labeling — 定性标记（strong/medium/weak/unsupported）
 *   3. Causal Boundary — 跨变量的排除理由
 *   4. Gap Detection — 阻止收敛的缺口
 *
 * 不做的：
 *   - 不做数值打分
 *   - 不删除候选
 *   - 不做最终因果判断
 */

import type {
  ConvergenceCandidate,
  ConvergenceResult,
  CausalBoundary,
  CandidateStrength,
  MergedEvidence,
  EvidenceNode,
  EvidenceNodeType,
  EvidenceGap,
} from './types.js'

// ─── 候选分组 ──────────────────────────────────────────

interface RawCandidate {
  id: string
  hypothesis: string
  evidence: EvidenceNode[]
  gaps: EvidenceGap[]
  strength: CandidateStrength
  boundaries: CausalBoundary[]
  falsifiableCondition?: string
}

/** 从全局证据图中分组出竞争因果候选 */
function groupCandidates(evidence: MergedEvidence): RawCandidate[] {
  const nodes = evidence.nodes
  const blackBoxes = evidence.blackBoxes
  const gaps = evidence.gaps

  const candidates: RawCandidate[] = []

  // ── 候选 1: 转换/计算逻辑错误 ──
  const transformNodes = nodes.filter(n =>
    n.type === 'transform_call' || n.type === 'variable_assignment',
  )
  const hasMissingTransform = gaps.some(g => g.kind === 'missing-transform')

  if (transformNodes.length > 0 || hasMissingTransform) {
    // 检查是否有 display/symptom 证据 → 形成闭环 → strong
    const hasDisplay = nodes.some(n => n.type === 'display' || n.type === 'symptom')
    const hasData = nodes.some(n => n.type === 'data_source' || n.type === 'variable_definition')

    candidates.push({
      id: 'transform-bug',
      hypothesis: '转换/计算逻辑错误',
      evidence: transformNodes,
      gaps: gaps.filter(g => g.kind === 'missing-transform'),
      strength: hasDisplay && hasData && transformNodes.length > 0 ? 'strong' : 'medium',
      boundaries: buildTransformBoundaries(transformNodes, evidence),
      falsifiableCondition: '如果转换函数的实现与证据中的调用点一致，则此假设不成立',
    })
  }

  // ── 候选 2: 数据来源/单位不匹配 ──
  const dataSourceNodes = nodes.filter(n => n.type === 'data_source')
  const hasMissingData = gaps.some(g => g.kind === 'missing-data-source')

  if (dataSourceNodes.length > 0 || hasMissingData) {
    const hasDisplay = nodes.some(n => n.type === 'display' || n.type === 'symptom')
    const hasTransform = nodes.some(n => n.type === 'transform_call')

    candidates.push({
      id: 'data-source',
      hypothesis: '数据来源/单位不匹配',
      evidence: dataSourceNodes,
      gaps: gaps.filter(g => g.kind === 'missing-data-source'),
      strength: hasDisplay && hasTransform ? 'strong' : 'medium',
      boundaries: buildDataSourceBoundaries(dataSourceNodes, evidence),
      falsifiableCondition: '如果数据来源被证实与 UI 单位一致，则此假设不成立',
    })
  }

  // ── 候选 3: UI 展示/语义映射问题 ──
  const displayNodes = nodes.filter(n => n.type === 'display' || n.type === 'symptom')
  const hasMissingSemantic = gaps.some(g => g.kind === 'missing-semantic')

  if (displayNodes.length > 0 || hasMissingSemantic) {
    const hasData = nodes.some(n => n.type === 'data_source' || n.type === 'variable_definition')

    candidates.push({
      id: 'semantic-display',
      hypothesis: 'UI 展示/语义映射问题',
      evidence: displayNodes,
      gaps: gaps.filter(g => g.kind === 'missing-semantic'),
      strength: hasData ? 'medium' : 'weak',
      boundaries: buildDisplayBoundaries(displayNodes, evidence),
      falsifiableCondition: '如果 UI 展示逻辑与数据语义一致，则此假设不成立',
    })
  }

  // ── 候选 4: 黑盒函数（有调用点但无实现） ──
  if (blackBoxes.length > 0) {
    candidates.push({
      id: 'black-box',
      hypothesis: `黑盒函数 ${blackBoxes.map(b => b.name).join(', ')} 逻辑未知`,
      evidence: blackBoxes.flatMap(b => b.callSites),
      gaps: blackBoxes.map(b => ({
        target: b.name,
        kind: 'missing-transform' as const,
        reason: `${b.name} 有调用点但无实现代码（BLACK BOX），无法验证转换逻辑`,
        retrievalHint: `通过 TraversalEngine 或文件搜索查找 ${b.name} 的定义`,
      })),
      strength: 'weak',
      boundaries: [],
      falsifiableCondition: '如果能获取黑盒函数的实现并验证其逻辑正确性',
    })
  }

  // ── 兜底 ──
  if (candidates.length === 0) {
    candidates.push({
      id: 'unknown',
      hypothesis: '未知（证据不足）',
      evidence: [],
      gaps,
      strength: 'unsupported',
      boundaries: [],
    })
  }

  return candidates
}

/** 转换候选的排除边界 */
function buildTransformBoundaries(
  evidence: EvidenceNode[],
  merged: MergedEvidence,
): CausalBoundary[] {
  const boundaries: CausalBoundary[] = []

  // 如果转换证据链完整 → 排除数据源问题
  const hasDisplay = merged.nodes.some(n => n.type === 'display' || n.type === 'symptom')
  const hasData = merged.nodes.some(n => n.type === 'data_source')

  if (hasDisplay && hasData && evidence.length > 0) {
    boundaries.push({
      excludes: 'data-source',
      rationale: '转换逻辑有证据链且数据来源和 UI 展示均有明确证据，纯数据源问题的可能性降低',
      evidenceRefs: evidence.map(n => n.id),
    })
  }

  // 如果有黑盒 → 说明转换问题可能是黑盒而非 bug
  const hasBlackBox = merged.blackBoxes.length > 0
  if (hasBlackBox) {
    boundaries.push({
      excludes: 'black-box',
      rationale: '转换逻辑错误和数据源不匹配都可能源于黑盒函数，需要进一步确认',
      evidenceRefs: evidence.map(n => n.id),
    })
  }

  return boundaries
}

/** 数据源候选的排除边界 */
function buildDataSourceBoundaries(
  evidence: EvidenceNode[],
  merged: MergedEvidence,
): CausalBoundary[] {
  const boundaries: CausalBoundary[] = []

  const hasDisplay = merged.nodes.some(n => n.type === 'display' || n.type === 'symptom')
  const hasTransform = merged.nodes.some(n => n.type === 'transform_call')

  if (hasDisplay && hasTransform && evidence.length > 0) {
    boundaries.push({
      excludes: 'semantic-display',
      rationale: '数据来源有明确证据且有转换逻辑和 UI 展示，纯展示问题的可能性降低',
      evidenceRefs: evidence.map(n => n.id),
    })
  }

  return boundaries
}

/** 展示候选的排除边界 */
function buildDisplayBoundaries(
  evidence: EvidenceNode[],
  merged: MergedEvidence,
): CausalBoundary[] {
  const boundaries: CausalBoundary[] = []

  const hasData = merged.nodes.some(n => n.type === 'data_source' || n.type === 'variable_definition')

  if (hasData && evidence.length > 0) {
    boundaries.push({
      excludes: 'data-source',
      rationale: 'UI 展示层有明确证据且有数据来源，纯展示问题的可能性降低',
      evidenceRefs: evidence.map(n => n.id),
    })
  }

  return boundaries
}

/** 找出阻止收敛的主要缺口 */
function findBlockingGaps(candidates: RawCandidate[]): string[] {
  const blocking: string[] = []
  for (const c of candidates) {
    if (c.strength !== 'strong') {
      for (const gap of c.gaps) {
        blocking.push(gap.reason)
      }
    }
  }
  return [...new Set(blocking)]
}

// ─── 主入口 ────────────────────────────────────────────

export class ConvergenceEngine {
  /**
   * 运行收敛引擎。
   *
   * 输入：MergedEvidence（来自 EvidenceMerger）
   * 输出：ConvergenceResult（竞争因果空间）
   */
  run(merged: MergedEvidence): ConvergenceResult {
    // Step 1: 分组
    const rawCandidates = groupCandidates(merged)

    // Step 2: 排序（strong > medium > weak > unsupported）
    const strengthOrder: Record<CandidateStrength, number> = {
      strong: 4,
      medium: 3,
      weak: 2,
      unsupported: 1,
    }
    rawCandidates.sort((a, b) => strengthOrder[b.strength] - strengthOrder[a.strength])

    // Step 3: 组装 ConvergenceCandidate
    const candidates: ConvergenceCandidate[] = rawCandidates.map(c => ({
      id: c.id,
      hypothesis: c.hypothesis,
      evidenceRefs: c.evidence.map(n => n.id),
      strength: c.strength,
      gaps: c.gaps.map(g => g.reason),
      boundaries: c.boundaries,
      falsifiableCondition: c.falsifiableCondition,
    }))

    // Step 4: 判断证据充分性
    const sufficientEvidence = candidates.some(c => c.strength === 'strong')

    // Step 5: 找 blocking gaps
    const blockingGaps = findBlockingGaps(rawCandidates)

    return {
      candidates,
      sufficientEvidence,
      blockingGaps: blockingGaps.length > 0 ? blockingGaps : ['无明显阻塞缺口'],
    }
  }
}
