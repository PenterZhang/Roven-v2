/**
 * EvidenceMerger — 全局证据合并层
 *
 * 职责：
 *   1. 从多个 VariableKnowledge 中提取证据节点
 *   2. 分配全局唯一 ID（E-001, E-002...）
 *   3. 建立跨变量关联边
 *   4. 标记黑盒函数（有调用点但无实现）
 *
 * 不做：
 *   - 不做因果推理（留给 ConvergenceEngine）
 *   - 不做候选生成（留给 ConvergenceEngine）
 *   - 不做打分（留给 ConvergenceEngine）
 */

import type {
  EvidenceNode,
  EvidenceEdge,
  MergedEvidence,
  EvidenceNodeType,
  EvidenceEdgeType,
  VariableKnowledge,
  EvidenceGap,
} from './types.js'

export class EvidenceMerger {
  /**
   * 合并多个 VariableKnowledge 为全局证据图。
   *
   * @param knowledge — 来自 CodeRuntime.traceVariable（可能多个变量）
   * @returns MergedEvidence（全局证据图）
   */
  merge(knowledge: VariableKnowledge[]): MergedEvidence {
    const nodes: EvidenceNode[] = []
    const edges: EvidenceEdge[] = []
    const variables = new Set<string>()
    const blackBoxCalls: Array<{ name: string; callSite: EvidenceNode }> = []
    let counter = 0

    // 收集所有变量名，用于跨变量关联
    const varNames = knowledge.map(k => k.name)

    for (const k of knowledge) {
      variables.add(k.name)
      counter = this.mergeDataFlow(k, nodes, counter)
      counter = this.mergeSemanticFlow(k, nodes, counter)
      counter = this.mergeGaps(k, nodes, edges, counter)

      // 从 primaryReads 中检测 transform 调用
      if (k.primaryReads) {
        for (const read of k.primaryReads) {
          if (read.context === 'call' && read.code) {
            const callName = this.extractCallName(read.code)
            if (callName) {
              blackBoxCalls.push({
                name: callName,
                callSite: this.makeNode(nodes, counter++, {
                  type: 'transform_call',
                  variable: k.name,
                  location: { file: read.file, line: read.line },
                  expr: read.context,
                  code: read.code,
                  note: `变量 ${k.name} 被传入函数 ${callName}()`,
                }),
              })
            }
          }
        }
      }
    }

    // 检测黑盒：有调用点但找不到对应 transform 证据
    const callTargets = new Set(blackBoxCalls.map(b => b.name))
    const transformVars = new Set(nodes.filter(n => n.type === 'transform_call').map(n => n.variable))

    // 构建变量间的关联边
    for (const node of nodes) {
      // 如果节点引用了另一个变量名 → 建立 depends_on 边
      const referencedVars = this.extractReferencedVars(node.expr || '', varNames)
      for (const refVar of referencedVars) {
        if (refVar === node.variable) continue // 跳过自身
        const targetNode = nodes.find(n => n.variable === refVar)
        if (targetNode) {
          edges.push({
            from: targetNode.id,
            to: node.id,
            type: 'depends_on',
            rationale: `${refVar} → ${node.variable}: ${node.note || ''}`,
          })
        }
      }
    }

    // 按变量分组，建立 sequential 边
    const varGroups = this.groupByVariable(nodes, varNames)
    for (const varName of varNames) {
      const varNodes = varGroups[varName]
      for (let i = 0; i < varNodes.length - 1; i++) {
        edges.push({
          from: varNodes[i].id,
          to: varNodes[i + 1].id,
          type: 'assigns',
          rationale: `同一变量 ${varName} 的连续证据节点`,
        })
      }
    }

    // 构建黑盒报告
    const blackBoxes: MergedEvidence['blackBoxes'] = []
    for (const bb of blackBoxCalls) {
      if (callTargets.has(bb.name)) {
        blackBoxes.push({
          name: bb.name,
          callSites: [bb.callSite],
        })
      }
    }

    // 合并缺口
    const gaps: EvidenceGap[] = []
    for (const k of knowledge) {
      if (k.gaps) gaps.push(...k.gaps)
    }

    // 标记黑盒缺口（有调用点但无实现）
    for (const bb of blackBoxes) {
      gaps.push({
        target: bb.name,
        kind: 'missing-transform',
        reason: `${bb.name} 有调用点但无实现代码（BLACK BOX），无法验证转换逻辑`,
        retrievalHint: `通过 TraversalEngine 或文件搜索查找 ${bb.name} 的定义`,
      })
    }

    return {
      nodes,
      edges,
      variables: Array.from(variables),
      blackBoxes,
      gaps,
    }
  }

  /** 合并 Data Flow 证据 */
  private mergeDataFlow(
    k: VariableKnowledge,
    nodes: EvidenceNode[],
    counter: number,
  ): number {
    const flow = k.dataFlow || []

    for (const node of flow) {
      let type = this.dataRoleToNodeType(node.role)

      // 如果 resolution 是 PARTIAL，升级为 gap_blackbox
      if (node.role === 'transform' && node.resolution === 'PARTIAL') {
        type = 'transform_blackbox'
      }

      nodes.push(this.makeNode(nodes, counter++, {
        type,
        variable: k.name,
        location: { file: node.file || '', line: node.line || 0 },
        expr: node.expr,
        code: node.code,
        note: node.note + (node.resolution ? ` [${node.resolution}]` : ''),
        originalRef: node.role === 'definition' ? 'D*' : `D-${node.file?.split('/').pop()}`,
      }))
    }

    return counter
  }

  /** 合并 Semantic Flow 证据 */
  private mergeSemanticFlow(
    k: VariableKnowledge,
    nodes: EvidenceNode[],
    counter: number,
  ): number {
    const flow = k.semanticFlow || []

    for (const node of flow) {
      const type = this.semanticRoleToNodeType(node.role)
      nodes.push(this.makeNode(nodes, counter++, {
        type,
        variable: k.name,
        location: { file: node.file || '', line: node.line || 0 },
        expr: node.expr,
        code: node.code,
        note: node.note,
        originalRef: node.role === 'symptom' ? 'S*' : `S-${node.file?.split('/').pop()}`,
      }))
    }

    return counter
  }

  /** 合并 Gaps 为证据节点 */
  private mergeGaps(
    k: VariableKnowledge,
    nodes: EvidenceNode[],
    edges: EvidenceEdge[],
    counter: number,
  ): number {
    const gaps = k.gaps || []

    for (const gap of gaps) {
      const nodeType = gap.kind === 'missing-data-source' ? 'gap_missing' :
        gap.kind === 'missing-transform' ? 'gap_missing' :
          gap.kind === 'missing-semantic' ? 'gap_missing' : 'gap_missing'

      const node = this.makeNode(nodes, counter++, {
        type: nodeType,
        variable: k.name,
        location: { file: '', line: 0 },
        note: gap.reason,
        originalRef: `G-${gap.kind}`,
      })

      // gap 节点连接到对应变量
      const varDefNode = nodes.find(n => n.variable === k.name && n.type === 'variable_definition')
      if (varDefNode) {
        edges.push({
          from: varDefNode.id,
          to: node.id,
          type: 'assigns',
          rationale: `${k.name} 存在 ${gap.kind} 缺口`,
        })
      }
    }

    return counter
  }

  /** 分配全局唯一 ID */
  private makeNode(
    existing: EvidenceNode[],
    counter: number,
    base: Omit<EvidenceNode, 'id'>,
  ): EvidenceNode {
    return {
      id: `E-${String(counter + 1).padStart(3, '0')}`,
      ...base,
    }
  }

  /** Data Flow role → EvidenceNodeType */
  private dataRoleToNodeType(role: EvidenceFlowNode['role']): EvidenceNodeType {
    switch (role) {
      case 'definition': return 'variable_definition'
      case 'source': return 'data_source'
      case 'assignment': return 'variable_assignment'
      case 'transform': return 'transform_call'
      case 'consumer': return 'consumer'
      default: return 'consumer'
    }
  }

  /** Semantic Flow role → EvidenceNodeType */
  private semanticRoleToNodeType(role: EvidenceFlowNode['role']): EvidenceNodeType {
    switch (role) {
      case 'display': return 'display'
      case 'symptom': return 'symptom'
      case 'consumer': return 'consumer'
      default: return 'consumer'
    }
  }

  /** 从表达式中提取函数调用名 */
  private extractCallName(code: string): string | null {
    const match = code.match(/(\w+)\s*\(/)
    return match ? match[1] : null
  }

  /** 从表达式中提取引用的其他变量名 */
  private extractReferencedVars(expr: string, knownVars: string[]): string[] {
    if (!expr) return []
    const refs: string[] = []
    for (const v of knownVars) {
      if (expr.includes(v)) refs.push(v)
    }
    return refs
  }

  /** 按变量名分组节点 */
  private groupByVariable(nodes: EvidenceNode[], varNames: string[]): Record<string, EvidenceNode[]> {
    const result: Record<string, EvidenceNode[]> = {}
    for (const name of varNames) {
      result[name] = nodes.filter(n => n.variable === name)
    }
    return result
  }
}
