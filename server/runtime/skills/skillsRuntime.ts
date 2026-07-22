import { defaultPromptSkills } from './promptSkills/index.js'
import type {
  PromptSkill,
  PromptSkillContext,
  PromptPlacement,
  SelectedPromptSkill,
  SkillsRuntimeResult,
  TaskProfile,
} from './types.js'

export class SkillsRuntime {
  constructor(private readonly skills: PromptSkill[] = defaultPromptSkills) {}

  select(profile: TaskProfile, context: PromptSkillContext, options: { placement?: PromptPlacement } = {}): SelectedPromptSkill[] {
    return this.skills
      .filter(skill => {
        if (!options.placement) return true
        const placement = skill.placement ?? 'system'
        return placement === options.placement || placement === 'both'
      })
      .filter(skill => skill.appliesTo(profile, context))
      .map(skill => ({
        id: skill.id,
        priority: skill.priority,
        content: skill.render(profile, context).trim(),
      }))
      .filter(selected => selected.content.length > 0)
      .sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id))
  }

  render(profile: TaskProfile, context: PromptSkillContext, options: { placement?: PromptPlacement } = {}): SkillsRuntimeResult {
    const selected = this.select(profile, context, options)
    return {
      content: selected.map(skill => skill.content).join('\n\n'),
      selectedSkills: selected.map(skill => skill.id),
      selected,
      profile,
      placement: options.placement,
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
