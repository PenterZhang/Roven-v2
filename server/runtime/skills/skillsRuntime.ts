import { defaultPromptSkills } from './promptSkills/index.js'
import type {
  PromptSkill,
  PromptSkillContext,
  SelectedPromptSkill,
  SkillsRuntimeResult,
  TaskProfile,
} from './types.js'

export class SkillsRuntime {
  constructor(private readonly skills: PromptSkill[] = defaultPromptSkills) {}

  select(profile: TaskProfile, context: PromptSkillContext): SelectedPromptSkill[] {
    return this.skills
      .filter(skill => skill.appliesTo(profile, context))
      .map(skill => ({
        id: skill.id,
        priority: skill.priority,
        content: skill.render(profile, context).trim(),
      }))
      .filter(selected => selected.content.length > 0)
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
  }

  render(profile: TaskProfile, context: PromptSkillContext): SkillsRuntimeResult {
    const selected = this.select(profile, context)
    return {
      content: selected.map(skill => skill.content).join('\n\n'),
      selectedSkills: selected.map(skill => skill.id),
      selected,
      profile,
    }
  }
}

export function createTaskProfile(input: {
  intent?: TaskProfile['intent']
  hasProject?: boolean
  hasEditTargets?: boolean
  hasPlannerContext?: boolean
  hasEvidenceContext?: boolean
  hasDiffRejection?: boolean
  needsCodeChange?: boolean
  answerMode?: TaskProfile['answerMode']
}): TaskProfile {
  return {
    intent: input.intent ?? 'chat',
    hasProject: Boolean(input.hasProject),
    hasEditTargets: Boolean(input.hasEditTargets),
    hasPlannerContext: Boolean(input.hasPlannerContext),
    hasEvidenceContext: Boolean(input.hasEvidenceContext),
    hasDiffRejection: Boolean(input.hasDiffRejection),
    needsCodeChange: Boolean(input.needsCodeChange),
    answerMode: input.answerMode ?? 'plain',
  }
}
