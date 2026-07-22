import type { PromptSkill } from '../types.js'

export const editContextSkill: PromptSkill = {
  id: 'edit-context',
  priority: 20,
  appliesTo: (profile, context) => profile.hasEditTargets && Boolean(context.editContextPrompt?.trim()),
  render: (_profile, context) => context.editContextPrompt!.trim(),
}
