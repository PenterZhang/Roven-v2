/**
 * ~/.roven/config.json
 *
 * 用户级配置：模型、Provider、API Key 等
 * 跟人走，不跟项目走
 */
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import db from './db.js'

const ROVEN_DIR = path.join(os.homedir(), '.roven')
const CONFIG_PATH = path.join(ROVEN_DIR, 'config.json')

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
    images?: string    // 图片生成专用模型，如 "agnes-image-2.1-flash"
    videos?: string    // 视频生成专用模型，如 "agnes-video-v2.0"
  }
}

export interface OnlineModelEntry {
  id: string
  provider: string
  label: string
  modelName: string
}

export interface ActiveModel {
  source: 'local' | 'online'
  /** local: modelName, online: onlineModel id */
  ref: string
}

export interface TavilyConfig {
  apiKey?: string
}

export interface IMessageConfig {
  enabled?: boolean
  frequencySec?: number
  activeModel?: ActiveModel
  contacts?: string[]
  contactProfiles?: Array<{
    name: string
    phones?: string[]
    emails?: string[]
  }>
  smartFilter?: boolean
  draftReply?: boolean
  autoReply?: boolean
  logMessages?: boolean
}

export interface RovenConfig {
  activeModel: ActiveModel
  localModel: string
  providers: Record<string, ProviderConfig>
  onlineModels: OnlineModelEntry[]
  tavily: TavilyConfig
  imessage: IMessageConfig
}

const DEFAULT_CONFIG: RovenConfig = {
  activeModel: { source: 'local', ref: '' },
  localModel: '',
  providers: {},
  onlineModels: [],
  tavily: {},
  imessage: {
    enabled: false,
    frequencySec: 5,
    contacts: [],
    contactProfiles: [],
    smartFilter: true,
    draftReply: false,
    autoReply: false,
    logMessages: false,
  },
}

function ensureDir(): void {
  fs.mkdirSync(ROVEN_DIR, { recursive: true })
}

function uid(): string {
  return `om-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
}

export function loadConfig(): RovenConfig {
  ensureDir()
  if (!fs.existsSync(CONFIG_PATH)) {
    return { ...DEFAULT_CONFIG }
  }
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf-8')
    const parsed = JSON.parse(raw)
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      tavily: { ...DEFAULT_CONFIG.tavily, ...(parsed.tavily ?? {}) },
      imessage: { ...DEFAULT_CONFIG.imessage, ...(parsed.imessage ?? {}) },
    }
  } catch {
    return { ...DEFAULT_CONFIG }
  }
}

export function saveConfig(config: RovenConfig): void {
  ensureDir()
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8')
}

export function updateConfig(patch: Partial<RovenConfig>): RovenConfig {
  const config = loadConfig()
  const merged = {
    ...config,
    ...patch,
    tavily: patch.tavily ? { ...config.tavily, ...patch.tavily } : config.tavily,
    imessage: patch.imessage ? { ...config.imessage, ...patch.imessage } : config.imessage,
  }
  saveConfig(merged)
  return merged
}

/**
 * 启动时自动迁移：从数据库 settings 表读取旧配置，写入 config.json
 * 只在 config.json 没有 providers 和 onlineModels 时执行
 */
export function migrateFromDbIfNeeded(): void {
  const config = loadConfig()
  const hasProviders = config.providers && Object.keys(config.providers).length > 0
  const hasOnlineModels = config.onlineModels && config.onlineModels.length > 0
  if (hasProviders || hasOnlineModels) return

  console.log('[config] config.json is empty, attempting migration from DB...')

  try {
    // 读旧的 online_model_configs（新格式数组）
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('online_model_configs') as { value: string } | undefined
    if (row?.value) {
      const oldConfigs = JSON.parse(row.value)
      if (Array.isArray(oldConfigs) && oldConfigs.length > 0) {
        const providers: Record<string, ProviderConfig> = {}
        const onlineModels: OnlineModelEntry[] = []

        for (const cfg of oldConfigs) {
          const providerKey = `custom-${cfg.id}`
          providers[providerKey] = {
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            defaultModel: cfg.modelName,
          }
          onlineModels.push({
            id: cfg.id,
            provider: providerKey,
            label: cfg.label || cfg.modelName,
            modelName: cfg.modelName,
          })
        }

        // 读 activeModel
        const activeRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('active_model_source') as { value: string } | undefined
        let activeModel: ActiveModel = { source: 'local', ref: '' }
        if (activeRow?.value === 'online' && onlineModels.length > 0) {
          activeModel = { source: 'online', ref: onlineModels[0].id }
        }

        saveConfig({ ...DEFAULT_CONFIG, activeModel, providers, onlineModels })
        console.log(`[config] migrated ${onlineModels.length} online model(s) from DB`)
        return
      }
    }

    // 读旧的单个 online_model_config
    const legacyRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('online_model_config') as { value: string } | undefined
    if (legacyRow?.value) {
      const old = JSON.parse(legacyRow.value)
      if (old.baseUrl && old.modelName) {
        const id = uid()
        const providerKey = 'custom-legacy'
        const providers: Record<string, ProviderConfig> = {
          [providerKey]: {
            baseUrl: old.baseUrl,
            apiKey: old.apiKey,
            defaultModel: old.modelName,
          },
        }
        const onlineModels: OnlineModelEntry[] = [{
          id,
          provider: providerKey,
          label: old.modelName,
          modelName: old.modelName,
        }]

        const activeRow = db.prepare('SELECT value FROM settings WHERE key = ?').get('active_model_source') as { value: string } | undefined
        const activeModel: ActiveModel = activeRow?.value === 'online'
          ? { source: 'online', ref: id }
          : { source: 'local', ref: '' }

        saveConfig({ ...DEFAULT_CONFIG, activeModel, providers, onlineModels })
        console.log('[config] migrated legacy single online model from DB')
        return
      }
    }

    console.log('[config] no old config found in DB, starting fresh')
  } catch (err) {
    console.error('[config] migration failed:', err)
  }
}
