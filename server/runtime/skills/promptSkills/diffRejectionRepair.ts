import type { PromptSkill } from '../types.js'

export const diffRejectionRepairSkill: PromptSkill = {
  id: 'diff-rejection-repair',
  priority: 80,
  appliesTo: (profile, context) => profile.hasDiffRejection && Boolean(context.diffRejectionPrompt?.trim()),
  render: (_profile, context) => context.diffRejectionPrompt!.trim(),
}
