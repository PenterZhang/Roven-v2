import type { PromptSkill } from '../types.js'

export const lookupSymbolSkill: PromptSkill = {
  id: 'lookup-symbol',
  priority: 30,
  appliesTo: (profile, context) => profile.intent === 'lookup' && Boolean(context.plannerPrompt?.trim()),
  render: (_profile, context) => context.plannerPrompt!.trim(),
}
