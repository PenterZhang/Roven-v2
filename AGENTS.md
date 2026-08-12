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

---

## 🔒 FROZEN MODULE: Media Generation Pipeline

**状态**: 冻结
**冻结时间**: 2026-07-13
**禁止**: 任何人任何情况下禁止修改以下文件

### 冻结文件列表

#### 媒体生成后端
- `server/routes/media.ts` — 本地文件存储（~/.roven/files/images|videos）
- `server/routes/chat.ts` — /generate 路由：视频 num_frames/frame_rate/width/height 映射

#### 媒体生成前端
- `src/utils/media.ts` — saveMediaToServer / saveImageToServer / saveVideoToServer
- `src/stores/chatStore.ts` — generateMedia 调用逻辑（图片/视频生成后保存到本地 + 持久化到数据库）
- `src/stores/draftStore.ts` — GenSettings 类型定义 + 默认值
- `src/components/MessageInput/MessageInput.tsx` — 视频生成设置 UI（quality / ratio / duration / frameRate）

### 冻结原因

完整媒体生成链路（2026-07-13 验证）：
- 本地存储：`~/.roven/files/images/` + `~/.roven/files/videos/`
- URL 下载：`POST /api/media/save` 支持 `{ url }` 下载远程文件到本地
- 视频参数：`num_frames`（8n+1 规则，≤441）、`frameRate`（24/30/60fps）、`width`/`height`（必填像素值）
- 数据库持久化：生成后内容通过 conversationApi.updateMessage 存储
- UI 显示：`getMediaUrl(localPath)` → `GET /api/media/file?path=...`
- Bug 已修复：pollData.url（非 remixed_from_video_id）、视频 width/height 必填

### 关键约束（违反则视频生成失败）

1. 视频 `width`/`height` 是**必填像素值**，不是档位式 size（1K/2K/3K/4K 是图片用的）
2. `num_frames` 必须 ≤441 且满足 `8n+1` 规则（由前端 duration × frameRate 计算）
3. 轮询完成后视频 URL 字段是 `pollData.url`，不是 `remixed_from_video_id`
4. 媒体文件只允许保存在 `~/.roven/files/` 下，拒绝跨目录访问
