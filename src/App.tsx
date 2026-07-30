import { useEffect } from 'react'
import Sidebar from '@/components/Sidebar/Sidebar'
import ChatPanel from '@/components/ChatPanel/ChatPanel'
import SettingsPanel from '@/components/SettingsPanel/SettingsPanel'
import { useUIStore } from '@/stores/uiStore'
import { useChatStore } from '@/stores/chatStore'
import { startIMessageService, stopIMessageService } from '@/services/imessageService'

export default function App() {
  const settingsOpen = useUIStore((s) => s.settingsOpen)
  const closeSettings = useUIStore((s) => s.closeSettings)
  const loadConversations = useChatStore((s) => s.loadConversations)
  const isLoading = useChatStore((s) => s.isLoading)

  // 初始化 iMessage 后台服务（独立于 SettingsPanel 运行）
  useEffect(() => {
    startIMessageService()
    return () => {
      stopIMessageService()
    }
  }, [])

  useEffect(() => {
    loadConversations()
  }, [loadConversations])

  // ESC 关闭设置弹窗
  useEffect(() => {
    if (!settingsOpen) return
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeSettings()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [settingsOpen, closeSettings])

  if (isLoading) {
    return (
      <div className="app-loading">
        <div className="loading-spinner" />
        <span>加载对话历史...</span>
      </div>
    )
  }

  return (
    <>
      <div className="drag-region" />
      <div className="app">
        <Sidebar />
        <ChatPanel />
        {settingsOpen && (
          <div className="settings-overlay" onClick={closeSettings}>
            <div className="settings-modal" onClick={(e) => e.stopPropagation()}>
              <SettingsPanel />
            </div>
          </div>
        )}
      </div>
    </>
  )
}
