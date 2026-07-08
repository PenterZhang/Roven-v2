# Roven-v2 Project Rules

## 🔒 FROZEN MODULE: Code Intelligence + Git Runtime

**状态**: 冻结
**冻结时间**: 2026-06-25
**禁止**: 任何人任何情况下禁止修改以下文件

### 冻结文件列表

#### Code Intelligence
- `server/runtime/runtimes/code/parser.ts`
- `server/runtime/runtimes/code/symbolIndexer.ts`
- `server/runtime/runtimes/code/symbolCardBuilder.ts`
- `server/runtime/runtimes/code/usageResolver.ts`
- `server/runtime/runtimes/code/componentRegistry.ts`
- `server/runtime/runtimes/code/queryEngine.ts`
- `server/runtime/runtimes/code/index.ts`
- `server/runtime/runtimes/code/types.ts`
- `server/runtime/storage/projectStore.ts`
- `server/routes/chat.ts`（buildCodeContext 部分）

#### Git Runtime
- `server/runtime/runtimes/git/gitScanner.ts`
- `server/runtime/runtimes/git/gitStore.ts`
- `server/runtime/runtimes/git/queryEngine.ts`
- `server/runtime/runtimes/git/index.ts`

### 冻结原因

这些文件构成了完整的 Code Intelligence + Git Runtime 管道，已经过真实项目（doctor-dls）验证：
- Symbol Index: 669 符号, 2979 引用, 81 Vue 组件
- Symbol Card: 115:1 压缩比, ~50 tokens/symbol
- Agent 路由: 8/8 场景通过
- Component Registry: element-ui, @wangeditor 等框架识别
- Git Runtime: log, blame, diff, fileHistory 全部验证通过

### 如果发现 Bug

1. 不要自行修改冻结文件
2. 记录 bug 详情
3. 报告给项目负责人
