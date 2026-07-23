import { isIMessageConversationId, useChatStore } from '@/stores/chatStore'
import { useUIStore } from '@/stores/uiStore'
import { Plus, MessageCircle, MessageSquare, Trash2, Sparkles, Settings } from 'lucide-react'
import styles from './Sidebar.module.scss'

export default function Sidebar() {
  const conversations = useChatStore((s) => s.conversations)
  const currentId = useChatStore((s) => s.currentId)
  const createConversation = useChatStore((s) => s.createConversation)
  const switchConversation = useChatStore((s) => s.switchConversation)
  const deleteConversation = useChatStore((s) => s.deleteConversation)
  const settingsOpen = useUIStore((s) => s.settingsOpen)
  const toggleSettings = useUIStore((s) => s.toggleSettings)
  const closeSettings = useUIStore((s) => s.closeSettings)

  const handleSwitchConversation = (id: string) => {
    closeSettings()
    switchConversation(id)
  }

  const handleNewChat = () => {
    closeSettings()
    createConversation()
  }

  return (
    <aside className={styles.sidebar}>
      <div className={styles.header}>
        <Sparkles size={20} color="var(--accent)" />
        <span className={styles.logo}>Roven</span>
      </div>

      <button className={styles.newChatBtn} onClick={handleNewChat}>
        <Plus size={16} />
        新建对话
      </button>

      <div className={styles.list}>
        {conversations.length === 0 ? (
          <div className={styles.empty}>
            <MessageSquare size={32} strokeWidth={1} />
            <span>还没有对话</span>
            <span>点击上方按钮开始</span>
          </div>
        ) : (
          conversations.map((conv) => (
            <div
              key={conv.id}
              className={`${styles.item} ${conv.id === currentId && !settingsOpen ? styles.active : ''}`}
              onClick={() => handleSwitchConversation(conv.id)}
            >
              {isIMessageConversationId(conv.id)
                ? <MessageCircle size={16} className={styles.itemIcon} />
                : <MessageSquare size={16} className={styles.itemIcon} />}
              <span className={styles.itemTitle}>{conv.title}</span>
              {!isIMessageConversationId(conv.id) && (
                <button
                  className={styles.deleteBtn}
                  onClick={(e) => {
                    e.stopPropagation()
                    if (window.confirm('确定要删除这个对话吗？')) {
                      deleteConversation(conv.id)
                    }
                  }}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          ))
        )}
      </div>

      <div className={styles.footer}>
        <button
          className={`${styles.settingsBtn} ${settingsOpen ? styles.settingsActive : ''}`}
          onClick={toggleSettings}
        >
          <Settings size={18} />
          <span>设置</span>
        </button>
      </div>
    </aside>
  )
}
