/**
 * 模拟流式输出 —— 逐字符返回 AI 回复
 * 后续接入真实 API 时替换此函数即可
 */
export async function* mockStreamResponse(
  _userMessage: string
): AsyncGenerator<string> {
  const replies = [
    '你好！我是 **Roven**，你的 AI 助手。\n\n',
    '我可以帮你完成以下任务：\n\n',
    '- 💻 **编写代码** — 支持多种编程语言\n',
    '- 📝 **文本创作** — 文章、邮件、报告\n',
    '- 🔍 **问题分析** — 逻辑推理与问题拆解\n',
    '- 🎨 **创意设计** — 头脑风暴与方案建议\n\n',
    '```typescript\n',
    'const greeting = "有什么我可以帮你的？";\n',
    'console.log(greeting);\n',
    '```\n\n',
    '请随时提问 ✨',
  ]

  const fullText = replies.join('')

  for (const char of fullText) {
    await new Promise((r) => setTimeout(r, 18 + Math.random() * 32))
    yield char
  }
}
