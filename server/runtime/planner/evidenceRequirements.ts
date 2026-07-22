import type { Entity, QuestionPlan } from './types.js'

export type EvidenceRequirementKind =
  | 'explicit-anchor'
  | 'unit-behavior'
  | 'value-side-flow'
  | 'input-contract'

export type EvidenceFillStrategy =
  | 'trace-explicit-anchor'
  | 'expand-from-anchor-usage'
  | 'derive-from-value-flow-frontier'

export interface EvidenceRequirementSlot {
  id: string
  kind: EvidenceRequirementKind
  description: string
  strategy: EvidenceFillStrategy
  anchors: string[]
}

export interface EvidenceRequirementPlan {
  focus: QuestionPlan['focus']
  explicitEntities: Entity[]
  slots: EvidenceRequirementSlot[]
}

function explicitSymbolNames(entities: Entity[]): string[] {
  return entities
    .filter(entity => entity.type === 'symbol')
    .map(entity => entity.name)
}

/**
 * AtA evidence requirements describe the minimum proof slots for an answer.
 *
 * This compiler must stay abstract: it can say "find the value-side flow",
 * but it must not name business/project-specific symbols. Runtime is
 * responsible for filling slots from code facts.
 */
export function compileEvidenceRequirements(
  questionPlan: QuestionPlan | undefined,
  entities: Entity[],
): EvidenceRequirementPlan {
  const focus = questionPlan?.focus ?? 'general'
  const explicitEntities = entities
  const anchors = explicitSymbolNames(explicitEntities)

  if (focus === 'unit-value-mismatch') {
    return {
      focus,
      explicitEntities,
      slots: [
        {
          id: 'R1',
          kind: 'unit-behavior',
          description: 'Determine the behavior of the explicit unit/control expression.',
          strategy: 'trace-explicit-anchor',
          anchors,
        },
        {
          id: 'R2',
          kind: 'value-side-flow',
          description: 'Find the displayed/calculated value path affected by the unit/control expression.',
          strategy: 'expand-from-anchor-usage',
          anchors,
        },
        {
          id: 'R3',
          kind: 'input-contract',
          description: 'Identify the upstream input contract frontier for the value path.',
          strategy: 'derive-from-value-flow-frontier',
          anchors,
        },
      ],
    }
  }

  return {
    focus,
    explicitEntities,
    slots: [
      {
        id: 'R1',
        kind: 'explicit-anchor',
        description: 'Trace the explicit code anchors mentioned by the user.',
        strategy: 'trace-explicit-anchor',
        anchors,
      },
    ],
  }
}

export function renderEvidenceRequirementPlan(plan: EvidenceRequirementPlan): string {
  return plan.slots.map(slot => slot.kind).join(',')
}
