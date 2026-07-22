import type { PromptSkill } from '../types.js'

export const coreGroundingSkill: PromptSkill = {
  id: 'core-grounding',
  priority: 0,
  appliesTo: () => true,
  render: () => '使用中文回答。只基于已提供的项目上下文、运行时索引和证据；信息不足时说明缺口，不要假装已经读取未提供的代码。',
}
