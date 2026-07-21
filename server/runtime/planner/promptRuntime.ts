export type PromptSkillId =
  | 'core-grounding'
  | 'project-context'
  | 'edit-context'
  | 'planner-context'
  | 'diff-output'

export interface ChatPromptRuntimeInput {
  projectName: string
  projectPath: string
  editContextPrompt?: string | null
  plannerPrompt?: string | null
  includeDiffOutput?: boolean
}

export interface PromptRuntimeResult {
  content: string
  selectedSkills: PromptSkillId[]
}

function buildProjectContextPrompt(projectName: string, projectPath: string): string {
  return `你正在为项目 "${projectName}" 提供技术支持。项目路径：${projectPath}`
}

function buildCoreGroundingPrompt(): string {
  return '使用中文回答。只基于已提供的项目上下文、运行时索引和证据；信息不足时说明缺口，不要假装已经读取未提供的代码。'
}

function buildDiffOutputPrompt(): string {
  return `你是一个代码修改助手。你的输出会被系统读取并转换成可预览的修改卡片。

重要：你已经拥有项目代码的索引数据（如果上方有提供的话）。基于这些数据回答用户问题。
绝对不要说"我无法看到你的代码"或"请提供文件路径"之类的话——如果索引数据不足以回答，直接说明你已知的信息并给出建议。

当用户要求非重命名代码修改，且上方已经提供目标文件内容时，直接输出 unified diff。不要只给手工修改建议。
diff 路径必须使用项目相对路径，例如：
--- a/src/file.vue
+++ b/src/file.vue
@@ ...
diff hunk 必须包含至少一行以 - 开头的删除行和至少一行以 + 开头的新增行；不要只输出上下文行。
如果需要新增/插入代码，也必须替换包含插入位置的完整目标块：用 - 行给出原目标块，用 + 行给出修改后的完整目标块。禁止输出只有 + 行、没有 - 行的 insertion-only hunk。

禁止输出内部动作 JSON，例如 {"action":"replace","oldCode":"...","newCode":"..."}。
禁止输出 roven-action 代码块。普通修复只输出 unified diff。

如果用户描述模糊（如"getTime"可能对应索引中的"time"），基于上下文推断最可能的符号名。`
}

export function buildChatPromptRuntime(input: ChatPromptRuntimeInput): PromptRuntimeResult {
  const sections: Array<{ id: PromptSkillId; content: string }> = []

  const add = (id: PromptSkillId, content?: string | null) => {
    const trimmed = content?.trim()
    if (!trimmed) return
    sections.push({ id, content: trimmed })
  }

  add('core-grounding', buildCoreGroundingPrompt())
  add('project-context', buildProjectContextPrompt(input.projectName, input.projectPath))
  add('edit-context', input.editContextPrompt)
  add('planner-context', input.plannerPrompt)
  if (input.includeDiffOutput) add('diff-output', buildDiffOutputPrompt())

  return {
    content: sections.map(section => section.content).join('\n\n'),
    selectedSkills: sections.map(section => section.id),
  }
}
