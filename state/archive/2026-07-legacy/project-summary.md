# Roven 项目概览

## 项目定位

Roven 是一个基于本地 LLM 的 AI 助手，具备代码理解、版本控制和代码修改能力。

## 技术栈

- **前端**：React + TypeScript + Vite
- **后端**：Node.js + Express + SQLite (better-sqlite3)
- **桌面端**：Electron
- **AI**：Ollama / OpenAI-compatible API
- **状态管理**：Zustand

## 当前功能

- 对话式 AI 交互（流式输出）
- 会话管理（创建、切换、删除）
- 模型选择与管理（Ollama + OpenAI-compatible）
- 草稿保存
- 思考过程展示
- **Code Intelligence**（符号索引、引用追踪、组件识别）
- **Git Runtime**（提交历史、Blame、Diff）
- **Traversal Engine**（自动展开依赖链、读取函数体、找到相关符号）
- **Agent 智能路由**（自动选择正确的查询工具）
- **Action Layer**（代码修改：Diff 预览、重命名、影响分析、回滚）

## 核心架构

```
Roven Core
├── Runtime Layer        # 产生知识、查询知识
│   ├── Code Runtime     # 符号、引用、组件、风险
│   └── Git Runtime      # 提交、历史、Blame、Diff
│
├── Traversal Layer      # 执行引擎（Phase 5 ⬅️ 当前）
│   ├── autoExpand()     # 自动展开依赖链，读取函数体
│   ├── findRelatedSymbols() # 从源码中提取相关符号
│   └── readFunctionBody()   # 读取函数实现
│
├── Knowledge Layer      # 压缩知识给模型读（Phase 6 拆分）
│   └── Symbol Card      # L3 摘要卡片（115:1 压缩比）
│
├── Action Layer         # 消费知识、产出变更（Phase 4 ✅）
│   ├── Diff Engine      # 变更预览（unified diff）
│   ├── Edit Planner     # 修改计划（rename, editFile, impact）
│   └── Apply Engine     # 执行修改 + 快照 + 回滚
│
└── Agent Layer          # 智能路由
    └── buildCodeContext # 自动选择 getSymbolCard / resolveComponent
```

## 项目结构

```
Roven-v2/
├── src/                         # 前端源码
│   ├── stores/                  # Zustand 状态管理
│   ├── types/                   # TypeScript 类型定义
│   └── utils/                   # 工具函数（API、流式通信）
│
├── server/                      # 后端源码
│   ├── index.ts                 # 服务入口
│   ├── routes/                  # API 路由
│   │   ├── chat.ts              # 聊天 + Agent 路由
│   │   └── runtime.ts           # Runtime 索引/查询 API
│   │
│   └── runtime/                 # Runtime 系统
│       ├── RuntimeManager.ts    # Runtime 注册/路由
│       ├── storage/             # 存储层
│       │   ├── workspace.ts     # ~/.roven/ 目录管理
│       │   └── projectStore.ts  # 项目 SQLite 存储
│       │
│       ├── core/                # 核心引擎
│       │   └── traversal.ts     # Traversal Engine（Phase 5）
│       │
│       ├── runtimes/            # Runtime 实现
│       │   ├── code/            # Code Intelligence（8 个文件）
│       │   └── git/             # Git Runtime（4 个文件）
│       │
│       └── actions/             # Action Layer（Phase 4 ✅）
│           ├── types.ts         # 类型定义
│           ├── diffEngine.ts    # Diff Engine
│           ├── editPlanner.ts   # Edit Planner
│           ├── editStore.ts     # 编辑历史存储
│           ├── applyEngine.ts   # Apply Engine
│           └── index.ts         # ActionManager 入口
│
├── electron/                    # Electron 桌面端
└── state/                       # 开发状态与文档
```

## 数据存储

### 应用数据
- 位置：`~/.roven/data/roven.db`
- 内容：会话、消息、模型缓存、草稿、设置

### Runtime 数据
- 位置：`~/.roven/projects/<project-hash>/`
- 结构：
  ```
  ~/.roven/
  ├── data/roven.db              # 应用数据库
  ├── metadata.db                # 项目注册表
  └── projects/
      └── <hash>/
          ├── symbol.db          # 符号 + 文件 + 引用
          └── git.db             # 提交 + 分支 + 文件变更
  ```
- 核心原则：项目目录是真相，`~/.roven` 只是缓存，删除后可 100% 重建

## 冻结模块（14 个文件）

Code Intelligence + Git Runtime 已验证通过，禁止修改：
- `server/routes/chat.ts`（buildCodeContext 部分）
- `server/runtime/storage/projectStore.ts`
- `server/runtime/runtimes/code/*`（8 个文件）
- `server/runtime/runtimes/git/*`（4 个文件）
