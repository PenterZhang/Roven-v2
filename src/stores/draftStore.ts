import { create } from 'zustand'
import { conversationApi, runtimeApi } from '@/utils/api'

export type GenQuality = '1080p' | '2k' | '4k'
export type GenAspectRatio = '1:1' | '3:4' | '4:3' | '16:9' | '9:16' | '2:3' | '3:2' | '21:9'
export type GenDuration = 5 | 10 | 15 | 20
export type GenFrameRate = 24 | 30 | 60

export interface GenSettings {
  quality: GenQuality
  aspectRatio: GenAspectRatio
  duration: GenDuration
  frameRate: GenFrameRate
}

export interface AttachedFile {
  id: string
  name: string
  size: string
  type: 'file' | 'folder'
  /** 文件夹的完整路径（仅文件夹类型使用） */
  folderPath?: string
  /** 图片的 base64 data URL（粘贴/上传的图片，用于预览和发送） */
  dataUrl?: string
  /** 保存到服务器后的文件路径（持久化用） */
  savedPath?: string
}

interface DraftState {
  // 每个会话的草稿（只存文件附件 + 输入文字）
  drafts: Record<string, {
    inputText: string
    attachedFiles: AttachedFile[]
  }>

  // 当前会话的草稿（快捷访问）
  currentInputText: string
  currentAttachedFiles: AttachedFile[]

  // 项目文件夹（常驻，不随会话切换消失，不存入草稿）
  projectFolder: AttachedFile | null

  // 生成设置（图片/视频质量、宽高比、时长）
  genSettings: GenSettings

  // actions
  setCurrentDraft: (conversationId: string | null) => void
  updateInputText: (text: string) => void
  addFiles: (files: AttachedFile[]) => void
  removeFile: (fileId: string) => void
  clearCurrentDraft: () => void
  removeConversationDraft: (conversationId: string) => void
  saveDraft: () => Promise<void>
  loadDraft: (conversationId: string) => Promise<void>
  setProjectFolder: (folder: AttachedFile | null) => void
  setGenSettings: (settings: Partial<GenSettings>) => void
  saveDraftImmediate: () => Promise<void>
}

// 防抖保存定时器
let saveTimer: ReturnType<typeof setTimeout> | null = null

export const useDraftStore = create<DraftState>((set, get) => ({
  drafts: {},
  currentInputText: '',
  currentAttachedFiles: [],
  projectFolder: null,
  genSettings: { quality: '1080p', aspectRatio: '1:1', duration: 10, frameRate: 24 },

  setCurrentDraft: (conversationId) => {
    if (!conversationId) {
      set({ currentInputText: '', currentAttachedFiles: [], projectFolder: null })
      return
    }

    const { drafts } = get()
    const draft = drafts[conversationId]

    if (draft) {
      set({
        currentInputText: draft.inputText,
        currentAttachedFiles: draft.attachedFiles,
      })
    } else {
      set({ currentInputText: '', currentAttachedFiles: [] })
    }

    // 从 localStorage 恢复项目文件夹
    try {
      const saved = localStorage.getItem(`roven-project-${conversationId}`)
      if (saved) {
        const folder = JSON.parse(saved) as AttachedFile
        set({ projectFolder: folder })
        if (folder.folderPath) {
          runtimeApi.index(folder.folderPath).catch(() => {})
        }
      } else {
        set({ projectFolder: null })
      }
    } catch {
      set({ projectFolder: null })
    }
  },

  updateInputText: (text) => {
    set({ currentInputText: text })

    // 防抖保存到内存
    const { drafts } = get()
    const currentId = useChatStore.getState().currentId
    if (currentId) {
      set({
        drafts: {
          ...drafts,
          [currentId]: {
            inputText: text,
            attachedFiles: get().currentAttachedFiles,
          },
        },
      })

      // 防抖保存到后端
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = setTimeout(() => {
        get().saveDraft()
      }, 500)
    }
  },

  addFiles: (files) => {
    // 文件夹类型走 projectFolder，不走草稿
    const folders = files.filter(f => f.type === 'folder')
    const regularFiles = files.filter(f => f.type !== 'folder')

    if (folders.length > 0) {
      set({ projectFolder: folders[0] }) // 只支持一个项目文件夹
      // 持久化到 localStorage
      const currentId = useChatStore.getState().currentId
      if (currentId) {
        try {
          localStorage.setItem(`roven-project-${currentId}`, JSON.stringify(folders[0]))
        } catch {}
      }
      // 通知后端建立代码索引
      if (folders[0].folderPath) {
        runtimeApi.index(folders[0].folderPath).catch(err => {
          console.error('[DraftStore] Failed to index project:', err)
        })
      }
    }

    if (regularFiles.length > 0) {
      const newFiles = [...get().currentAttachedFiles, ...regularFiles]
      set({ currentAttachedFiles: newFiles })

      const { drafts } = get()
      const currentId = useChatStore.getState().currentId
      if (currentId) {
        set({
          drafts: {
            ...drafts,
            [currentId]: {
              inputText: get().currentInputText,
              attachedFiles: newFiles,
            },
          },
        })
        get().saveDraft()
      }
    }
  },

  removeFile: (fileId) => {
    // 检查是否是移除项目文件夹
    const { projectFolder } = get()
    if (projectFolder && projectFolder.id === fileId) {
      set({ projectFolder: null })
      const currentId = useChatStore.getState().currentId
      if (currentId) {
        try { localStorage.removeItem(`roven-project-${currentId}`) } catch {}
      }
      return
    }

    const newFiles = get().currentAttachedFiles.filter((f) => f.id !== fileId)
    set({ currentAttachedFiles: newFiles })

    const { drafts } = get()
    const currentId = useChatStore.getState().currentId
    if (currentId) {
      set({
        drafts: {
          ...drafts,
          [currentId]: {
            inputText: get().currentInputText,
            attachedFiles: newFiles,
          },
        },
      })

      // 保存到后端
      get().saveDraft()
    }
  },

  clearCurrentDraft: () => {
    const currentId = useChatStore.getState().currentId
    if (currentId) {
      const { drafts } = get()
      const newDrafts = { ...drafts }
      delete newDrafts[currentId]
      set({
        drafts: newDrafts,
        currentInputText: '',
        currentAttachedFiles: [],
        projectFolder: null,
      })
      try { localStorage.removeItem(`roven-project-${currentId}`) } catch {}

      // 删除后端草稿
      conversationApi.deleteDraft(currentId).catch((err) => {
        console.error('Failed to delete draft:', err)
      })
    }
  },

  removeConversationDraft: (conversationId) => {
    const { drafts } = get()
    const newDrafts = { ...drafts }
    delete newDrafts[conversationId]
    set({ drafts: newDrafts })
    try { localStorage.removeItem(`roven-project-${conversationId}`) } catch {}
    conversationApi.deleteDraft(conversationId).catch((err) => {
      console.error('Failed to delete draft:', err)
    })
  },

  setProjectFolder: (folder) => {
    set({ projectFolder: folder })
    const currentId = useChatStore.getState().currentId
    if (currentId && folder) {
      try { localStorage.setItem(`roven-project-${currentId}`, JSON.stringify(folder)) } catch {}
    } else if (currentId && !folder) {
      try { localStorage.removeItem(`roven-project-${currentId}`) } catch {}
    }
  },

  setGenSettings: (settings) => {
    set((state) => ({ genSettings: { ...state.genSettings, ...settings } }))
  },

  // 立即保存草稿（取消防抖，直接写后端）
  saveDraftImmediate: async () => {
    if (saveTimer) {
      clearTimeout(saveTimer)
      saveTimer = null
    }
    const currentId = useChatStore.getState().currentId
    if (!currentId) return
    const { currentInputText, currentAttachedFiles } = get()
    try {
      await conversationApi.saveDraft(currentId, {
        input_text: currentInputText,
        attached_files: currentAttachedFiles,
      })
    } catch (err) {
      console.error('Failed to save draft immediately:', err)
    }
  },

  saveDraft: async () => {
    const currentId = useChatStore.getState().currentId
    if (!currentId) return

    const { currentInputText, currentAttachedFiles } = get()

    try {
      await conversationApi.saveDraft(currentId, {
        input_text: currentInputText,
        attached_files: currentAttachedFiles,
      })
    } catch (err) {
      console.error('Failed to save draft:', err)
    }
  },

  loadDraft: async (conversationId) => {
    try {
      const draft = await conversationApi.getDraft(conversationId)

      // 确保 attached_files 是数组，并添加默认 type
      const rawFiles = Array.isArray(draft.attached_files)
        ? draft.attached_files
        : []
      const attachedFiles: AttachedFile[] = rawFiles.map((f: any) => ({
        id: f.id,
        name: f.name,
        size: f.size,
        type: f.type || 'file', // 默认 type
        folderPath: f.folderPath,
        dataUrl: f.dataUrl,
        savedPath: f.savedPath,
      }))

      set((state) => ({
        drafts: {
          ...state.drafts,
          [conversationId]: {
            inputText: draft.input_text || '',
            attachedFiles,
          },
        },
      }))
    } catch (err) {
      console.error('Failed to load draft:', err)
    }
  },
}))

// 为了避免循环依赖，在这里引入
import { useChatStore } from './chatStore'
