import type { PromptSkill } from '../types.js'

export const ataAnswerProtocolSkill: PromptSkill = {
  id: 'ata-answer-protocol',
  priority: 25,
  appliesTo: (profile) => profile.intent === 'investigate' && profile.answerMode === 'ata',
  render: () => `AtA 调查回答协议：
1. 优先使用 MINIMAL EVIDENCE PROTOCOL 的 HUMAN ANSWER SEED；复制或轻微压缩，不重新推理。
2. 任一 closure 为 OPEN 时，只输出四段：结论先说、为什么、下一步、依据；不输出确定根因或 diff。
2.1 依据必须是多行列表，每条证据独立一行；禁止用分号把 [T1]/[T2] 压成一行。
3. KNOWN 不能写成未知；UNKNOWN 不能补成已知。类型、number、UI 文案、启发式都不能证明外部契约。
4. D* / T* 可作事实；S* / I* 仅辅助。关键判断必须引用证据编号。
5. 已知代码行为不等于业务正确；已确认行为不要再作为同级可疑候选。
6. 代码标识符、字段路径、函数名必须复制反引号文本，不改写。
7. 不枚举完整可能性树，只保留当前最小缺失证据。`,
}
