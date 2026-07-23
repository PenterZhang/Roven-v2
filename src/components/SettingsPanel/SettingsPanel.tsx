import { useState, useEffect, useRef } from 'react'
import {
  Settings,
  User,
  Cpu,
  MessageCircle,
  Palette,
  X,
  Monitor,
  Bell,
  Globe,
  Zap,
  Shield,
  Sliders,
  Type,
  Layout,
  ToggleLeft,
  ToggleRight,
  Cloud,
  HardDrive,
  RefreshCw,
  CheckCircle,
  Check,
  Plus,
  Loader2,
  Server,
  Database,
  Activity,
} from 'lucide-react'
import { useModelStore } from '@/stores/modelStore'
import { useUIStore } from '@/stores/uiStore'
import { useChatStore } from '@/stores/chatStore'
import styles from './SettingsPanel.module.scss'

type SettingsTab = 'general' | 'model' | 'search' | 'imessage' | 'theme'

interface IMessageRecentMessage {
  id: number
  sourceRowId?: number
  text: string
  handle: string | null
  contactName?: string
  service: string | null
  isFromMe: boolean
  date: string | null
  draft?: string
  draftStatus?: 'idle' | 'generating' | 'ready' | 'error'
  draftError?: string
}

interface IMessageContactProfile {
  name: string
  phones: string[]
  emails: string[]
}

const TABS: { key: SettingsTab; label: string; icon: React.ReactNode }[] = [
  { key: 'general', label: '通用设置', icon: <Settings size={18} /> },
  { key: 'model', label: '模型配置', icon: <Cpu size={18} /> },
  { key: 'search', label: '联网搜索', icon: <Globe size={18} /> },
  { key: 'imessage', label: 'iMessage 检测', icon: <MessageCircle size={18} /> },
  { key: 'theme', label: '主题设置', icon: <Palette size={18} /> },
]

const THEMES = [
  { name: '暗夜紫', color: '#7c5cfc', bg: '#0d0d0d' },
  { name: '深海蓝', color: '#3b82f6', bg: '#0a0f1a' },
  { name: '翡翠绿', color: '#10b981', bg: '#0a1410' },
  { name: '琥珀橙', color: '#f59e0b', bg: '#140f0a' },
  { name: '玫瑰红', color: '#f43f5e', bg: '#140a0d' },
  { name: '纯白光', color: '#6366f1', bg: '#f8f9fa' },
]

// Color helpers
function hexToRgb(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16)
  const g = parseInt(hex.slice(3, 5), 16)
  const b = parseInt(hex.slice(5, 7), 16)
  return [r, g, b]
}

function adjustBrightness(hex: string, percent: number): string {
  const [r, g, b] = hexToRgb(hex)
  const clamp = (v: number) => Math.max(0, Math.min(255, v))
  const nr = clamp(Math.round(r + (r * percent) / 100))
  const ng = clamp(Math.round(g + (g * percent) / 100))
  const nb = clamp(Math.round(b + (b * percent) / 100))
  return `#${nr.toString(16).padStart(2, '0')}${ng.toString(16).padStart(2, '0')}${nb.toString(16).padStart(2, '0')}`
}

function adjustBg(hex: string, amount: number): string {
  const [r, g, b] = hexToRgb(hex)
  const clamp = (v: number) => Math.max(0, Math.min(255, v))
  return `#${clamp(r + amount).toString(16).padStart(2, '0')}${clamp(g + amount).toString(16).padStart(2, '0')}${clamp(b + amount).toString(16).padStart(2, '0')}`
}

interface ToggleProps {
  label: string
  desc?: string
  value: boolean
  onChange: (v: boolean) => void
}

function ToggleRow({ label, desc, value, onChange }: ToggleProps) {
  return (
    <div className={styles.toggleRow}>
      <div className={styles.toggleInfo}>
        <span className={styles.toggleLabel}>{label}</span>
        {desc && <span className={styles.toggleDesc}>{desc}</span>}
      </div>
      <button
        className={`${styles.toggle} ${value ? styles.toggleOn : ''}`}
        onClick={() => onChange(!value)}
      >
        {value ? <ToggleRight size={22} /> : <ToggleLeft size={22} />}
      </button>
    </div>
  )
}

interface SliderProps {
  label: string
  value: number
  min: number
  max: number
  step: number
  unit?: string
  onChange: (v: number) => void
}

function SliderRow({ label, value, min, max, step, unit = '', onChange }: SliderProps) {
  return (
    <div className={styles.sliderRow}>
      <div className={styles.sliderHeader}>
        <span className={styles.sliderLabel}>{label}</span>
        <span className={styles.sliderValue}>{value}{unit}</span>
      </div>
      <input
        type="range"
        className={styles.slider}
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
      />
    </div>
  )
}

export default function SettingsPanel() {
  const [activeTab, setActiveTab] = useState<SettingsTab>('general')

  // General
  const [username, setUsername] = useState('Roven User')
  const [autoStart, setAutoStart] = useState(true)
  const [notifications, setNotifications] = useState(true)
  const [soundEffects, setSoundEffects] = useState(false)

  // Model — use shared store
  const {
    localModel, localModels, setLocalModel, fetchLocalModels,
    providers, setProvider, removeProvider,
    onlineModels, addOnlineModel, removeOnlineModel,
    activeModel, setActiveModel, loadAll,
  } = useModelStore()
  const [temperature, setTemperature] = useState(0.7)
  const [maxTokens, setMaxTokens] = useState(4096)
  const [streamEnabled, setStreamEnabled] = useState(true)

  // 测试连接状态（per provider）
  const [testStatuses, setTestStatuses] = useState<Record<string, 'idle' | 'testing' | 'success' | 'error'>>({})
  const [testResults, setTestResults] = useState<Record<string, string>>({})

  // 新增供应商表单
  const [showAddProvider, setShowAddProvider] = useState(false)
  const [newProviderName, setNewProviderName] = useState('')
  const [newProvider, setNewProvider] = useState({ baseUrl: '', apiKey: '' })

  // Search
  const [tavilyApiKey, setTavilyApiKey] = useState('')
  const [tavilyStatus, setTavilyStatus] = useState<'idle' | 'testing' | 'success' | 'error'>('idle')
  const [tavilyResult, setTavilyResult] = useState('')

  // 新增模型表单（包含能力配置）
  const [showAddModel, setShowAddModel] = useState(false)
  const [newModel, setNewModel] = useState({
    provider: '',
    label: '',
    modelName: '',
    endpoints: {
      chat: '/chat/completions',
      images: '/images/generations',
      videos: '/videos',
    },
    endpointModels: {
      images: '',
      videos: '',
    },
  })

  // 启动时加载持久化配置
  useEffect(() => {
    loadAll()
    loadTavilyConfig()
    loadIMessageConfig()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [ollamaStatus, setOllamaStatus] = useState<'connected' | 'disconnected' | 'scanning'>('disconnected')
  const [ollamaUrl, setOllamaUrl] = useState('http://localhost:11434')

  // iMessage
  const [imsgEnabled, setImsgEnabled] = useState(false)
  const [imsgStatus, setImsgStatus] = useState<'connected' | 'disconnected' | 'error' | 'scanning'>('disconnected')
  const [imsgFrequency, setImsgFrequency] = useState(5)
  const [imsgFilter, setImsgFilter] = useState(true)
  const [imsgLog, setImsgLog] = useState(false)
  const [imsgDraftReply, setImsgDraftReply] = useState(false)
  const [imsgAutoReply, setImsgAutoReply] = useState(false)
  const [imsgContactProfiles, setImsgContactProfiles] = useState<IMessageContactProfile[]>([])
  const [showIMessageContactModal, setShowIMessageContactModal] = useState(false)
  const [imsgContactForm, setImsgContactForm] = useState({ name: '', phone: '', email: '' })
  const [imsgResult, setImsgResult] = useState('')
  const [imsgMessages, setImsgMessages] = useState<IMessageRecentMessage[]>([])
  const imsgCursorRef = useRef(0)
  const imsgPollingRef = useRef(false)
  const appendIMessageIncoming = useChatStore((s) => s.appendIMessageIncoming)
  const pushIMessageDraft = useChatStore((s) => s.pushIMessageDraft)
  const mergeIMessageContactConversations = useChatStore((s) => s.mergeIMessageContactConversations)

  // Theme
  const [selectedTheme, setSelectedTheme] = useState(0)
  const [fontSize, setFontSize] = useState(14)
  const [radius, setRadius] = useState(12)
  const [compactMode, setCompactMode] = useState(false)
  const [showTimestamp, setShowTimestamp] = useState(true)

  // Apply theme to CSS variables
  useEffect(() => {
    const root = document.documentElement
    const theme = THEMES[selectedTheme]

    // Accent colors
    const r = parseInt(theme.color.slice(1, 3), 16)
    const g = parseInt(theme.color.slice(3, 5), 16)
    const b = parseInt(theme.color.slice(5, 7), 16)

    root.style.setProperty('--accent', theme.color)
    root.style.setProperty('--accent-hover', adjustBrightness(theme.color, -15))
    root.style.setProperty('--accent-glow', `rgba(${r}, ${g}, ${b}, 0.15)`)
    root.style.setProperty('--bg-bubble-user', theme.color)

    // 用户消息选中样式：使用白色半透明背景
    root.style.setProperty('--selection-user-bg', 'rgba(255, 255, 255, 0.3)')
    root.style.setProperty('--selection-user-color', '#ffffff')

    // Background colors
    root.style.setProperty('--bg-primary', theme.bg)
    root.style.setProperty('--bg-secondary', adjustBg(theme.bg, 5))
    root.style.setProperty('--bg-sidebar', adjustBg(theme.bg, -2))
    root.style.setProperty('--bg-input', adjustBg(theme.bg, 10))
    root.style.setProperty('--bg-hover', adjustBg(theme.bg, 15))
    root.style.setProperty('--bg-bubble-assistant', adjustBg(theme.bg, 14))

    // Font size & radius
    root.style.setProperty('--font-size-base', `${fontSize}px`)
    root.style.setProperty('--radius-md', `${radius}px`)
    root.style.setProperty('--radius-lg', `${radius + 4}px`)
    root.style.setProperty('--radius-xl', `${radius + 8}px`)
  }, [selectedTheme, fontSize, radius])

  const statusMap = {
    connected: { text: '已连接', color: '#10b981' },
    disconnected: { text: '未连接', color: '#666' },
    error: { text: '连接错误', color: '#f43f5e' },
    scanning: { text: '检测中', color: '#f59e0b' },
  }

  const renderGeneral = () => (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>
        <User size={16} /> 个人信息
      </h3>
      <div className={styles.field}>
        <label className={styles.label}>用户名</label>
        <input
          className={styles.input}
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          placeholder="输入用户名"
        />
      </div>

      <h3 className={styles.sectionTitle}>
        <Monitor size={16} /> 应用行为
      </h3>
      <ToggleRow label="开机自启动" desc="系统启动时自动运行 Roven" value={autoStart} onChange={setAutoStart} />
      <ToggleRow label="通知提醒" desc="收到新消息时弹出系统通知" value={notifications} onChange={setNotifications} />
      <ToggleRow label="提示音效" desc="发送和接收消息时播放音效" value={soundEffects} onChange={setSoundEffects} />

      <h3 className={styles.sectionTitle}>
        <Shield size={16} /> 数据与隐私
      </h3>
      <div className={styles.btnRow}>
        <button className={styles.dangerBtn}>清除所有对话</button>
      </div>
    </div>
  )

  const handleScanOllama = async () => {
    setOllamaStatus('scanning')
    try {
      const resp = await fetch(`http://localhost:3900/api/ollama/scan?host=${encodeURIComponent(ollamaUrl)}`)
      const data = await resp.json()
      if (data.success) {
        setOllamaStatus('connected')
        // 同步到全局 modelStore，输入框模型下拉也能拿到数据
        await fetchLocalModels()
      } else {
        setOllamaStatus('disconnected')
      }
    } catch {
      setOllamaStatus('disconnected')
    }
  }

  const handleTestConnection = async (providerName: string) => {
    const prov = providers[providerName]
    if (!prov || !prov.baseUrl) return
    setTestStatuses(s => ({ ...s, [providerName]: 'testing' }))
    setTestResults(s => ({ ...s, [providerName]: '' }))
    try {
      const resp = await fetch('http://localhost:3900/api/config/test-provider', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          baseUrl: prov.baseUrl,
          apiKey: prov.apiKey,
          modelName: prov.defaultModel,
        }),
      })
      const data = await resp.json()
      if (data.success) {
        setTestStatuses(s => ({ ...s, [providerName]: 'success' }))
        const modelInfo = data.modelExists === true
          ? `✓ 模型 ${prov.defaultModel} 可用`
          : data.modelExists === false
            ? `⚠ 未找到模型 ${prov.defaultModel}，可用模型：${(data.models || []).slice(0, 5).join(', ')}`
            : `连接成功，发现 ${data.models?.length ?? 0} 个模型`
        setTestResults(s => ({ ...s, [providerName]: modelInfo }))
      } else {
        setTestStatuses(s => ({ ...s, [providerName]: 'error' }))
        setTestResults(s => ({ ...s, [providerName]: data.error || '连接失败' }))
      }
    } catch {
      setTestStatuses(s => ({ ...s, [providerName]: 'error' }))
      setTestResults(s => ({ ...s, [providerName]: '无法连接到后端服务' }))
    }
  }

  const handleAddProvider = () => {
    if (!newProviderName || !newProvider.baseUrl) return
    setProvider(newProviderName, {
      baseUrl: newProvider.baseUrl,
      apiKey: newProvider.apiKey,
      defaultModel: '',
    })
    setNewProviderName('')
    setNewProvider({ baseUrl: '', apiKey: '' })
    setShowAddProvider(false)
  }

  const handleAddOnlineModel = () => {
    if (!newModel.provider || !newModel.modelName) return
    // 更新供应商配置，添加 endpoints 和 endpointModels
    const provider = providers[newModel.provider]
    if (provider) {
      setProvider(newModel.provider, {
        ...provider,
        defaultModel: newModel.modelName,
        endpoints: {
          chat: newModel.endpoints.chat || undefined,
          images: newModel.endpoints.images || undefined,
          videos: newModel.endpoints.videos || undefined,
        },
        endpointModels: {
          images: newModel.endpointModels.images || undefined,
          videos: newModel.endpointModels.videos || undefined,
        },
      })
    }
    const id = addOnlineModel({
      provider: newModel.provider,
      label: newModel.label || newModel.modelName,
      modelName: newModel.modelName,
    })
    setActiveModel({ source: 'online', ref: id })
    setNewModel({
      provider: '',
      label: '',
      modelName: '',
      endpoints: { chat: '/chat/completions', images: '/images/generations', videos: '/videos' },
      endpointModels: { images: '', videos: '' },
    })
    setShowAddModel(false)
  }

  const loadTavilyConfig = async () => {
    try {
      const resp = await fetch('http://localhost:3900/api/config')
      const data = await resp.json()
      if (data.success) {
        setTavilyApiKey(data.config?.tavily?.apiKey || '')
      }
    } catch {
      // server not running, ignore
    }
  }

  const saveTavilyConfig = async (apiKey = tavilyApiKey) => {
    const trimmed = apiKey.trim()
    const resp = await fetch('http://localhost:3900/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tavily: { apiKey: trimmed } }),
    })
    if (!resp.ok) {
      throw new Error(await resp.text())
    }
  }

  const handleTestTavily = async () => {
    const key = tavilyApiKey.trim()
    if (!key) {
      setTavilyStatus('error')
      setTavilyResult('请先填写 Tavily API Key')
      return
    }

    setTavilyStatus('testing')
    setTavilyResult('')
    try {
      await saveTavilyConfig(key)
      const resp = await fetch('http://localhost:3900/api/config/test-tavily', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      })
      const data = await resp.json()
      if (data.success) {
        setTavilyStatus('success')
        setTavilyResult('Tavily 连接成功，API Key 可用')
      } else {
        setTavilyStatus('error')
        setTavilyResult(data.error || 'Tavily 检测失败')
      }
    } catch {
      setTavilyStatus('error')
      setTavilyResult('无法连接到后端服务')
    }
  }

  const loadIMessageConfig = async () => {
    try {
      const resp = await fetch('http://localhost:3900/api/config')
      const data = await resp.json()
      if (!data.success) return
      const cfg = data.config?.imessage || {}
      setImsgEnabled(Boolean(cfg.enabled))
      setImsgFrequency(typeof cfg.frequencySec === 'number' ? cfg.frequencySec : 5)
      const legacyContacts = Array.isArray(cfg.contacts) ? cfg.contacts : []
      const profiles = Array.isArray(cfg.contactProfiles) && cfg.contactProfiles.length > 0
        ? cfg.contactProfiles.map((profile: any) => ({
            name: String(profile.name || '').trim(),
            phones: Array.isArray(profile.phones) ? profile.phones.map(String).filter(Boolean) : [],
            emails: Array.isArray(profile.emails) ? profile.emails.map(String).filter(Boolean) : [],
          })).filter((profile: IMessageContactProfile) => profile.name)
        : legacyContacts.map((item: string) => ({
            name: item,
            phones: /@/.test(item) ? [] : [item],
            emails: /@/.test(item) ? [item] : [],
          }))
      setImsgContactProfiles(profiles)
      setImsgFilter(cfg.smartFilter !== false)
      setImsgDraftReply(Boolean(cfg.draftReply))
      setImsgAutoReply(Boolean(cfg.autoReply))
      setImsgLog(Boolean(cfg.logMessages))
    } catch {
      // server not running, ignore
    }
  }

  const flattenIMessageProfiles = (profiles = imsgContactProfiles) => profiles
    .flatMap(profile => [profile.name, ...profile.phones, ...profile.emails])
    .map(item => item.trim())
    .filter(Boolean)

  const saveIMessageConfig = async (overrides: Partial<{
    enabled: boolean
    frequencySec: number
    smartFilter: boolean
    draftReply: boolean
    autoReply: boolean
    logMessages: boolean
    contactProfiles: IMessageContactProfile[]
  }> = {}) => {
    const contactProfiles = overrides.contactProfiles ?? imsgContactProfiles
    const contacts = flattenIMessageProfiles(contactProfiles)
    const resp = await fetch('http://localhost:3900/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        imessage: {
          enabled: overrides.enabled ?? imsgEnabled,
          frequencySec: overrides.frequencySec ?? imsgFrequency,
          contacts,
          contactProfiles,
          smartFilter: overrides.smartFilter ?? imsgFilter,
          draftReply: overrides.draftReply ?? imsgDraftReply,
          autoReply: overrides.autoReply ?? imsgAutoReply,
          logMessages: overrides.logMessages ?? imsgLog,
        },
      }),
    })
    if (!resp.ok) throw new Error(await resp.text())
  }

  const resetIMessageContactForm = () => {
    setImsgContactForm({ name: '', phone: '', email: '' })
  }

  const handleAddIMessageContact = async () => {
    const name = imsgContactForm.name.trim()
    const phone = imsgContactForm.phone.trim()
    const email = imsgContactForm.email.trim()
    if (!name) {
      setImsgResult('联系人称呼不能为空')
      return
    }
    if (!phone && !email) {
      setImsgResult('至少填写手机号或邮箱')
      return
    }

    const nextProfiles = [
      ...imsgContactProfiles.filter(profile => profile.name !== name),
      {
        name,
        phones: phone ? [phone] : [],
        emails: email ? [email] : [],
      },
    ]
    setImsgContactProfiles(nextProfiles)
    await saveIMessageConfig({ contactProfiles: nextProfiles })
    await mergeIMessageContactConversations(nextProfiles[nextProfiles.length - 1])
    resetIMessageContactForm()
    setShowIMessageContactModal(false)
    setImsgResult(`已添加联系人：${name}`)
  }

  const handleRemoveIMessageContact = async (name: string) => {
    const nextProfiles = imsgContactProfiles.filter(profile => profile.name !== name)
    setImsgContactProfiles(nextProfiles)
    await saveIMessageConfig({ contactProfiles: nextProfiles })
  }

  const primeIMessageCursor = async () => {
    const resp = await fetch('http://localhost:3900/api/imessage/cursor')
    const data = await resp.json()
    if (!data.success) {
      setImsgStatus('error')
      setImsgResult(data.status?.hint || data.error || 'iMessage 游标初始化失败')
      return false
    }

    imsgCursorRef.current = typeof data.latestId === 'number' ? data.latestId : 0
    setImsgStatus('connected')
    if (!imsgResult) {
      setImsgResult('监听已就绪，后续只显示新收到的消息')
    }
    return true
  }

  const generateIMessageDraft = async (message: IMessageRecentMessage) => {
    setImsgMessages(prev => prev.map(item => item.id === message.id
      ? { ...item, draftStatus: 'generating', draftError: undefined }
      : item
    ))

    try {
      const resp = await fetch('http://localhost:3900/api/imessage/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: message.text,
          contact: message.handle,
          messageId: message.id,
        }),
      })
      const data = await resp.json()
      if (!data.success) {
        throw new Error(data.error || '草稿生成失败')
      }

      setImsgMessages(prev => prev.map(item => item.id === message.id
        ? { ...item, draftStatus: 'ready', draft: data.draft || '好的，我稍后回复你。' }
        : item
      ))
      await pushIMessageDraft(message.contactName || message.handle || '未知联系人', data.draft || '好的，我稍后回复你。')
    } catch (err: any) {
      setImsgMessages(prev => prev.map(item => item.id === message.id
        ? { ...item, draftStatus: 'error', draftError: err?.message || '草稿生成失败' }
        : item
      ))
    }
  }

  const pollIMessage = async () => {
    if (imsgPollingRef.current) return
    imsgPollingRef.current = true
    try {
      if (imsgCursorRef.current <= 0) {
        await primeIMessageCursor()
        return
      }

      const query = new URLSearchParams({
        limit: '20',
      })

      const resp = await fetch(`http://localhost:3900/api/imessage/poll?${query.toString()}`)
      const data = await resp.json()
      if (!data.success) {
        setImsgStatus('error')
        setImsgResult(data.error || 'iMessage 监听失败')
        return
      }

      if (typeof data.latestId === 'number') {
        imsgCursorRef.current = Math.max(imsgCursorRef.current, data.latestId)
      }

      const incoming = Array.isArray(data.messages) ? data.messages as IMessageRecentMessage[] : []
      if (incoming.length > 0) {
        const maxId = Math.max(...incoming.map(message => message.id))
        imsgCursorRef.current = Math.max(imsgCursorRef.current, maxId)
        const preparedIncoming = incoming.map(message => ({
          ...message,
          draftStatus: imsgDraftReply ? 'generating' as const : 'idle' as const,
        }))
        setImsgMessages(prev => {
          const seen = new Set<number>()
          return [...preparedIncoming.slice().reverse(), ...prev]
            .filter(message => {
              if (seen.has(message.id)) return false
              seen.add(message.id)
              return true
            })
            .slice(0, 20)
        })
        setImsgResult(`捕获到 ${incoming.length} 条新消息`)
        for (const message of incoming) {
          appendIMessageIncoming({
            id: message.sourceRowId || message.id,
            text: message.text,
            handle: message.contactName || message.handle,
            date: message.date,
          })
        }
        if (imsgDraftReply) {
          for (const message of incoming) {
            generateIMessageDraft(message)
          }
        }
      } else if ((data.candidateCount ?? 0) > 0 && (data.filteredCount ?? 0) > 0) {
        setImsgResult(`发现 ${data.candidateCount} 条新消息，但 ${data.filteredCount} 条未命中联系人档案`)
      } else if ((data.scannedCount ?? 0) > 0 && (data.insertedCount ?? 0) > 0) {
        setImsgResult(`扫描到 ${data.insertedCount} 条新记录，但没有命中联系人档案`)
      } else if ((data.scannedCount ?? 0) > 0) {
        setImsgResult(`扫描到 ${data.scannedCount} 条记录，但没有新增可处理消息`)
      }
      setImsgStatus('connected')
    } catch {
      setImsgStatus('error')
      setImsgResult('无法连接到后端 iMessage 监听服务')
    } finally {
      imsgPollingRef.current = false
    }
  }

  const handleTestIMessage = async () => {
    setImsgStatus('scanning')
    setImsgResult('')
    setImsgMessages([])
    try {
      await saveIMessageConfig()
      const resp = await fetch('http://localhost:3900/api/imessage/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      })
      const data = await resp.json()
      if (data.success) {
        setImsgStatus('connected')
        setImsgResult(`Messages 数据库可读，最近可解析文本消息 ${data.messages?.length ?? 0} 条`)
        setImsgMessages(data.messages || [])
        imsgCursorRef.current = typeof data.latestId === 'number'
          ? data.latestId
          : Math.max(0, ...(data.messages || []).map((message: IMessageRecentMessage) => message.id))
      } else {
        setImsgStatus('error')
        setImsgResult(data.status?.hint || data.error || 'iMessage 检测失败')
      }
    } catch {
      setImsgStatus('error')
      setImsgResult('无法连接到后端服务')
    }
  }

  useEffect(() => {
    if (!imsgEnabled) return

    let disposed = false
    const intervalMs = Math.max(1, Math.min(60, imsgFrequency)) * 1000

    const start = async () => {
      await saveIMessageConfig().catch(() => {})
      if (disposed) return
      await primeIMessageCursor()
      if (disposed) return
      await pollIMessage()
    }

    start()
    const timer = window.setInterval(() => {
      if (!disposed) {
        pollIMessage()
      }
    }, intervalMs)

    return () => {
      disposed = true
      window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [imsgEnabled, imsgFrequency, imsgContactProfiles, imsgDraftReply])

  const renderOnlineModels = () => {
    const providerNames = Object.keys(providers)
    return (
      <>
        <h3 className={styles.sectionTitle}>
          <Cloud size={16} /> 供应商配置
        </h3>
        <p className={styles.sectionDesc}>
          支持所有兼容 OpenAI API 格式的服务（OpenAI、DeepSeek、通义千问、Moonshot、OpenRouter 等）
        </p>

        {/* 已配置的供应商列表 */}
        {providerNames.map(name => {
          const prov = providers[name]
          const testStatus = testStatuses[name] || 'idle'
          const testResult = testResults[name] || ''
          const modelsUsing = onlineModels.filter(m => m.provider === name)
          return (
            <div key={name} className={styles.modelCard}>
              <div className={styles.modelCardHeader}>
                <div className={styles.modelCardLeft}>
                  <Server size={16} />
                  <span className={styles.modelName}>{name}</span>
                </div>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <button
                    className={styles.dangerBtn}
                    style={{ padding: '4px 10px', fontSize: 12 }}
                    onClick={() => removeProvider(name)}
                  >
                    删除
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                <div className={styles.field} style={{ marginBottom: 0 }}>
                  <label className={styles.label}>API Base URL</label>
                  <input
                    className={styles.input}
                    value={prov.baseUrl}
                    onChange={(e) => setProvider(name, { ...prov, baseUrl: e.target.value })}
                    placeholder="https://api.deepseek.com/v1（不需要加 /chat/completions）"
                  />
                </div>
                <div className={styles.field} style={{ marginBottom: 0 }}>
                  <label className={styles.label}>API Key</label>
                  <input
                    className={styles.input}
                    type="password"
                    value={prov.apiKey || ''}
                    onChange={(e) => setProvider(name, { ...prov, apiKey: e.target.value })}
                    placeholder="sk-..."
                  />
                </div>
                <div className={styles.field} style={{ marginBottom: 0 }}>
                  <label className={styles.label}>默认模型</label>
                  <input
                    className={styles.input}
                    value={prov.defaultModel}
                    onChange={(e) => setProvider(name, { ...prov, defaultModel: e.target.value })}
                    placeholder="deepseek-chat"
                  />
                </div>
              </div>

              {/* Endpoints 配置 */}
              <details style={{ marginTop: 8 }}>
                <summary style={{ fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer', marginBottom: 6 }}>
                  Endpoints（可选，默认使用标准 OpenAI 路径）
                </summary>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>Chat Endpoint</label>
                    <input
                      className={styles.input}
                      value={prov.endpoints?.chat || ''}
                      onChange={(e) => setProvider(name, { ...prov, endpoints: { ...prov.endpoints, chat: e.target.value || undefined } })}
                      placeholder="/chat/completions"
                    />
                  </div>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>Images Endpoint</label>
                    <input
                      className={styles.input}
                      value={prov.endpoints?.images || ''}
                      onChange={(e) => setProvider(name, { ...prov, endpoints: { ...prov.endpoints, images: e.target.value || undefined } })}
                      placeholder="/images/generations"
                    />
                  </div>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>Videos Endpoint</label>
                    <input
                      className={styles.input}
                      value={prov.endpoints?.videos || ''}
                      onChange={(e) => setProvider(name, { ...prov, endpoints: { ...prov.endpoints, videos: e.target.value || undefined } })}
                      placeholder="/videos"
                    />
                  </div>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>图片生成模型</label>
                    <input
                      className={styles.input}
                      value={prov.endpointModels?.images || ''}
                      onChange={(e) => setProvider(name, { ...prov, endpointModels: { ...prov.endpointModels, images: e.target.value || undefined } })}
                      placeholder="如 agnes-image-2.1-flash（留空用默认模型）"
                    />
                  </div>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>视频生成模型</label>
                    <input
                      className={styles.input}
                      value={prov.endpointModels?.videos || ''}
                      onChange={(e) => setProvider(name, { ...prov, endpointModels: { ...prov.endpointModels, videos: e.target.value || undefined } })}
                      placeholder="如 agnes-video-v2.0（留空用默认模型）"
                    />
                  </div>
                </div>
              </details>

              {/* 使用此供应商的模型 */}
              {modelsUsing.length > 0 && (
                <div style={{ marginTop: 8 }}>
                  <span className={styles.fieldHint}>使用此供应商的模型：</span>
                  {modelsUsing.map(entry => {
                    const isActive = activeModel.source === 'online' && activeModel.ref === entry.id
                    return (
                      <div key={entry.id} className={`${styles.modelCard} ${isActive ? styles.modelCardActive : ''}`} style={{ marginTop: 4 }}>
                        <div className={styles.modelCardHeader}>
                          <div className={styles.modelCardLeft}>
                            <Cloud size={14} />
                            <span className={styles.modelName}>{entry.label}</span>
                            <span className={styles.modelTag}>{entry.modelName}</span>
                          </div>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                            {isActive && <CheckCircle size={14} className={styles.checkIcon} />}
                            <button
                              className={styles.primaryBtn}
                              style={{ padding: '2px 8px', fontSize: 11 }}
                              onClick={() => setActiveModel({ source: 'online', ref: entry.id })}
                            >
                              使用
                            </button>
                            <button
                              className={styles.dangerBtn}
                              style={{ padding: '2px 8px', fontSize: 11 }}
                              onClick={() => removeOnlineModel(entry.id)}
                            >
                              删除
                            </button>
                          </div>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}

              {/* 测试按钮 */}
              <div className={styles.btnRow} style={{ marginTop: 8 }}>
                <button
                  className={styles.primaryBtn}
                  onClick={() => handleTestConnection(name)}
                  disabled={testStatus === 'testing' || !prov.baseUrl}
                >
                  {testStatus === 'testing' ? (
                    <><Loader2 size={14} className={styles.spin} /> 测试中</>
                  ) : (
                    <><Zap size={14} /> 测试连接</>
                  )}
                </button>
              </div>
              {testStatus !== 'idle' && testStatus !== 'testing' && (
                <div className={styles.statusCard}>
                  <div className={styles.statusDot} style={{
                    background: testStatus === 'success' ? '#10b981' : '#f43f5e'
                  }} />
                  <div className={styles.statusInfo}>
                    <span className={styles.statusText}>
                      {testStatus === 'success' ? '连接成功' : '连接失败'}
                    </span>
                    <span className={styles.statusDesc}>{testResult}</span>
                  </div>
                </div>
              )}
            </div>
          )
        })}

        {/* 添加供应商 */}
        {showAddProvider ? (
          <div className={styles.modelCard} style={{ borderStyle: 'dashed' }}>
            <div className={styles.modelCardHeader}>
              <div className={styles.modelCardLeft}>
                <Server size={16} />
                <span className={styles.modelName}>添加供应商</span>
              </div>
              <button className={styles.dangerBtn} style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setShowAddProvider(false)}>
                取消
              </button>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              <div className={styles.field} style={{ marginBottom: 0 }}>
                <label className={styles.label}>供应商名称</label>
                <input
                  className={styles.input}
                  value={newProviderName}
                  onChange={(e) => setNewProviderName(e.target.value)}
                  placeholder="如：deepseek、openai、moonshot"
                />
                <span className={styles.fieldHint}>自定义名称，用于区分不同服务</span>
              </div>
              <div className={styles.field} style={{ marginBottom: 0 }}>
                <label className={styles.label}>API Base URL</label>
                <input
                  className={styles.input}
                  value={newProvider.baseUrl}
                  onChange={(e) => setNewProvider(p => ({ ...p, baseUrl: e.target.value }))}
                  placeholder="https://api.deepseek.com/v1（不需要加 /chat/completions）"
                />
              </div>
              <div className={styles.field} style={{ marginBottom: 0 }}>
                <label className={styles.label}>API Key</label>
                <input
                  className={styles.input}
                  type="password"
                  value={newProvider.apiKey}
                  onChange={(e) => setNewProvider(p => ({ ...p, apiKey: e.target.value }))}
                  placeholder="sk-..."
                />
                <span className={styles.fieldHint}>密钥仅存储在本地 ~/.roven/config.json</span>
              </div>
            </div>
            <div className={styles.btnRow} style={{ marginTop: 8 }}>
              <button
                className={styles.primaryBtn}
                onClick={handleAddProvider}
                disabled={!newProviderName || !newProvider.baseUrl}
              >
                <Check size={14} /> 添加供应商
              </button>
            </div>
          </div>
        ) : (
          <button className={styles.primaryBtn} onClick={() => setShowAddProvider(true)} style={{ width: '100%' }}>
            <Plus size={14} /> 添加供应商
          </button>
        )}

        {/* 添加模型 */}
        {providerNames.length > 0 && (
          <>
            <h3 className={styles.sectionTitle} style={{ marginTop: 16 }}>
              <Cloud size={16} /> 模型
            </h3>
            {showAddModel ? (
              <div className={styles.modelCard} style={{ borderStyle: 'dashed' }}>
                <div className={styles.modelCardHeader}>
                  <div className={styles.modelCardLeft}>
                    <Cloud size={16} />
                    <span className={styles.modelName}>添加模型</span>
                  </div>
                  <button className={styles.dangerBtn} style={{ padding: '4px 10px', fontSize: 12 }} onClick={() => setShowAddModel(false)}>
                    取消
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>供应商</label>
                    <select
                      className={styles.input}
                      value={newModel.provider}
                      onChange={(e) => setNewModel(m => ({ ...m, provider: e.target.value }))}
                    >
                      <option value="">选择供应商</option>
                      {providerNames.map(name => (
                        <option key={name} value={name}>{name}</option>
                      ))}
                    </select>
                  </div>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>模型名称</label>
                    <input
                      className={styles.input}
                      value={newModel.modelName}
                      onChange={(e) => setNewModel(m => ({ ...m, modelName: e.target.value }))}
                      placeholder="deepseek-reasoner"
                    />
                    <span className={styles.fieldHint}>填写 API 服务商提供的模型 ID</span>
                  </div>
                  <div className={styles.field} style={{ marginBottom: 0 }}>
                    <label className={styles.label}>别名（可选）</label>
                    <input
                      className={styles.input}
                      value={newModel.label}
                      onChange={(e) => setNewModel(m => ({ ...m, label: e.target.value }))}
                      placeholder="如：DeepSeek R1"
                    />
                  </div>
                </div>

                {/* 能力配置 */}
                <details style={{ marginTop: 12 }}>
                  <summary style={{ fontSize: 12, color: 'var(--text-muted)', cursor: 'pointer', marginBottom: 6 }}>
                    能力配置（可选，默认使用标准 OpenAI 路径）
                  </summary>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <div className={styles.field} style={{ marginBottom: 0 }}>
                      <label className={styles.label}>Chat Endpoint</label>
                      <input
                        className={styles.input}
                        value={newModel.endpoints.chat}
                        onChange={(e) => setNewModel(m => ({ ...m, endpoints: { ...m.endpoints, chat: e.target.value } }))}
                        placeholder="/chat/completions"
                      />
                    </div>
                    <div className={styles.field} style={{ marginBottom: 0 }}>
                      <label className={styles.label}>图片 Endpoint</label>
                      <input
                        className={styles.input}
                        value={newModel.endpoints.images}
                        onChange={(e) => setNewModel(m => ({ ...m, endpoints: { ...m.endpoints, images: e.target.value } }))}
                        placeholder="/images/generations"
                      />
                    </div>
                    <div className={styles.field} style={{ marginBottom: 0 }}>
                      <label className={styles.label}>视频 Endpoint</label>
                      <input
                        className={styles.input}
                        value={newModel.endpoints.videos}
                        onChange={(e) => setNewModel(m => ({ ...m, endpoints: { ...m.endpoints, videos: e.target.value } }))}
                        placeholder="/videos"
                      />
                    </div>
                    <div className={styles.field} style={{ marginBottom: 0 }}>
                      <label className={styles.label}>图片生成模型</label>
                      <input
                        className={styles.input}
                        value={newModel.endpointModels.images}
                        onChange={(e) => setNewModel(m => ({ ...m, endpointModels: { ...m.endpointModels, images: e.target.value } }))}
                        placeholder="如 agnes-image-2.1-flash（留空用默认模型）"
                      />
                    </div>
                    <div className={styles.field} style={{ marginBottom: 0 }}>
                      <label className={styles.label}>视频生成模型</label>
                      <input
                        className={styles.input}
                        value={newModel.endpointModels.videos}
                        onChange={(e) => setNewModel(m => ({ ...m, endpointModels: { ...m.endpointModels, videos: e.target.value } }))}
                        placeholder="如 agnes-video-v2.0（留空用默认模型）"
                      />
                    </div>
                  </div>
                </details>

                <div className={styles.btnRow} style={{ marginTop: 8 }}>
                  <button
                    className={styles.primaryBtn}
                    onClick={handleAddOnlineModel}
                    disabled={!newModel.provider || !newModel.modelName}
                  >
                    <Check size={14} /> 添加模型
                  </button>
                </div>
              </div>
            ) : (
              <button className={styles.primaryBtn} onClick={() => setShowAddModel(true)} style={{ width: '100%' }}>
                <Plus size={14} /> 添加模型
              </button>
            )}
          </>
        )}
      </>
    )
  }

  const renderLocalModels = () => (
    <>
      <h3 className={styles.sectionTitle}>
        <Server size={16} /> Ollama 连接
      </h3>
      <div className={styles.statusCard}>
        <div className={styles.statusDot} style={{
          background: ollamaStatus === 'connected' ? '#10b981' : ollamaStatus === 'scanning' ? '#f59e0b' : '#666'
        }} />
        <div className={styles.statusInfo}>
          <span className={styles.statusText}>
            {ollamaStatus === 'connected' ? 'Ollama 已连接' : ollamaStatus === 'scanning' ? '正在扫描...' : 'Ollama 未连接'}
          </span>
          <span className={styles.statusDesc}>
            {ollamaStatus === 'connected'
              ? `已发现 ${localModels.length} 个模型`
              : ollamaStatus === 'scanning'
                ? '正在检测本地 Ollama 服务...'
                : '请确保 Ollama 服务已启动'}
          </span>
        </div>
        <button
          className={styles.primaryBtn}
          onClick={handleScanOllama}
          disabled={ollamaStatus === 'scanning'}
        >
          {ollamaStatus === 'scanning' ? (
            <><Loader2 size={14} className={styles.spin} /> 扫描中</>
          ) : (
            <><RefreshCw size={14} /> 扫描</>
          )}
        </button>
      </div>

      <div className={styles.field}>
        <label className={styles.label}>Ollama 服务地址</label>
        <input
          className={styles.input}
          value={ollamaUrl}
          onChange={(e) => setOllamaUrl(e.target.value)}
          placeholder="http://localhost:11434"
        />
        <span className={styles.fieldHint}>默认端口 11434，如有修改请更正</span>
      </div>

      <h3 className={styles.sectionTitle}>
        <Database size={16} /> 本地模型列表
      </h3>
      {localModels.length === 0 ? (
        <div className={styles.emptyModels}>
          <HardDrive size={32} strokeWidth={1} />
          <span>暂未发现本地模型</span>
          <span className={styles.emptyHint}>点击上方「扫描」按钮检测 Ollama 中的模型</span>
        </div>
      ) : (
        <div className={styles.modelList}>
          {localModels.map((m) => (
            <div
              key={m.name}
              className={`${styles.modelCard} ${localModel === m.name ? styles.modelCardActive : ''}`}
              onClick={() => setLocalModel(m.name)}
            >
              <div className={styles.modelCardHeader}>
                <div className={styles.modelCardLeft}>
                  <HardDrive size={16} />
                  <span className={styles.modelName}>{m.name}</span>
                </div>
                {localModel === m.name && (
                  <CheckCircle size={16} className={styles.checkIcon} />
                )}
              </div>
              <div className={styles.modelCardMeta}>
                <span className={styles.modelTag}>{m.family}</span>
                <span className={styles.modelTag}>{m.parameter_size}</span>
                <span className={styles.modelTag}>{m.quantization}</span>
                <span className={styles.modelSize}>{m.size}</span>
              </div>
              <div className={styles.modelCardFooter}>
                <Activity size={12} />
                <span>修改于 {m.modified_at ? new Date(m.modified_at).toLocaleDateString('zh-CN') : '-'}</span>
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  )

  const renderModel = () => (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>
        <Cpu size={16} /> 模型配置
      </h3>

      {/* Source Toggle */}
      <div className={styles.sourceToggle}>
        <button
          className={`${styles.sourceBtn} ${activeModel.source === 'online' ? styles.sourceActive : ''}`}
          onClick={() => {
            // 任何时候都能切换到线上模型配置页面
            const newRef = onlineModels.length > 0 ? onlineModels[0].id : ''
            const newModel = { source: 'online' as const, ref: newRef }
            setActiveModel(newModel)
            console.log('[SettingsPanel] Switched to online model config:', newModel)
          }}
        >
          <Cloud size={16} />
          <span>线上模型</span>
        </button>
        <button
          className={`${styles.sourceBtn} ${activeModel.source === 'local' ? styles.sourceActive : ''}`}
          onClick={() => {
            const newModel = { source: 'local' as const, ref: localModel }
            setActiveModel(newModel)
            console.log('[SettingsPanel] Switched to local model:', newModel)
          }}
        >
          <HardDrive size={16} />
          <span>本地模型</span>
        </button>
      </div>

      {/* Content */}
      {activeModel.source === 'online' ? renderOnlineModels() : renderLocalModels()}

      {/* Shared Generation Params */}
      <h3 className={styles.sectionTitle}>
        <Sliders size={16} /> 生成参数
      </h3>
      <SliderRow label="Temperature" value={temperature} min={0} max={2} step={0.1} onChange={setTemperature} />
      <SliderRow label="Max Tokens" value={maxTokens} min={256} max={16384} step={256} onChange={setMaxTokens} />
      <ToggleRow label="流式输出" desc="逐字显示 AI 回复" value={streamEnabled} onChange={setStreamEnabled} />
    </div>
  )

  const renderSearch = () => (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>
        <Globe size={16} /> Tavily 搜索
      </h3>
      <p className={styles.sectionDesc}>
        配置 Tavily API Key 后，后续 SearchRuntime 会使用它进行联网搜索。密钥只保存在本机 ~/.roven/config.json。
      </p>

      <div className={styles.field}>
        <label className={styles.label}>Tavily API Key</label>
        <input
          className={styles.input}
          type="password"
          value={tavilyApiKey}
          onChange={(e) => {
            setTavilyApiKey(e.target.value)
            setTavilyStatus('idle')
            setTavilyResult('')
          }}
          onBlur={() => saveTavilyConfig().catch(() => {})}
          placeholder="tvly-..."
        />
        <span className={styles.fieldHint}>检测时会自动保存；不会写入项目仓库。</span>
      </div>

      <div className={styles.btnRow}>
        <button
          className={styles.primaryBtn}
          onClick={handleTestTavily}
          disabled={tavilyStatus === 'testing' || !tavilyApiKey.trim()}
        >
          {tavilyStatus === 'testing' ? (
            <><Loader2 size={14} className={styles.spin} /> 检测中</>
          ) : (
            <><Zap size={14} /> 检测连接</>
          )}
        </button>
      </div>

      {tavilyStatus !== 'idle' && tavilyStatus !== 'testing' && (
        <div className={styles.statusCard} style={{ marginTop: 12 }}>
          <div className={styles.statusDot} style={{
            background: tavilyStatus === 'success' ? '#10b981' : '#f43f5e',
          }} />
          <div className={styles.statusInfo}>
            <span className={styles.statusText}>
              {tavilyStatus === 'success' ? '检测成功' : '检测失败'}
            </span>
            <span className={styles.statusDesc}>{tavilyResult}</span>
          </div>
        </div>
      )}
    </div>
  )

  const renderIMessage = () => (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>
        <MessageCircle size={16} /> iMessage 通信检测
      </h3>

      <div className={styles.statusCard}>
        <div className={styles.statusDot} style={{ background: statusMap[imsgStatus].color }} />
        <div className={styles.statusInfo}>
          <span className={styles.statusText}>连接状态：{statusMap[imsgStatus].text}</span>
          <span className={styles.statusDesc}>
            {imsgEnabled ? '正在监听 iMessage 消息' : 'iMessage 检测未启用'}
          </span>
        </div>
        <button
          className={styles.primaryBtn}
          onClick={handleTestIMessage}
          disabled={imsgStatus === 'scanning'}
        >
          {imsgStatus === 'scanning' ? (
            <><Loader2 size={14} className={styles.spin} /> 检测中</>
          ) : (
            imsgStatus === 'connected' ? '重新检测' : '检测连接'
          )}
        </button>
      </div>

      {imsgResult && (
        <div className={styles.statusCard} style={{ marginTop: 12 }}>
          <div className={styles.statusDot} style={{
            background: imsgStatus === 'connected' ? '#10b981' : '#f43f5e',
          }} />
          <div className={styles.statusInfo}>
            <span className={styles.statusText}>
              {imsgStatus === 'connected' ? '检测成功' : '检测失败'}
            </span>
            <span className={styles.statusDesc}>{imsgResult}</span>
          </div>
        </div>
      )}

      <ToggleRow
        label="启用检测"
        desc="开启后轮询读取新收到的 iMessage；当前阶段只监听，不自动发送"
        value={imsgEnabled}
        onChange={(value) => {
          setImsgEnabled(value)
          if (!value) {
            saveIMessageConfig({ enabled: value }).catch(() => {})
          }
        }}
      />

      <h3 className={styles.sectionTitle}>
        <Sliders size={16} /> 检测配置
      </h3>
      <SliderRow
        label="监听频率"
        value={imsgFrequency}
        min={1}
        max={60}
        step={1}
        unit="秒"
        onChange={(value) => {
          setImsgFrequency(value)
          saveIMessageConfig({ frequencySec: value }).catch(() => {})
        }}
      />

      <div className={styles.field}>
        <div className={styles.contactHeader}>
          <label className={styles.label}>监听联系人</label>
          <button
            className={styles.secondaryBtn}
            type="button"
            onClick={() => {
              resetIMessageContactForm()
              setShowIMessageContactModal(true)
            }}
          >
            <Plus size={14} /> 添加联系人
          </button>
        </div>
        <div className={styles.contactList}>
          {imsgContactProfiles.length === 0 ? (
            <div className={styles.contactEmpty}>未添加联系人；添加后按“称呼”统一创建 iMessage 会话</div>
          ) : (
            imsgContactProfiles.map(profile => (
              <div className={styles.contactItem} key={profile.name}>
                <div className={styles.contactInfo}>
                  <span className={styles.contactName}>{profile.name}</span>
                  <span className={styles.contactMeta}>
                    {[...profile.phones, ...profile.emails].filter(Boolean).join(' / ') || '未设置账号'}
                  </span>
                </div>
                <button
                  className={styles.iconBtn}
                  type="button"
                  onClick={() => handleRemoveIMessageContact(profile.name).catch(() => {})}
                  title="移除联系人"
                >
                  <X size={14} />
                </button>
              </div>
            ))
          )}
        </div>
        <span className={styles.fieldHint}>同一个人的手机号和邮箱会归并到同一个“iMessage · 称呼”会话。</span>
      </div>

      <h3 className={styles.sectionTitle}>
        <Shield size={16} /> 过滤与响应
      </h3>
      <ToggleRow
        label="智能过滤"
        desc="预留：后续用于过滤垃圾信息和广告"
        value={imsgFilter}
        onChange={(value) => {
          setImsgFilter(value)
          saveIMessageConfig({ smartFilter: value }).catch(() => {})
        }}
      />
      <ToggleRow
        label="生成回复草稿"
        desc="新消息捕获后调用当前模型生成草稿；不会自动发送"
        value={imsgDraftReply}
        onChange={(value) => {
          setImsgDraftReply(value)
          saveIMessageConfig({ draftReply: value }).catch(() => {})
        }}
      />
      <ToggleRow
        label="自动回复"
        desc="预留：当前不会自动发送消息"
        value={imsgAutoReply}
        onChange={(value) => {
          setImsgAutoReply(value)
          saveIMessageConfig({ autoReply: value }).catch(() => {})
        }}
      />
      <ToggleRow
        label="消息日志"
        desc="预留：后续用于记录监听事件"
        value={imsgLog}
        onChange={(value) => {
          setImsgLog(value)
          saveIMessageConfig({ logMessages: value }).catch(() => {})
        }}
      />

      <h3 className={styles.sectionTitle}>
        <Bell size={16} /> 最近检测
      </h3>
      <div className={styles.logList}>
        {imsgMessages.length === 0 ? (
          <div className={styles.logItem}>
            <span className={styles.logTime}>--:--</span>
            <span className={styles.logText}>暂无新消息记录</span>
          </div>
        ) : (
          imsgMessages.map((message) => (
            <div className={styles.logItem} key={message.id}>
              <span className={styles.logTime}>
                {message.date ? new Date(message.date).toLocaleTimeString() : '--:--'}
              </span>
              <div className={styles.logBody}>
                <span className={styles.logText}>
                  {message.isFromMe ? '我' : message.handle || '未知联系人'}：{message.text}
                </span>
                {message.draftStatus === 'generating' && (
                  <span className={styles.draftText}>正在生成回复草稿...</span>
                )}
                {message.draftStatus === 'ready' && message.draft && (
                  <span className={styles.draftText}>草稿：{message.draft}</span>
                )}
                {message.draftStatus === 'error' && (
                  <span className={styles.draftError}>草稿失败：{message.draftError || '未知错误'}</span>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      {showIMessageContactModal && (
        <div className={styles.modalBackdrop}>
          <div className={styles.modalCard}>
            <div className={styles.modalHeader}>
              <span>添加 iMessage 联系人</span>
              <button
                className={styles.iconBtn}
                type="button"
                onClick={() => {
                  resetIMessageContactForm()
                  setShowIMessageContactModal(false)
                }}
              >
                <X size={16} />
              </button>
            </div>
            <div className={styles.field}>
              <label className={styles.label}>称呼</label>
              <input
                className={styles.input}
                value={imsgContactForm.name}
                onChange={(e) => setImsgContactForm(prev => ({ ...prev, name: e.target.value }))}
                placeholder="例如：张三"
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>手机号</label>
              <input
                className={styles.input}
                value={imsgContactForm.phone}
                onChange={(e) => setImsgContactForm(prev => ({ ...prev, phone: e.target.value }))}
                placeholder="+86 138..."
              />
            </div>
            <div className={styles.field}>
              <label className={styles.label}>邮箱</label>
              <input
                className={styles.input}
                value={imsgContactForm.email}
                onChange={(e) => setImsgContactForm(prev => ({ ...prev, email: e.target.value }))}
                placeholder="name@example.com"
              />
            </div>
            <div className={styles.modalActions}>
              <button
                className={styles.secondaryBtn}
                type="button"
                onClick={() => {
                  resetIMessageContactForm()
                  setShowIMessageContactModal(false)
                }}
              >
                取消
              </button>
              <button
                className={styles.primaryBtn}
                type="button"
                onClick={() => handleAddIMessageContact().catch((err) => {
                  setImsgResult(err?.message || '添加联系人失败')
                })}
              >
                确定
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )

  const renderTheme = () => (
    <div className={styles.section}>
      <h3 className={styles.sectionTitle}>
        <Palette size={16} /> 主题配色
      </h3>
      <div className={styles.themeGrid}>
        {THEMES.map((t, i) => (
          <button
            key={t.name}
            className={`${styles.themeCard} ${i === selectedTheme ? styles.themeActive : ''}`}
            onClick={() => setSelectedTheme(i)}
            style={{ '--theme-bg': t.bg, '--theme-color': t.color } as React.CSSProperties}
          >
            <div className={styles.themePreview}>
              <div className={styles.themeSidebar} />
              <div className={styles.themeContent}>
                <div className={styles.themeBubble} />
              </div>
            </div>
            <div className={styles.themeMeta}>
              <span>{t.name}</span>
              <span className={styles.themeColorDot} style={{ background: t.color }} />
            </div>
          </button>
        ))}
      </div>

      <h3 className={styles.sectionTitle}>
        <Type size={16} /> 外观调整
      </h3>
      <SliderRow label="字体大小" value={fontSize} min={12} max={20} step={1} unit="px" onChange={setFontSize} />
      <SliderRow label="圆角大小" value={radius} min={0} max={24} step={2} unit="px" onChange={setRadius} />

      <h3 className={styles.sectionTitle}>
        <Layout size={16} /> 显示选项
      </h3>
      <ToggleRow label="紧凑模式" desc="减少间距，显示更多内容" value={compactMode} onChange={setCompactMode} />
      <ToggleRow label="显示时间戳" desc="在消息旁显示发送时间" value={showTimestamp} onChange={setShowTimestamp} />

      <h3 className={styles.sectionTitle}>
        <Globe size={16} /> 预览
      </h3>
      <div className={styles.previewBox}>
        <div className={styles.previewBubbleUser}>这是一条用户消息</div>
        <div className={styles.previewBubbleAI}>这是 AI 的回复内容，支持 **Markdown** 渲染。</div>
      </div>
    </div>
  )

  const renderContent = () => {
    switch (activeTab) {
      case 'general': return renderGeneral()
      case 'model': return renderModel()
      case 'search': return renderSearch()
      case 'imessage': return renderIMessage()
      case 'theme': return renderTheme()
    }
  }

  const closeSettings = useUIStore((s) => s.closeSettings)

  return (
    <div className={styles.container}>
      <button className={styles.closeBtn} onClick={closeSettings} title="关闭设置 (Esc)">
        <X size={18} />
      </button>
      <div className={styles.tabNav}>
        <div className={styles.tabHeader}>
          <span>设置</span>
        </div>
        {TABS.map((tab) => (
          <button
            key={tab.key}
            className={`${styles.tab} ${activeTab === tab.key ? styles.tabActive : ''}`}
            onClick={() => setActiveTab(tab.key)}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </div>
      <div className={styles.content}>
        {renderContent()}
      </div>
    </div>
  )
}
