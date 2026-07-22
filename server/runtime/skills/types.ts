export type TaskIntent = 'chat' | 'lookup' | 'investigate' | 'edit' | 'rename'

export type AnswerMode = 'plain' | 'lookup' | 'ata' | 'diff'

export type PromptPlacement = 'system' | 'user'

export type PromptSkillId =
  | 'core-grounding'
  | 'project-context'
  | 'edit-context'
  | 'lookup-symbol'
  | 'ata-answer-protocol'
  | 'ata-evidence-answer'
  | 'diff-output'
  | 'diff-rejection-repair'

export interface TaskProfile {
  intent: TaskIntent
  hasProject: boolean
  hasEditTargets: boolean
  hasPlannerContext: boolean
  hasEvidenceContext: boolean
  hasDiffRejection: boolean
  needsCodeChange: boolean
  answerMode: AnswerMode
}

export interface PromptSkillContext {
  projectName?: string
  projectPath?: string
  editContextPrompt?: string | null
  plannerPrompt?: string | null
  evidencePrompt?: string | null
  diffRejectionPrompt?: string | null
}

export interface PromptSkill {
  id: PromptSkillId
  priority: number
  placement?: PromptPlacement | 'both'
  appliesTo(profile: TaskProfile, context: PromptSkillContext): boolean
  render(profile: TaskProfile, context: PromptSkillContext): string
}

export interface SelectedPromptSkill {
  id: PromptSkillId
  content: string
  priority: number
}

export interface SkillsRuntimeResult {
  content: string
  selectedSkills: PromptSkillId[]
  selected: SelectedPromptSkill[]
  profile: TaskProfile
  placement?: PromptPlacement
}
