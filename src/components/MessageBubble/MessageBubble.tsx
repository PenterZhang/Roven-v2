import { useState, useEffect, useRef } from 'react'
import { User, Brain, ChevronDown, ChevronUp, Check, Copy } from 'lucide-react'
import MarkdownRenderer from '@/components/MarkdownRenderer/MarkdownRenderer'
import ActionProposal from '@/components/ActionProposal/ActionProposal'
import AmbiguousPicker from '@/components/AmbiguousPicker/AmbiguousPicker'
import { useChatStore } from '@/stores/chatStore'
import type { Message } from '@/types'
import styles from './MessageBubble.module.scss'

interface Props {
  message: Message
  isStreaming?: boolean
}

export default function MessageBubble({ message, isStreaming }: Props) {
  const isUser = message.role === 'user'
  const [showThinking, setShowThinking] = useState(false)
  const [thinkSeconds, setThinkSeconds] = useState(0)
  const thinkContentRef = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState(false)

  const hasThinking = !!(message.thinking && message.thinking.length > 0)
  // 思考阶段：有 thinking 内容但还没有正文
  const isThinkingPhase = isStreaming && hasThinking && !message.content
  // 思考结束但回复还在进行
  const isThinkingDone = isStreaming && hasThinking && !!message.content
  const waitingLabel =
    message.status === 'checking_sources'
      ? '正在判断联网需求...'
      : message.status === 'searching'
      ? '正在联网检索...'
      : message.status === 'waiting_model'
        ? '正在等待模型回复...'
        : '正在等待模型回复...'

  // 计时器：思考阶段计秒
  useEffect(() => {
    if (!isThinkingPhase) return
    setThinkSeconds(0)
    const timer = setInterval(() => setThinkSeconds(s => s + 1), 1000)
    return () => clearInterval(timer)
  }, [isThinkingPhase])

  // 思考阶段展开，思考结束（正文开始）后延迟折叠
  useEffect(() => {
    if (isThinkingPhase) {
      setShowThinking(true)
    } else if (isThinkingDone) {
      // 正文开始到达，1.5s 后折叠思考
      setShowThinking(true)
      const timer = setTimeout(() => setShowThinking(false), 1500)
      return () => clearTimeout(timer)
    } else if (!isStreaming && hasThinking) {
      // 兜底：流式结束也折叠
      setShowThinking(false)
    }
  }, [isThinkingPhase, isThinkingDone, isStreaming, hasThinking])

  // 思考内容自动滚到底部
  useEffect(() => {
    if (!showThinking) return
    const el = thinkContentRef.current
    if (!el) return
    el.scrollTop = el.scrollHeight
  }, [message.thinking, showThinking])

  // Markdown 转纯文本
  const markdownToPlainText = (md: string): string => {
    return md
      // 移除代码块
      .replace(/```[\s\S]*?```/g, (match) => {
        const lines = match.split('\n')
        // 移除首尾的 ``` 行，保留中间内容
        return lines.slice(1, -1).join('\n')
      })
      // 移除行内代码
      .replace(/`([^`]+)`/g, '$1')
      // 移除标题符号
      .replace(/^#{1,6}\s+/gm, '')
      // 移除粗体
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/__(.+?)__/g, '$1')
      // 移除斜体
      .replace(/\*(.+?)\*/g, '$1')
      .replace(/_(.+?)_/g, '$1')
      // 移除删除线
      .replace(/~~(.+?)~~/g, '$1')
      // 移除链接，保留文本
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      // 移除图片
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
      // 移除引用符号
      .replace(/^>\s+/gm, '')
      // 移除列表符号
      .replace(/^[\s]*[-*+]\s+/gm, '')
      .replace(/^[\s]*\d+\.\s+/gm, '')
      // 移除水平线
      .replace(/^[-*_]{3,}\s*$/gm, '')
      // 移除多余空行
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  const textBody = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content
          .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
          .map((p) => p.text)
          .join('\n')
      : ''
  const imessageMatch = textBody.match(/^📩\s*([^:\n]+)(?::|\n\n)([\s\S]*)$/)

  // 复制全部正文
  const handleCopyAll = async () => {
    const rawText = isUser
      ? (Array.isArray(message.content)
          ? (message.content as any[]).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('')
          : message.content as string)
      : message.content as string

    const text = isUser ? rawText : markdownToPlainText(rawText)

    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      // fallback
      const textarea = document.createElement('textarea')
      textarea.value = text
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  if (isUser) {
    const isMultimodal = Array.isArray(message.content)
    const textContent = isMultimodal
      ? (message.content as any[]).filter((p: any) => p.type === 'text').map((p: any) => p.text).join('')
      : message.content as string
    const imageParts = isMultimodal
      ? (message.content as any[]).filter((p: any) => p.type === 'image_url')
      : []

    return (
      <div className={`${styles.bubble} ${styles.user}`}>
        <div className={styles.avatar}>
          <User size={16} />
        </div>
        <div className={styles.contentWrapper}>
          <div className={styles.content}>
            {imageParts.length > 0 && (
              <div className={styles.userImages}>
                {imageParts.map((p: any, i: number) => (
                  <img
                    key={i}
                    src={p.image_url.url}
                    alt="attached"
                    className={styles.userImage}
                  />
                ))}
              </div>
            )}
            {imessageMatch ? (
              <div className={styles.imessageContent}>
                <div className={styles.imessageHeader}>📩 {imessageMatch[1].trim()}</div>
                <div className={styles.imessageText}>{imessageMatch[2].trim()}</div>
              </div>
            ) : (
              textContent && <span>{textContent}</span>
            )}
          </div>
          <div className={styles.copyAllBtn} onClick={handleCopyAll}>
            <Copy size={12} />
            <span>{copied ? '已复制' : '复制'}</span>
          </div>
        </div>
      </div>
    )
  }

  const formatSeconds = (s: number) => {
    if (s < 60) return `${s}s`
    const m = Math.floor(s / 60)
    return `${m}m${s % 60}s`
  }

  const getThinkLabel = () => {
    if (isThinkingPhase) return `正在思考... ${formatSeconds(thinkSeconds)}`
    if (isThinkingDone) return `思考完成 · ${formatSeconds(thinkSeconds)}`
    return '思考过程'
  }

  const updateMessageAction = useChatStore((s) => s.updateMessageAction)

  return (
    <div className={`${styles.bubble} ${styles.assistant}`}>
      <div className={styles.avatar}>
        <img src="/logo.png" alt="Roven" className={styles.avatarImg} />
      </div>
      <div className={styles.contentWrapper}>
        <div className={styles.content}>
          {/* 思考过程（action 时不显示） */}
          {hasThinking && !message.action && (
            <div className={`${styles.thinkBlock} ${isThinkingPhase ? styles.thinkActive : ''}`}>
              <button
                className={styles.thinkToggle}
                onClick={() => setShowThinking(v => !v)}
              >
                <Brain size={14} />
                <span className={styles.thinkLabel}>
                  {getThinkLabel()}
                  {isThinkingPhase && <span className={styles.thinkDot} />}
                  {isThinkingDone && !isThinkingPhase && <Check size={13} className={styles.thinkCheck} />}
                </span>
                {showThinking ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              {showThinking && (
                <div className={styles.thinkContent} ref={thinkContentRef}>
                  <MarkdownRenderer content={message.thinking!} />
                </div>
              )}
            </div>
          )}

          {/* Action 组件 */}
          {message.action?.type === 'ambiguous' && (
            <AmbiguousPicker
              action={message.action}
              onSelect={(proposal) => updateMessageAction(message.id, proposal)}
            />
          )}

          {/* rename：只显示卡片，不显示正文 */}
          {message.action?.type === 'proposal' && message.action.source === 'rename' && (
            <ActionProposal
              action={message.action}
              onUpdate={(updated) => updateMessageAction(message.id, updated)}
              onCancel={() => updateMessageAction(message.id, undefined)}
            />
          )}

          {/* rename 时不显示正文，其他情况显示正文 */}
          {!(message.action?.type === 'proposal' && message.action.source === 'rename') && message.content ? (
            imessageMatch ? (
              <div className={styles.imessageContent}>
                <div className={styles.imessageHeader}>📩 {imessageMatch[1].trim()}</div>
                <div className={styles.imessageText}>{imessageMatch[2].trim()}</div>
              </div>
            ) : (
              <MarkdownRenderer content={textBody} />
            )
          ) : (
            !message.action && isStreaming && !hasThinking && (
              <div className={styles.waiting}>
                <div className={styles.waitingLabel}>{waitingLabel}</div>
                <div className={styles.waitingDots}>
                  <span /><span /><span />
                </div>
              </div>
            )
          )}

          {/* fix：正文后面显示卡片 */}
          {message.action?.type === 'proposal' && message.action.source === 'fix' && (
            <ActionProposal
              action={message.action}
              onUpdate={(updated) => updateMessageAction(message.id, updated)}
              onCancel={() => updateMessageAction(message.id, undefined)}
            />
          )}

          {/* 流式光标 */}
          {isStreaming && message.content && !message.action && <span className={styles.cursor} />}
        </div>
        <div className={styles.copyAllBtn} onClick={handleCopyAll}>
          <Copy size={12} />
          <span>{copied ? '已复制' : '复制'}</span>
        </div>
      </div>
    </div>
  )
}
