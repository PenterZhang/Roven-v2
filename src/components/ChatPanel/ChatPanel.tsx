import { useRef, useEffect } from 'react'
import { Sparkles, ArrowDown } from 'lucide-react'
import { useChatStore } from '@/stores/chatStore'
import MessageBubble from '@/components/MessageBubble/MessageBubble'
import MessageInput from '@/components/MessageInput/MessageInput'
import styles from './ChatPanel.module.scss'

const SUGGESTIONS = [
  '用 TypeScript 写一个快速排序',
  '解释 React Hooks 的工作原理',
  '帮我写一封英文求职邮件',
  '对比 Vue 和 React 的优劣',
]

export default function ChatPanel() {
  const currentConv = useChatStore((s) => s.currentConversation())
  const isStreaming = useChatStore((s) => s.isStreaming)
  const sendMessage = useChatStore((s) => s.sendMessage)
  const createConversation = useChatStore((s) => s.createConversation)
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollBtnRef = useRef<HTMLButtonElement>(null)

  // 核心状态
  const prevScrollTopRef = useRef(0) // 上次滚动位置
  const userPausedRef = useRef(false) // 用户暂停了自动滚动
  const resumeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const rafRef = useRef<number | undefined>(undefined)

  // 判断是否接近底部
  const isNearBottom = (threshold = 200) => {
    const el = scrollRef.current
    if (!el) return true
    return el.scrollHeight - el.scrollTop - el.clientHeight < threshold
  }

  // 更新按钮显示
  const updateScrollBtnVisibility = () => {
    const btn = scrollBtnRef.current
    if (!btn) return
    btn.style.display = isNearBottom() ? 'none' : 'flex'
  }

  // 自动滚动到底部
  const autoScrollToBottom = () => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }

  // 停止自动滚动
  const pauseAutoScroll = () => {
    console.log('[Scroll] 检测到用户向上滚动，停止自动滚动')
    userPausedRef.current = true
    updateScrollBtnVisibility()

    // 清除之前的定时器
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current)
    }

    // 5秒后恢复自动滚动
    resumeTimerRef.current = setTimeout(() => {
      console.log('[Scroll] 5秒无滚动，恢复自动滚动')
      userPausedRef.current = false
      updateScrollBtnVisibility()
    }, 5000)
  }

  // 监听 scroll 事件：检测用户向上滚动
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return

    // 初始化上次滚动位置
    prevScrollTopRef.current = el.scrollTop

    const handleScroll = () => {
      const currentScrollTop = el.scrollTop

      // 这次位置 < 上次位置 → 用户向上滚动了
      if (currentScrollTop < prevScrollTopRef.current && isStreaming) {
        pauseAutoScroll()
      }

      // 更新上次滚动位置
      prevScrollTopRef.current = currentScrollTop

      // 更新按钮显示
      updateScrollBtnVisibility()
    }

    el.addEventListener('scroll', handleScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', handleScroll)
    }
  }, [isStreaming])

  // 流式期间：自动滚动（检查用户是否暂停）
  useEffect(() => {
    if (!isStreaming) {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
      return
    }

    // 重置状态
    userPausedRef.current = false

    // raf 循环：只有用户没有暂停时才自动滚动
    const tick = () => {
      if (!userPausedRef.current) {
        autoScrollToBottom()
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)

    return () => {
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
    }
  }, [isStreaming])

  // 非流式时，新消息到来滚到底部
  useEffect(() => {
    if (isStreaming || userPausedRef.current) return
    autoScrollToBottom()
  }, [currentConv?.messages, isStreaming])

  const scrollToBottom = () => {
    userPausedRef.current = false
    if (resumeTimerRef.current) {
      clearTimeout(resumeTimerRef.current)
    }
    scrollRef.current?.scrollTo({
      top: scrollRef.current.scrollHeight,
      behavior: 'smooth',
    })
  }

  const handleSuggestion = (text: string) => {
    if (!currentConv) {
      createConversation()
      setTimeout(() => sendMessage(text), 50)
    } else {
      sendMessage(text)
    }
  }

  // No conversation selected — show welcome
  if (!currentConv || currentConv.messages.length === 0) {
    return (
      <div className={styles.panel}>
        <div className={styles.welcome}>
          <div className={styles.welcomeIcon}>
            <Sparkles size={28} />
          </div>
          <div className={styles.welcomeTitle}>你好，我是 Roven</div>
          <div className={styles.welcomeSub}>
            一个智能 AI 助手，帮你写代码、分析问题、创作内容。
            输入任何问题开始对话。
          </div>
          <div className={styles.suggestions}>
            {SUGGESTIONS.map((s) => (
              <button
                key={s}
                className={styles.suggestion}
                onClick={() => handleSuggestion(s)}
              >
                {s}
              </button>
            ))}
          </div>
        </div>
        <MessageInput />
      </div>
    )
  }

  return (
    <div className={styles.panel}>
      <div
        className={styles.messages}
        ref={scrollRef}
      >
        {currentConv.messages.map((msg) => (
          <MessageBubble
            key={msg.id}
            message={msg}
            isStreaming={
              isStreaming &&
              msg.role === 'assistant' &&
              msg.id === currentConv.messages[currentConv.messages.length - 1]?.id
            }
          />
        ))}
      </div>

      <div className={styles.bottomBar}>
        <button
          ref={scrollBtnRef}
          className={styles.scrollToBottom}
          onClick={scrollToBottom}
          style={{ display: 'none' }}
        >
          <ArrowDown size={16} />
        </button>
      </div>

      <MessageInput />
    </div>
  )
}
