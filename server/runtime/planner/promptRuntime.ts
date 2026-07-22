import { createTaskProfile, SkillsRuntime } from '../skills/skillsRuntime.js'
import type { PromptSkillId, SkillsRuntimeResult, TaskProfile } from '../skills/types.js'

export type { PromptSkillId, SkillsRuntimeResult, TaskProfile }

export interface ChatPromptRuntimeInput {
  projectName: string
  projectPath: string
  editContextPrompt?: string | null
  plannerPrompt?: string | null
  evidencePrompt?: string | null
  diffRejectionPrompt?: string | null
  intent?: TaskProfile['intent']
  includeDiffOutput?: boolean
}

export interface PromptRuntimeResult extends SkillsRuntimeResult {}

export function buildChatPromptRuntime(input: ChatPromptRuntimeInput): PromptRuntimeResult {
  const hasEditTargets = Boolean(input.editContextPrompt?.trim())
  const hasPlannerContext = Boolean(input.plannerPrompt?.trim())
  const hasEvidenceContext = Boolean(input.evidencePrompt?.trim())
  const hasDiffRejection = Boolean(input.diffRejectionPrompt?.trim())
  const needsCodeChange = Boolean(input.includeDiffOutput && hasEditTargets)

  const profile = createTaskProfile({
    intent: input.intent ?? (needsCodeChange ? 'edit' : hasPlannerContext ? 'lookup' : hasEvidenceContext ? 'investigate' : 'chat'),
    hasProject: true,
    hasEditTargets,
    hasPlannerContext,
    hasEvidenceContext,
    hasDiffRejection,
    needsCodeChange,
    answerMode: needsCodeChange ? 'diff' : hasPlannerContext ? 'lookup' : hasEvidenceContext ? 'ata' : 'plain',
  })

  return new SkillsRuntime().render(profile, {
    projectName: input.projectName,
    projectPath: input.projectPath,
    editContextPrompt: input.editContextPrompt,
    plannerPrompt: input.plannerPrompt,
    evidencePrompt: input.evidencePrompt,
    diffRejectionPrompt: input.diffRejectionPrompt,
  })
}
