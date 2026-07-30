import { useState, useRef, useCallback, useEffect, type KeyboardEvent, type ChangeEvent } from 'react'
import { Send, Plus, FileText, Image, FileCode, X, ChevronDown, Check, HardDrive, Cpu, FolderOpen, Cloud, Globe } from 'lucide-react'
import { isIMessageConversationId, useChatStore } from '@/stores/chatStore'
import { useDraftStore, type AttachedFile, type GenQuality, type GenAspectRatio, type GenDuration, type GenFrameRate } from '@/stores/draftStore'
import { useModelStore } from '@/stores/modelStore'
import { imessageApi, runtimeApi } from '@/utils/api'
import { readFileAsDataURL, isImageFile } from '@/utils/media'
import styles from './MessageInput.module.scss'

const ACCEPT_TYPES = [
  '.txt', '.md', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.csv', '.json', '.xml', '.yaml', '.yml', '.toml',
  '.ts', '.tsx', '.js', '.jsx', '.py', '.go', '.rs', '.java', '.c', '.cpp', '.h',
  '.html', '.css', '.scss', '.less', '.vue', '.svelte',
  '.sh', '.bash', '.zsh', '.sql', '.graphql',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg',
].join(',')

// 生成设置选项
const QUALITY_OPTIONS: { label: string; value: GenQuality }[] = [
  { label: '1080P', value: '1080p' },
  { label: '2K', value: '2k' },
  { label: '4K', value: '4k' },
]

const ASPECT_RATIO_OPTIONS: { label: string; value: GenAspectRatio }[] = [
  { label: '1:1', value: '1:1' },
  { label: '3:4', value: '3:4' },
  { label: '4:3', value: '4:3' },
  { label: '16:9', value: '16:9' },
  { label: '9:16', value: '9:16' },
  { label: '2:3', value: '2:3' },
  { label: '3:2', value: '3:2' },
  { label: '21:9', value: '21:9' },
]

// 视频模型只支持 1:1、4:3、3:4、9:16、16:9
const VIDEO_ASPECT_RATIO_OPTIONS: { label: string; value: GenAspectRatio }[] = [
  { label: '1:1', value: '1:1' },
  { label: '4:3', value: '4:3' },
  { label: '3:4', value: '3:4' },
  { label: '16:9', value: '16:9' },
  { label: '9:16', value: '9:16' },
]

const DURATION_OPTIONS: { label: string; value: GenDuration }[] = [
  { label: '5s', value: 5 },
  { label: '10s', value: 10 },
  { label: '15s', value: 15 },
  { label: '20s', value: 20 },
]

const FRAME_RATE_OPTIONS: { label: string; value: GenFrameRate }[] = [
  { label: '24fps', value: 24 },
  { label: '30fps', value: 30 },
  { label: '60fps', value: 60 },
]

function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i]
}

function getFileIcon(name: string, type?: string) {
  if (type === 'folder') return <FolderOpen size={14} />
  const ext = name.split('.').pop()?.toLowerCase() ?? ''
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'].includes(ext)) return <Image size={14} />
  if (['ts', 'tsx', 'js', 'jsx', 'py', 'go', 'rs', 'java', 'c', 'cpp', 'h', 'html', 'css', 'scss', 'vue', 'svelte', 'sh', 'sql'].includes(ext)) return <FileCode size={14} />
  return <FileText size={14} />
}

function parseIMessageContactName(title: string | undefined): string {
  return (title ?? '')
    .replace(/^iMessage\s*·\s*/, '')
    .trim()
}

export default function MessageInput() {
  const [showAddMenu, setShowAddMenu] = useState(false)
  const [showModelPicker, setShowModelPicker] = useState(false)
  const [isComposing, setIsComposing] = useState(false)
  const [webSearchEnabled, setWebSearchEnabled] = useState(false)
  const [isSendingIMessage, setIsSendingIMessage] = useState(false)
  const [showIMessageDebugComposer, setShowIMessageDebugComposer] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  const addMenuRef = useRef<HTMLDivElement>(null)
  const addMenuCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const modelPickerRef = useRef<HTMLDivElement>(null)

  // 生成设置（来自 draftStore，chatStore 发送时会读取）
  const genSettings = useDraftStore((s) => s.genSettings)
  const setGenSettings = useDraftStore((s) => s.setGenSettings)

  const sendMessage = useChatStore((s) => s.sendMessage)
  const appendIMessageOutgoing = useChatStore((s) => s.appendIMessageOutgoing)
  const stopConversation = useChatStore((s) => s.stopConversation)
  const isStreaming = useChatStore((s) => s.isStreaming)
  const currentId = useChatStore((s) => s.currentId)
  const currentConversation = useChatStore((s) => s.currentConversation())
  const isIMessageConversation = Boolean(currentId && isIMessageConversationId(currentId))

  const {
    currentInputText,
    currentAttachedFiles: rawAttachedFiles,
    updateInputText,
    addFiles,
    removeFile,
    setCurrentDraft,
    loadDraft,
    projectFolder,
    setProjectFolder,
    saveDraftImmediate,
  } = useDraftStore()

  // 确保 currentAttachedFiles 始终是数组
  const currentAttachedFiles = Array.isArray(rawAttachedFiles) ? rawAttachedFiles : []

  const {
    localModel, localModels, setLocalModel, fetchLocalModels,
    onlineModels, providers, activeModel, setActiveModel, loadAll,
  } = useModelStore()

  useEffect(() => {
    loadAll()
    fetchLocalModels()
  }, [loadAll, fetchLocalModels])

  // 切换会话时加载草稿
  useEffect(() => {
    if (currentId) {
      loadDraft(currentId).then(() => {
        setCurrentDraft(currentId)
      })
    } else {
      setCurrentDraft(null)
    }
  }, [currentId, loadDraft, setCurrentDraft])

  useEffect(() => {
    setShowIMessageDebugComposer(false)
  }, [currentId])

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (addMenuRef.current && !addMenuRef.current.contains(e.target as Node)) {
        if (addMenuCloseTimerRef.current) clearTimeout(addMenuCloseTimerRef.current)
        setShowAddMenu(false)
      }
      if (modelPickerRef.current && !modelPickerRef.current.contains(e.target as Node)) setShowModelPicker(false)
    }
    document.addEventListener('mousedown', handler)
    return () => {
      document.removeEventListener('mousedown', handler)
      if (addMenuCloseTimerRef.current) clearTimeout(addMenuCloseTimerRef.current)
    }
  }, [])

  const openAddMenu = useCallback(() => {
    if (addMenuCloseTimerRef.current) {
      clearTimeout(addMenuCloseTimerRef.current)
      addMenuCloseTimerRef.current = null
    }
    setShowAddMenu(true)
  }, [])

  const scheduleCloseAddMenu = useCallback(() => {
    if (addMenuCloseTimerRef.current) clearTimeout(addMenuCloseTimerRef.current)
    addMenuCloseTimerRef.current = setTimeout(() => {
      setShowAddMenu(false)
      addMenuCloseTimerRef.current = null
    }, 120)
  }, [])

  const adjustHeight = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = Math.min(el.scrollHeight, 200) + 'px'
  }, [])

  const handleSend = useCallback(async () => {
    const trimmed = currentInputText.trim()
    if (isIMessageConversation) {
      if (!trimmed || isSendingIMessage) return
      const contactName = parseIMessageContactName(currentConversation?.title)
      if (!contactName) {
        window.alert('无法识别当前 iMessage 联系人')
        return
      }
      try {
        setIsSendingIMessage(true)
        const result = await imessageApi.send({ contactName, text: trimmed })
        updateInputText('')
        if (textareaRef.current) textareaRef.current.style.height = 'auto'
        await saveDraftImmediate()
        await appendIMessageOutgoing({ handle: contactName, text: trimmed, date: new Date().toISOString() })
        if (!result.success) {
          window.alert('iMessage 发送状态未知')
        }
      } catch (err: any) {
        window.alert(`iMessage 发送失败：${err?.message ?? '未知错误'}`)
      } finally {
        setIsSendingIMessage(false)
      }
      return
    }
    if (!trimmed && currentAttachedFiles.length === 0 && !projectFolder) return
    if (isStreaming) return

    const parts = [trimmed]
    if (projectFolder) parts.push(`\n\n📁 项目：${projectFolder.name}`)
    if (currentAttachedFiles.length > 0) parts.push('\n\n📎 附件：' + currentAttachedFiles.map(f => f.name).join(', '))

    // 只清空输入框，项目文件夹常驻
    updateInputText('')
    if (textareaRef.current) textareaRef.current.style.height = 'auto'

    // 立即保存空草稿到后端，防止 sendMessage 切换会话后 loadDraft 拉到旧数据
    await saveDraftImmediate()

    await sendMessage(parts.join(''), { webSearchMode: webSearchEnabled ? 'force' : 'auto' })
  }, [
    currentInputText,
    currentAttachedFiles,
    projectFolder,
    isStreaming,
    isIMessageConversation,
    isSendingIMessage,
    currentConversation?.title,
    sendMessage,
    appendIMessageOutgoing,
    updateInputText,
    saveDraftImmediate,
    webSearchEnabled,
  ])

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !isComposing) {
      e.preventDefault()
      handleSend()
    }
  }

  // Electron 文件夹选择
  const handleFolderSelect = useCallback(async () => {
    const roven = (window as any).roven
    if (!roven?.selectFolder) {
      // 非 Electron 环境，降级到 webkitdirectory
      folderInputRef.current?.click()
      return
    }

    const folderPath = await roven.selectFolder()
    if (!folderPath) return

    const folderName = folderPath.split('/').pop() || folderPath

    setProjectFolder({
      id: `folder-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      name: folderName,
      size: '',
      type: 'folder',
      folderPath, // 绝对路径
    })

    // 触发 CodeRuntime 索引（用绝对路径）
    runtimeApi.index(folderPath).catch(err => {
      console.error('Failed to start indexing:', err)
    })

    setShowAddMenu(false)
  }, [setProjectFolder])

  const handleFileSelect = async (e: ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files
    if (!selected || selected.length === 0) return

    const firstFile = selected[0]
    const isFolder = !!(firstFile as any).webkitRelativePath

    if (isFolder) {
      // Fallback：非 Electron 环境的文件夹选择
      const folderName = (firstFile as any).webkitRelativePath.split('/')[0]
      setProjectFolder({
        id: `folder-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        name: folderName,
        size: `${selected.length} 个文件`,
        type: 'folder',
        folderPath: folderName,
      })
    } else {
      // 普通文件选择（图片文件读取 dataUrl）
      const newFiles: AttachedFile[] = await Promise.all(
        Array.from(selected).map(async (f) => {
          const base: AttachedFile = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            name: f.name,
            size: formatFileSize(f.size),
            type: 'file',
          }
          if (isImageFile(f.name)) {
            base.dataUrl = await readFileAsDataURL(f)
          }
          return base
        })
      )
      addFiles(newFiles)
    }

    setShowAddMenu(false)
    e.target.value = ''
  }

  const handleTextChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    updateInputText(e.target.value)
    adjustHeight()
  }

  // 粘贴图片支持
  const handlePaste = useCallback(async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items
    if (!items) return

    for (const item of items) {
      if (item.type.startsWith('image/')) {
        e.preventDefault()
        const file = item.getAsFile()
        if (!file) continue

        const dataUrl = await readFileAsDataURL(file)
        const newFile: AttachedFile = {
          id: `paste-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          name: file.name || `pasted-image-${Date.now()}.png`,
          size: formatFileSize(file.size),
          type: 'file',
          dataUrl,
        }
        addFiles([newFile])
        break // 只处理第一张图片
      }
    }
  }, [addFiles])

  const activeOnlineEntry = activeModel.source === 'online'
    ? onlineModels.find(m => m.id === activeModel.ref)
    : undefined
  const isOnline = !!activeOnlineEntry
  const currentModelLabel = isOnline
    ? (activeOnlineEntry!.label || activeOnlineEntry!.modelName)
    : (localModel || '选择模型')

  // 根据模型名称判断类型：包含 image 的是图片模型，包含 video 的是视频模型
  const currentModelName = (isOnline ? activeOnlineEntry?.modelName : localModel || '').toLowerCase()
  const isImageModel = /image|图片/.test(currentModelName)
  const isVideoModel = /video|视频/.test(currentModelName)

  const handleQualityChange = (quality: GenQuality) => {
    const prev = useDraftStore.getState().genSettings
    setGenSettings({ ...prev, quality })
  }

  const handleAspectRatioChange = (aspectRatio: GenAspectRatio) => {
    const prev = useDraftStore.getState().genSettings
    setGenSettings({ ...prev, aspectRatio })
  }

  const handleDurationChange = (duration: GenDuration) => {
    const prev = useDraftStore.getState().genSettings
    setGenSettings({ ...prev, duration })
  }

  const handleFrameRateChange = (frameRate: GenFrameRate) => {
    const prev = useDraftStore.getState().genSettings
    setGenSettings({ ...prev, frameRate })
  }

  if (isIMessageConversation && !showIMessageDebugComposer) {
    return (
      <div className={styles.wrapper}>
        <div className={styles.imessageReadOnlyBar}>
          <span className={styles.imessageReadOnlyText}>iMessage 会话由 Roven 处理回复；客户端默认不开放手动发送。</span>
          <button
            className={styles.imessageDebugBtn}
            type="button"
            onClick={() => setShowIMessageDebugComposer(true)}
          >
            调试发送
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className={styles.wrapper}>
      {/* 附件栏：项目文件夹（常驻）+ 普通文件 */}
      {!isIMessageConversation && (projectFolder || currentAttachedFiles.length > 0) && (
        <div className={styles.attachments}>
          {projectFolder && (
            <div key={projectFolder.id} className={styles.fileChip}>
              {getFileIcon(projectFolder.name, 'folder')}
              <span className={styles.fileName}>{projectFolder.name}</span>
              <span className={styles.fileSize}>{projectFolder.size}</span>
              <button className={styles.fileRemove} onClick={() => setProjectFolder(null)}>
                <X size={12} />
              </button>
            </div>
          )}
          {currentAttachedFiles.map(f => (
            <div key={f.id} className={styles.fileChip}>
              {f.dataUrl ? (
                <img src={f.dataUrl} alt={f.name} className={styles.fileThumb} />
              ) : (
                getFileIcon(f.name, f.type)
              )}
              <span className={styles.fileName}>{f.name}</span>
              <span className={styles.fileSize}>{f.size}</span>
              <button className={styles.fileRemove} onClick={() => removeFile(f.id)}>
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {/* 添加按钮 + 生成设置 — 输入框上方 */}
      {!isIMessageConversation && (
      <div className={styles.addWrapper} ref={addMenuRef}>
        <div
          className={styles.addMenuTrigger}
          onMouseEnter={openAddMenu}
          onMouseLeave={scheduleCloseAddMenu}
        >
          <button className={styles.addBtn} onClick={openAddMenu}>
            <Plus size={16} />
            <span>添加</span>
          </button>
          {showAddMenu && (
            <div className={styles.addMenu}>
              <button className={styles.addMenuItem} onClick={() => fileInputRef.current?.click()}>
                <FileText size={16} />
                <div>
                  <span>添加图片/文件</span>
                  <span className={styles.menuHint}>文档、代码、图片等</span>
                </div>
              </button>
              <button className={styles.addMenuItem} onClick={handleFolderSelect}>
                <FolderOpen size={16} />
                <div>
                  <span>添加项目</span>
                  <span className={styles.menuHint}>整个项目目录</span>
                </div>
              </button>
            </div>
          )}
        </div>

        {/* 生成设置（仅图片/视频模型显示） */}
        {(isImageModel || isVideoModel) && (
          <div className={styles.genSettings}>
            {/* 清晰度（图片和视频都有） */}
            <div className={styles.genGroup}>
              {QUALITY_OPTIONS.map(opt => (
                <button
                  key={opt.value}
                  className={`${styles.genBtn} ${genSettings.quality === opt.value ? styles.genBtnActive : ''}`}
                  onClick={() => handleQualityChange(opt.value)}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* 宽高比（图片+视频） */}
            {(isVideoModel || isImageModel) && (
              <div className={styles.genGroup}>
                {(isVideoModel ? VIDEO_ASPECT_RATIO_OPTIONS : ASPECT_RATIO_OPTIONS).map(opt => (
                  <button
                    key={opt.value}
                    className={`${styles.genBtn} ${genSettings.aspectRatio === opt.value ? styles.genBtnActive : ''}`}
                    onClick={() => handleAspectRatioChange(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}

            {/* 时长（仅视频） */}
            {isVideoModel && (
              <div className={styles.genGroup}>
                {DURATION_OPTIONS.map(opt => (
                  <button
                    key={opt.value}
                    className={`${styles.genBtn} ${genSettings.duration === opt.value ? styles.genBtnActive : ''}`}
                    onClick={() => handleDurationChange(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}

            {/* 帧率（仅视频） */}
            {isVideoModel && (
              <div className={styles.genGroup}>
                {FRAME_RATE_OPTIONS.map(opt => (
                  <button
                    key={opt.value}
                    className={`${styles.genBtn} ${genSettings.frameRate === opt.value ? styles.genBtnActive : ''}`}
                    onClick={() => handleFrameRateChange(opt.value)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        <input ref={fileInputRef} type="file" multiple accept={ACCEPT_TYPES} className={styles.hiddenInput} onChange={handleFileSelect} />
        <input ref={folderInputRef} type="file" className={styles.hiddenInput} onChange={handleFileSelect} {...({ webkitdirectory: '' } as unknown as React.HTMLAttributes<HTMLInputElement>)} />
      </div>
      )}

      {/* 主输入区 */}
      <div className={styles.container}>
        {/* 文本输入 */}
        <textarea
          ref={textareaRef}
          className={styles.textarea}
          placeholder={isIMessageConversation
            ? '调试发送 iMessage；正式流程应由 Roven/模型生成回复'
            : '输入消息...（可用“联网搜索：...”；Enter 发送，Shift+Enter 换行，可粘贴图片）'}
          value={currentInputText}
          rows={4}
          onChange={handleTextChange}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => setIsComposing(true)}
          onCompositionEnd={() => setIsComposing(false)}
        />

        {/* 右下角 */}
        <div className={styles.rightActions}>
          {!isIMessageConversation && (
            <button
              className={`${styles.webSearchBtn} ${webSearchEnabled ? styles.webSearchBtnActive : ''}`}
              onClick={() => setWebSearchEnabled(v => !v)}
              title={webSearchEnabled ? '联网搜索已开启' : '开启联网搜索'}
              type="button"
            >
              <Globe size={14} />
              <span>联网</span>
            </button>
          )}

          {/* 模型选择器 */}
          {!isIMessageConversation && (
          <div className={styles.modelPicker} ref={modelPickerRef}>
            <button
              className={styles.modelBtn}
              onClick={() => setShowModelPicker(v => !v)}
            >
              <Cpu size={14} />
              <span>{currentModelLabel}</span>
              <ChevronDown size={12} />
            </button>
            {showModelPicker && (
              <div className={styles.modelDropdown}>
                {/* 线上模型 */}
                {onlineModels.length > 0 && (
                  <>
                    <div className={styles.modelGroupLabel}>
                      <Cloud size={13} /> 线上模型
                      <span className={styles.modelCount}>{onlineModels.length}</span>
                    </div>
                    {onlineModels.map(entry => {
                      const prov = providers[entry.provider]
                      return (
                        <button
                          key={entry.id}
                          className={`${styles.modelOption} ${activeModel.source === 'online' && activeModel.ref === entry.id ? styles.modelOptionActive : ''}`}
                          onClick={() => { setActiveModel({ source: 'online', ref: entry.id }); setShowModelPicker(false) }}
                        >
                          <div className={styles.modelOptionMain}>
                            <span className={styles.modelMono}>{entry.label || entry.modelName}</span>
                            <span className={styles.modelOptionDesc}>{prov?.baseUrl?.replace(/https?:\/\//, '').split('/')[0] || entry.provider}</span>
                          </div>
                          {activeModel.source === 'online' && activeModel.ref === entry.id && <Check size={14} />}
                        </button>
                      )
                    })}
                  </>
                )}

                {/* 本地模型 */}
                <div className={styles.modelGroupLabel}>
                  <HardDrive size={13} /> 本地模型
                  <span className={styles.modelCount}>{localModels.length}</span>
                </div>
                {localModels.length === 0 ? (
                  <div className={styles.modelEmpty}>未发现本地模型，请先在设置中扫描</div>
                ) : (
                  localModels.map(m => (
                    <button
                      key={m.name}
                      className={`${styles.modelOption} ${activeModel.source === 'local' && localModel === m.name ? styles.modelOptionActive : ''}`}
                      onClick={() => { setLocalModel(m.name); setActiveModel({ source: 'local', ref: m.name }); setShowModelPicker(false) }}
                    >
                      <div className={styles.modelOptionMain}>
                        <span className={styles.modelMono}>{m.name}</span>
                        <span className={styles.modelOptionDesc}>{m.parameter_size} · {m.size}</span>
                      </div>
                      {activeModel.source === 'local' && localModel === m.name && <Check size={14} />}
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
          )}

          {/* 发送/停止按钮 */}
          {isStreaming ? (
            <button
              className={styles.stopBtn}
              onClick={stopConversation}
              title="停止生成"
            />
          ) : (
            <button
              className={styles.sendBtn}
              disabled={isIMessageConversation
                ? (isSendingIMessage || !currentInputText.trim())
                : (!currentInputText.trim() && currentAttachedFiles.length === 0)}
              onClick={handleSend}
              title={isIMessageConversation ? (isSendingIMessage ? '正在发送 iMessage' : '发送 iMessage') : '发送'}
            >
              <Send size={16} />
            </button>
          )}
        </div>
      </div>

      <div className={styles.hint}>
        Roven 可能会犯错，请核实重要信息
      </div>
    </div>
  )
}
