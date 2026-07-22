import type { PromptSkill } from '../types.js'

export const ataEvidenceAnswerSkill: PromptSkill = {
  id: 'ata-evidence-answer',
  priority: 30,
  placement: 'user',
  appliesTo: (profile, context) => profile.intent === 'investigate' && Boolean(context.evidencePrompt?.trim()),
  render: (_profile, context) => context.evidencePrompt!.trim(),
}
