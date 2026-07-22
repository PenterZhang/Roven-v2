import type { EvidenceFlowNode, EvidenceGap } from './types.js'

export type EvidenceGraphNodeKind =
  | 'symptom'
  | 'display'
  | 'definition'
  | 'source'
  | 'assignment'
  | 'transform'
  | 'consumer'
  | 'gap'

export interface GraphEvidenceNode extends EvidenceFlowNode {
  evidenceId: string
}

export interface EvidenceGraphNode {
  id: string
  kind: EvidenceGraphNodeKind
  label: string
  evidenceRef?: string
  target?: string
}

export interface EvidenceGraphEdge {
  from: string
  to: string
  relation: 'observed-at' | 'defines' | 'receives' | 'assigns' | 'transforms' | 'blocked-by'
  evidenceRef?: string
}

export interface EvidenceGraph {
  nodes: EvidenceGraphNode[]
  edges: EvidenceGraphEdge[]
  /** All gap ids known to this graph. */
  gapIds: string[]
  /** Gaps on the current question path. */
  pathGapIds: string[]
  /** Frontier gaps that currently block closure. */
  frontierGapIds: string[]
  /** Gaps known but outside the current question path. */
  irrelevantGapIds: string[]
}

export function gapId(gap: EvidenceGap): string {
  return `${gap.target}-${gap.kind}`
}

function labelForNode(node: GraphEvidenceNode): string {
  if (node.expr) return node.expr
  if (node.context) return node.context
  if (node.note) return node.note
  if (node.code) return node.code.replace(/\s+/g, ' ').trim().slice(0, 140)
  return node.role
}

function graphKindForRole(role: EvidenceFlowNode['role']): EvidenceGraphNodeKind {
  if (role === 'symptom') return 'symptom'
  if (role === 'display') return 'display'
  if (role === 'definition') return 'definition'
  if (role === 'source') return 'source'
  if (role === 'assignment') return 'assignment'
  if (role === 'transform') return 'transform'
  return 'consumer'
}

function edgeRelationForKind(kind: EvidenceGraphNodeKind): EvidenceGraphEdge['relation'] {
  if (kind === 'display') return 'observed-at'
  if (kind === 'definition') return 'defines'
  if (kind === 'source') return 'receives'
  if (kind === 'assignment') return 'assigns'
  if (kind === 'transform') return 'transforms'
  return 'assigns'
}

function nodeText(node: GraphEvidenceNode): string {
  return [
    node.evidenceId,
    node.role,
    node.expr,
    node.context,
    node.note,
    node.code,
  ].filter(Boolean).join('\n').toLowerCase()
}

function gapIsFrontier(gap: EvidenceGap): boolean {
  return /业务单位|量纲|单位契约|业务契约|预处理|contract/i.test(gap.reason)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function targetMatchesText(target: string, text: string): boolean {
  if (text.includes(target)) return true

  if (target.includes('*')) {
    const pattern = new RegExp(escapeRegExp(target).replace(/\\\*/g, '[A-Za-z_$][\\w$]*'))
    if (pattern.test(text)) return true
  }

  const parts = target.split('.')
  if (parts.length >= 3) {
    const parent = parts.slice(0, -1).join('.')
    if (parent && text.includes(`${parent}.`)) return true
  }

  return false
}

function gapIsOnPath(gap: EvidenceGap, pathNodes: GraphEvidenceNode[]): boolean {
  const target = gap.target.toLowerCase()
  if (pathNodes.some(node => targetMatchesText(target, nodeText(node)))) return true

  if (gap.kind === 'missing-transform') {
    return pathNodes.some(node => node.role === 'assignment' || node.role === 'transform')
  }

  if (gap.kind === 'missing-data-source') {
    return pathNodes.some(node => node.role === 'definition' || node.role === 'source')
  }

  return false
}

function selectPathNodes(
  dataNodes: GraphEvidenceNode[],
  semanticNodes: GraphEvidenceNode[],
): GraphEvidenceNode[] {
  const selected: GraphEvidenceNode[] = []
  const seen = new Set<string>()
  const push = (node: GraphEvidenceNode | undefined) => {
    if (!node || seen.has(node.evidenceId)) return
    seen.add(node.evidenceId)
    selected.push(node)
  }

  push(semanticNodes.find(node => node.role === 'symptom'))
  push(semanticNodes.find(node => node.role === 'display'))
  push(dataNodes.find(node => node.role === 'definition'))
  push(dataNodes.find(node => node.role === 'source'))

  for (const node of dataNodes.filter(node => node.role === 'assignment').slice(0, 2)) {
    push(node)
  }

  push(dataNodes.find(node => node.role === 'transform'))

  return selected
}

export function buildEvidenceGraph(
  dataNodes: GraphEvidenceNode[],
  semanticNodes: GraphEvidenceNode[],
  gaps: EvidenceGap[],
): EvidenceGraph {
  const pathNodes = selectPathNodes(dataNodes, semanticNodes)
  const nodes: EvidenceGraphNode[] = []
  const edges: EvidenceGraphEdge[] = []

  for (const node of pathNodes) {
    nodes.push({
      id: node.evidenceId,
      kind: graphKindForRole(node.role),
      label: labelForNode(node),
      evidenceRef: node.evidenceId,
    })
  }

  for (let index = 1; index < pathNodes.length; index += 1) {
    const current = pathNodes[index]
    edges.push({
      from: pathNodes[index - 1].evidenceId,
      to: current.evidenceId,
      relation: edgeRelationForKind(graphKindForRole(current.role)),
      evidenceRef: current.evidenceId,
    })
  }

  const gapIds: string[] = []
  const pathGapIds: string[] = []
  const frontierGapIds: string[] = []
  const irrelevantGapIds: string[] = []
  const lastPathNode = pathNodes[pathNodes.length - 1]

  for (const gap of gaps) {
    const id = gapId(gap)
    const onPath = gapIsOnPath(gap, pathNodes)
    const frontier = onPath && gapIsFrontier(gap)

    gapIds.push(id)
    if (onPath) pathGapIds.push(id)
    else irrelevantGapIds.push(id)
    if (frontier) frontierGapIds.push(id)

    nodes.push({
      id: `GAP:${id}`,
      kind: 'gap',
      label: `${gap.target} — ${gap.kind}`,
      target: gap.target,
    })

    if (onPath && lastPathNode) {
      edges.push({
        from: lastPathNode.evidenceId,
        to: `GAP:${id}`,
        relation: 'blocked-by',
      })
    }
  }

  return {
    nodes,
    edges,
    gapIds,
    pathGapIds,
    frontierGapIds: frontierGapIds.length > 0 ? frontierGapIds : pathGapIds.slice(0, 1),
    irrelevantGapIds,
  }
}

export function renderEvidenceGraph(graph: EvidenceGraph): string {
  const pathNodeIds = graph.edges
    .filter(edge => edge.relation !== 'blocked-by')
    .flatMap(edge => [edge.from, edge.to])
  const orderedIds = pathNodeIds.length > 0 ? [...new Set(pathNodeIds)] : graph.nodes.map(node => node.id)
  const byId = new Map(graph.nodes.map(node => [node.id, node]))
  const pathLabels = orderedIds
    .map(id => byId.get(id))
    .filter((node): node is EvidenceGraphNode => Boolean(node))
    .map(node => `[${node.evidenceRef ?? node.id}] ${node.kind}`)

  const parts = ['=====================\nEVIDENCE GRAPH FRONTIER\n=====================']
  if (pathLabels.length > 0) {
    parts.push(pathLabels.join('\n  -> '))
  } else {
    parts.push('No graph path nodes available.')
  }

  if (graph.frontierGapIds.length > 0) {
    parts.push(`Frontier gaps: ${graph.frontierGapIds.join(', ')}`)
  }
  if (graph.irrelevantGapIds.length > 0) {
    parts.push(`Out-of-scope gaps: ${graph.irrelevantGapIds.join(', ')}`)
  }
  parts.push('GapResolver uses frontier/path gap ids, not free-form text shape, to decide blocking gaps.')

  return parts.join('\n')
}
