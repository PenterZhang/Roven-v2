# Roven 架构设计

## 核心理念

- **Planner = 大脑**，负责推理和编排
- **Runtime = 器官**，负责领域理解和数据
- 区别于传统 Agent 的 `LLM → Tool → 结果`，Roven 是 `LLM → Planner → Runtime → Tool → Data`

## 目标架构

```
Roven Core
├── Planner                    # 大脑：推理、编排、决策
├── Runtime Manager            # 运行时管理：注册、生命周期、路由
├── Permission Manager         # 权限管理
│
└── Runtimes                   # 器官：各领域服务
     ├── Code Runtime          # AST、Symbol、CallGraph、DependencyGraph
     ├── Git Runtime           # Commit、Branch、Diff、Blame
     ├── Message Runtime       # iMessage、短信、通知
     ├── Browser Runtime       # 网页、标签页、历史记录
     ├── Calendar Runtime      # 会议、提醒、日程
     └── Memory Runtime        # 长期记忆
```

## 统一 Runtime 接口

```typescript
interface Runtime {
  name: string
  initialize(): Promise<void>       // 初始化
  index(): Promise<void>            // 建立索引
  search(query: Query): Promise<Result>   // 查询
  execute(action: Action): Promise<Result> // 执行操作
  subscribe(event: Event): void     // 事件订阅
}
```

## Runtime 详细职责

### Code Runtime（当前优先实现）
- AST 解析
- Symbol 索引（函数、类、变量、接口）
- Reference 追踪
- Call Graph
- Dependency Graph

### Git Runtime（预留接口）
- Commit 历史
- Branch 关系
- Diff 对比
- Blame 追溯

### Message Runtime（未来）
- iMessage、短信、通知的统一查询

### Browser Runtime（未来）
- 网页内容、标签页、浏览历史

### Calendar Runtime（未来）
- 会议、日程、提醒

### Memory Runtime（已有基础）
- 长期记忆存储与检索

## 跨领域查询示例

用户问：「time 方法在哪？对应哪个 Bug？谁改过？」

Planner 编排：
1. `Code Runtime.findSymbol("time")` → 定位文件和行号
2. `Git Runtime.findCommit(file)` → 查找修改记录和作者
3. `Git Runtime.findRelatedIssue(commit)` → 关联 Issue/Bug

## 当前阶段：Code Intelligence Engine (CIE)

第一步：基于「选择文件夹」入口，对整个项目建立代码索引
- 入口：`src/components/MessageInput/MessageInput.tsx`（选择文件夹按钮）
- 能力：AST 解析 → Symbol 提取 → Reference 追踪
- API：`findSymbol()`、`findReferences()`、`findCaller()`、`findDependency()`
