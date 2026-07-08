/**
 * Runtime Storage Layer
 *
 * 架构：Runtime Workspace + SQLite 混合模式
 * 核心原则：项目目录是真相，~/.roven 只是缓存，删除后可 100% 重建
 *
 * 结构：
 *   ~/.roven/
 *   ├── metadata.db              # 项目注册表
 *   └── projects/
 *       └── <project-hash>/      # 每个项目独立目录
 *           ├── symbol.db        # 符号 + 文件 + 引用
 *           ├── graph.db         # 调用图 + 依赖图
 *           └── cache/           # AST 缓存等
 */

export { workspace } from './workspace.js'
export { ProjectStore } from './projectStore.js'
