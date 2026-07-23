import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter'
import { oneDark } from 'react-syntax-highlighter/dist/esm/styles/prism'
import { Copy, Check } from 'lucide-react'
import styles from './MarkdownRenderer.module.scss'

interface Props {
  content: string
}

function CodeBlock({
  language,
  children,
}: {
  language: string
  children: string
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    await navigator.clipboard.writeText(children)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className={styles.codeBlock}>
      <div className={styles.codeHeader}>
        <span>{language || 'code'}</span>
        <button className={styles.copyBtn} onClick={handleCopy}>
          {copied ? <Check size={12} /> : <Copy size={12} />}
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      <SyntaxHighlighter
        language={language || 'text'}
        style={oneDark}
        customStyle={{
          margin: 0,
          padding: '12px 16px',
          background: 'transparent',
          fontSize: '13px',
          maxWidth: '100%',
          width: '100%',
          overflow: 'hidden',
          overflowX: 'hidden',
        }}
        wrapLongLines
        codeTagProps={{
          style: {
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
          },
        }}
      >
        {children}
      </SyntaxHighlighter>
    </div>
  )
}

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

function openExternalLink(url: string) {
  const roven = (window as any).roven
  if (roven?.openExternal) {
    roven.openExternal(url).catch(() => window.open(url, '_blank', 'noopener,noreferrer'))
    return
  }
  window.open(url, '_blank', 'noopener,noreferrer')
}

export default function MarkdownRenderer({ content }: Props) {
  return (
    <div className={styles.markdown}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          code({ className, children, ...props }) {
            const match = /language-(\w+)/.exec(className || '')
            const codeStr = String(children).replace(/\n$/, '')

            // inline code
            if (!match && !codeStr.includes('\n')) {
              return (
                <code className={className} {...props}>
                  {children}
                </code>
              )
            }

            return <CodeBlock language={match?.[1] || ''}>{codeStr}</CodeBlock>
          },
          img({ src, alt, ...props }) {
            // 视频文件渲染为 <video>
            if (src && /\.(mp4|webm|mov)(\?|$)/i.test(src)) {
              return (
                <video
                  src={src}
                  controls
                  className={styles.video}
                  style={{ maxWidth: '100%', borderRadius: 8, marginTop: 4 }}
                >
                  您的浏览器不支持视频播放
                </video>
              )
            }
            // 普通图片
            return <img src={src} alt={alt} {...props} style={{ maxWidth: '100%', borderRadius: 8 }} />
          },
          a({ href, children, ...props }) {
            const url = typeof href === 'string' ? href : ''
            if (!isHttpUrl(url)) {
              return <a href={href} {...props}>{children}</a>
            }

            return (
              <a
                href={url}
                {...props}
                target="_blank"
                rel="noreferrer"
                onClick={(event) => {
                  event.preventDefault()
                  openExternalLink(url)
                }}
              >
                {children}
              </a>
            )
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}
