/**
 * Planner 模块
 *
 * 架构：
 *   IntentClassifier（升级）→ 输出意图
 *   ToolExecutor → 映射到工具，处理 fallback
 *   ContextBuilder → 组装结构化上下文
 *   PromptBuilder → Context → Markdown
 *
 * 流程：
 *   用户消息 → classifyQuery → lookup → ContextBuilder → PromptBuilder → LLM
 */

export { ToolExecutor } from './toolExecutor.js'
export { ContextBuilder } from './contextBuilder.js'
export { PromptBuilder } from './promptBuilder.js'
export { detectProjectMetadata } from './metadataDetector.js'
export type {
  QueryIntent,
  EntityType,
  Entity,
  IntentResult,
  ToolType,
  ToolRequest,
  ToolResult,
  Context,
  LookupSymbolResult,
  LookupComponentResult,
  SearchHit,
} from './types.js'
