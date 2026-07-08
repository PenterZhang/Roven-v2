import { create } from 'zustand'

export interface LocalModel {
  id: number
  name: string
  size: string
  family: string
  parameter_size: string
  quantization: string
  modified_at: string
}

// ─── 与 ~/.roven/config.json 对齐的类型 ───

export interface ProviderConfig {
  baseUrl: string
  apiKey?: string
  defaultModel: string
  endpoints?: {
    chat?: string      // default: "/chat/completions"
    images?: string    // e.g. "/images/generations"
    videos?: string    // e.g. "/videos"
  }
  endpointModels?: {
    images?: string    // 图片生成专用模型
    videos?: string    // 视频生成专用模型
  }
}

export interface OnlineModelEntry {
  id: string
  provider: string   // 指向 providers 的 key
  label: string
  modelName: string
}

export interface ActiveModel {
  source: 'local' | 'online'
  ref: string
}

interface ModelState {
  // 本地模型（从 Ollama 动态获取，不持久化）
  localModel: string
  localModels: LocalModel[]
  setLocalModel: (v: string) => void
  fetchLocalModels: () => Promise<void>

  // Provider 配置
  providers: Record<string, ProviderConfig>
  setProvider: (name: string, config: ProviderConfig) => void
  removeProvider: (name: string) => void

  // 线上模型列表
  onlineModels: OnlineModelEntry[]
  addOnlineModel: (entry: Omit<OnlineModelEntry, 'id'>) => string
  updateOnlineModel: (id: string, patch: Partial<Omit<OnlineModelEntry, 'id'>>) => void
  removeOnlineModel: (id: string) => void

  // 当前激活的模型
  activeModel: ActiveModel
  setActiveModel: (model: ActiveModel) => void

  // 加载 & 保存
  loadAll: () => Promise<void>
}

function uid(): string {
  return `om-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

// ─── 持久化工具 ───

async function fetchConfig(): Promise<any> {
  const resp = await fetch('http://localhost:3900/api/config')
  const data = await resp.json()
  return data.success ? data.config : null
}

async function patchConfig(patch: Record<string, any>): Promise<void> {
  try {
    const resp = await fetch('http://localhost:3900/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (!resp.ok) {
      console.error('[patchConfig] failed:', resp.status, await resp.text())
    }
  } catch (err) {
    console.error('[patchConfig] network error:', err)
  }
}

export const useModelStore = create<ModelState>((set, get) => ({
  // ─── 本地模型 ───
  localModel: '',
  localModels: [],

  setLocalModel: (localModel) => {
    set({ localModel })
    // 持久化到 config.json
    patchConfig({ localModel }).catch(() => {})
  },

  fetchLocalModels: async () => {
    try {
      const resp = await fetch('http://localhost:3900/api/ollama/models')
      const data = await resp.json()
      if (data.success && data.models.length > 0) {
        set({ localModels: data.models })
        const { activeModel, localModel } = get()

        // 如果 localModel 为空，自动设置为第一个模型
        if (!localModel) {
          const firstModel = data.models[0].name
          set({ localModel: firstModel })
          console.log(`[modelStore] auto-set localModel to: ${firstModel}`)
        }

        // 如果 activeModel 是 local 但 ref 为空，自动设置
        if (activeModel.source === 'local' && !activeModel.ref) {
          const firstModel = data.models[0].name
          set({ activeModel: { source: 'local', ref: firstModel } })
          console.log(`[modelStore] auto-set activeModel.ref to: ${firstModel}`)
        }
      }
    } catch {
      // server not running, ignore
    }
  },

  // ─── Provider 配置 ───
  providers: {},

  setProvider: (name, config) => {
    const { providers, onlineModels } = get()
    const isNew = !providers[name]
    const updated = { ...providers, [name]: config }
    set({ providers: updated })

    // 新增 provider 时，自动创建对应的 model entry
    if (isNew && config.defaultModel) {
      const id = uid()
      const newModel: OnlineModelEntry = {
        id,
        provider: name,
        label: config.defaultModel,
        modelName: config.defaultModel,
      }
      const updatedModels = [...onlineModels, newModel]
      set({ onlineModels: updatedModels })
      patchConfig({ providers: updated, onlineModels: updatedModels }).catch(() => {})
    } else {
      patchConfig({ providers: updated }).catch(() => {})
    }
  },

  removeProvider: (name) => {
    const { providers, onlineModels } = get()
    const { [name]: _, ...rest } = providers
    set({ providers: rest })
    // 同时删除引用该 provider 的线上模型
    const remaining = onlineModels.filter(m => m.provider !== name)
    set({ onlineModels: remaining })
    patchConfig({ providers: rest, onlineModels: remaining }).catch(() => {})
  },

  // ─── 线上模型列表 ───
  onlineModels: [],

  addOnlineModel: (entry) => {
    const id = uid()
    const newEntry: OnlineModelEntry = { ...entry, id }
    const { onlineModels } = get()
    const updated = [...onlineModels, newEntry]
    set({ onlineModels: updated })
    patchConfig({ onlineModels: updated }).catch(() => {})
    return id
  },

  updateOnlineModel: (id, patch) => {
    const { onlineModels } = get()
    const updated = onlineModels.map(m => m.id === id ? { ...m, ...patch } : m)
    set({ onlineModels: updated })
    patchConfig({ onlineModels: updated }).catch(() => {})
  },

  removeOnlineModel: (id) => {
    const { onlineModels, activeModel } = get()
    const updated = onlineModels.filter(m => m.id !== id)
    set({ onlineModels: updated })
    // 如果删的是当前激活的，切回本地
    if (activeModel.source === 'online' && activeModel.ref === id) {
      const local = get().localModel
      set({ activeModel: { source: 'local', ref: local } })
      patchConfig({ onlineModels: updated, activeModel: { source: 'local', ref: local } }).catch(() => {})
    } else {
      patchConfig({ onlineModels: updated }).catch(() => {})
    }
  },

  // ─── 激活模型 ───
  activeModel: { source: 'local', ref: '' },

  setActiveModel: (model) => {
    const prev = get().activeModel
    console.log('[modelStore] setActiveModel:', prev, '→', model)
    set({ activeModel: model })
    if (model.source === 'local' && model.ref) {
      set({ localModel: model.ref })
    }
    patchConfig({ activeModel: model })

    // 验证设置后的状态
    const after = get().activeModel
    console.log('[modelStore] activeModel after set:', after)
  },

  // ─── 启动时加载 ───
  loadAll: async () => {
    const config = await fetchConfig()

    // 如果 config 为空（config.json 被删除），使用默认配置
    if (!config) {
      console.log('[modelStore] no config found, using defaults')
      set({
        activeModel: { source: 'local', ref: '' },
        localModel: '',
        providers: {},
        onlineModels: [],
      })
      return
    }

    const patch: Partial<ModelState> = {}

    // activeModel
    if (config.activeModel) {
      patch.activeModel = config.activeModel
      if (config.activeModel.source === 'local' && config.activeModel.ref) {
        patch.localModel = config.activeModel.ref
      }
    }

    // localModel
    if (config.localModel) {
      patch.localModel = config.localModel
    }

    // providers
    if (config.providers) {
      patch.providers = config.providers
    }

    // onlineModels
    if (config.onlineModels && Array.isArray(config.onlineModels)) {
      patch.onlineModels = config.onlineModels
    }

    set(patch as any)

    // 自愈：检查每个 provider 是否有对应的 model entry，没有则自动补上
    const providers = config.providers || {}
    const models = config.onlineModels || []
    const missing: OnlineModelEntry[] = []
    for (const [name, prov] of Object.entries(providers) as [string, ProviderConfig][]) {
      const hasModel = models.some((m: OnlineModelEntry) => m.provider === name)
      if (!hasModel && prov.defaultModel) {
        missing.push({
          id: uid(),
          provider: name,
          label: prov.defaultModel,
          modelName: prov.defaultModel,
        })
      }
    }
    if (missing.length > 0) {
      const fixed = [...models, ...missing]
      set({ onlineModels: fixed })
      patchConfig({ onlineModels: fixed }).catch(() => {})
      console.log(`[config] auto-created ${missing.length} missing model entry(s)`)
    }
  },
}))
