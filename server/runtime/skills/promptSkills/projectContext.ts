import type { PromptSkill } from '../types.js'

export const projectContextSkill: PromptSkill = {
  id: 'project-context',
  priority: 10,
  appliesTo: (profile, context) => profile.hasProject && Boolean(context.projectName && context.projectPath),
  render: (_profile, context) => `你正在为项目 "${context.projectName}" 提供技术支持。项目路径：${context.projectPath}`,
}
