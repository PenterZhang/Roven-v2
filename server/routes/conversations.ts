import { Router } from 'express'
import db from '../db.js'

const router = Router()
const IMESSAGE_CONVERSATION_PREFIX = 'imessage-'

function encodeIMessageHandle(handle: string): string {
  const normalized = handle.trim() || 'unknown'
  return Buffer.from(normalized, 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

function imessageConversationId(handle: string): string {
  return `${IMESSAGE_CONVERSATION_PREFIX}${encodeIMessageHandle(handle)}`
}

function deleteConversationRecords(id: string): boolean {
  db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)
  db.prepare('DELETE FROM conversation_drafts WHERE conversation_id = ?').run(id)
  const result = db.prepare('DELETE FROM conversations WHERE id = ?').run(id)
  return result.changes > 0
}

function parseAction(action: string | null | undefined) {
  if (!action) return undefined
  try {
    return JSON.parse(action)
  } catch {
    return undefined
  }
}

function mapMessage(row: any) {
  return {
    ...row,
    action: parseAction(row.action),
  }
}

function purgeInvalidIMessageConversationMessages(): void {
  db.prepare(`
    DELETE FROM messages
    WHERE id LIKE 'imsg-%'
      AND (
        content LIKE '%NSAttributedString%'
        OR content LIKE '%NSString%'
        OR content LIKE '%NSObject%'
        OR content LIKE '%NSDictionary%'
        OR content LIKE '%NSKeyedArchiver%'
      )
  `).run()
}

// 获取所有对话（按更新时间倒序）
router.get('/', (_req, res) => {
  try {
    purgeInvalidIMessageConversationMessages()
    const conversations = db.prepare(`
      SELECT id, title, created_at, updated_at
      FROM conversations
      ORDER BY updated_at DESC
    `).all()

    res.json(conversations)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 获取单个对话及其消息
router.get('/:id', (req, res) => {
  try {
    purgeInvalidIMessageConversationMessages()
    const { id } = req.params

    const conversation = db.prepare(`
      SELECT id, title, created_at, updated_at
      FROM conversations
      WHERE id = ?
    `).get(id)

    if (!conversation) {
      res.status(404).json({ error: '对话不存在' })
      return
    }

    const messages = db.prepare(`
      SELECT id, role, content, thinking, action, created_at
      FROM messages
      WHERE conversation_id = ?
      ORDER BY created_at ASC
    `).all(id).map(mapMessage)

    res.json({ ...conversation, messages })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 创建新对话（如果已存在则忽略）
router.post('/', (req, res) => {
  try {
    const { id, title } = req.body

    if (!id) {
      res.status(400).json({ error: 'id is required' })
      return
    }

    db.prepare(`
      INSERT OR IGNORE INTO conversations (id, title)
      VALUES (?, ?)
    `).run(id, title || '新对话')

    const conversation = db.prepare(`
      SELECT id, title, created_at, updated_at
      FROM conversations
      WHERE id = ?
    `).get(id)

    res.json(conversation)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 更新对话标题
router.put('/:id', (req, res) => {
  try {
    const { id } = req.params
    const { title } = req.body

    if (!title) {
      res.status(400).json({ error: 'title is required' })
      return
    }

    db.prepare(`
      UPDATE conversations
      SET title = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(title, id)

    const conversation = db.prepare(`
      SELECT id, title, created_at, updated_at
      FROM conversations
      WHERE id = ?
    `).get(id)

    if (!conversation) {
      res.status(404).json({ error: '对话不存在' })
      return
    }

    res.json(conversation)
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 设置页删除 iMessage 联系人时，真实删除该联系人的称呼/手机号/邮箱会话和草稿。
router.delete('/imessage/contact', (req, res) => {
  try {
    const { name, phones, emails } = req.body as {
      name?: string
      phones?: string[]
      emails?: string[]
    }
    const contactName = String(name || '').trim()
    if (!contactName) {
      res.status(400).json({ error: 'name is required' })
      return
    }

    const aliases = [
      contactName,
      ...(Array.isArray(phones) ? phones : []),
      ...(Array.isArray(emails) ? emails : []),
    ]
      .map(item => String(item || '').trim())
      .filter(Boolean)

    const conversationIds = Array.from(new Set(aliases.map(imessageConversationId)))
    const tx = db.transaction((ids: string[]) => {
      const deletedIds: string[] = []
      for (const id of ids) {
        if (!id.startsWith(IMESSAGE_CONVERSATION_PREFIX)) continue
        if (deleteConversationRecords(id)) deletedIds.push(id)
      }
      return deletedIds
    })

    const deletedIds = tx(conversationIds) as string[]
    res.json({ success: true, deletedIds, requestedIds: conversationIds })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 删除对话（级联删除消息和草稿）
router.delete('/:id', (req, res) => {
  try {
    const { id } = req.params
    if (id.startsWith(IMESSAGE_CONVERSATION_PREFIX)) {
      res.status(403).json({ error: 'iMessage 会话不可删除' })
      return
    }

    const deleted = deleteConversationRecords(id)

    if (!deleted) {
      res.status(404).json({ error: '对话不存在' })
      return
    }

    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 合并 iMessage 联系人会话：把旧 handle 会话迁移到称呼会话，修复“一人多账号多会话”。
router.post('/imessage/merge', (req, res) => {
  try {
    const { targetId, targetTitle, sourceIds } = req.body as {
      targetId?: string
      targetTitle?: string
      sourceIds?: string[]
    }

    if (!targetId || !targetId.startsWith(IMESSAGE_CONVERSATION_PREFIX)) {
      res.status(400).json({ error: 'targetId must be an iMessage conversation id' })
      return
    }

    const sources = (sourceIds || [])
      .filter(id => id && id !== targetId && id.startsWith(IMESSAGE_CONVERSATION_PREFIX))

    db.prepare(`
      INSERT OR IGNORE INTO conversations (id, title)
      VALUES (?, ?)
    `).run(targetId, targetTitle || 'iMessage')

    db.prepare(`
      UPDATE conversations
      SET title = ?, updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(targetTitle || 'iMessage', targetId)

    const tx = db.transaction((ids: string[]) => {
      for (const sourceId of ids) {
        db.prepare(`
          UPDATE OR IGNORE messages
          SET conversation_id = ?
          WHERE conversation_id = ?
        `).run(targetId, sourceId)

        const sourceDraft = db.prepare(`
          SELECT input_text, attached_files
          FROM conversation_drafts
          WHERE conversation_id = ?
        `).get(sourceId) as { input_text: string; attached_files: string } | undefined

        if (sourceDraft?.input_text) {
          db.prepare(`
            INSERT OR REPLACE INTO conversation_drafts (conversation_id, input_text, attached_files, updated_at)
            VALUES (?, ?, ?, datetime('now', 'localtime'))
          `).run(targetId, sourceDraft.input_text, sourceDraft.attached_files || '[]')
        }

        db.prepare('DELETE FROM conversation_drafts WHERE conversation_id = ?').run(sourceId)
        db.prepare('DELETE FROM conversations WHERE id = ?').run(sourceId)
      }
      db.prepare(`
        UPDATE conversations
        SET updated_at = datetime('now', 'localtime')
        WHERE id = ?
      `).run(targetId)
    })

    tx(sources)
    res.json({ success: true, merged: sources.length })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 添加消息到对话
router.post('/:id/messages', (req, res) => {
  try {
    const { id } = req.params
    const { messageId, role, content, thinking, action } = req.body

    if (!messageId || !role) {
      res.status(400).json({ error: 'messageId and role are required' })
      return
    }

    // 检查对话是否存在
    const conversation = db.prepare('SELECT id FROM conversations WHERE id = ?').get(id)
    if (!conversation) {
      res.status(404).json({ error: '对话不存在' })
      return
    }

    const existing = db.prepare(`
      SELECT id, role, content, thinking, action, created_at
      FROM messages
      WHERE id = ?
    `).get(messageId)
    if (existing) {
      res.json(mapMessage(existing))
      return
    }

    db.prepare(`
      INSERT INTO messages (id, conversation_id, role, content, thinking, action)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(messageId, id, role, content || '', thinking || null, action ? JSON.stringify(action) : null)

    // 更新对话的更新时间
    db.prepare(`
      UPDATE conversations
      SET updated_at = datetime('now', 'localtime')
      WHERE id = ?
    `).run(id)

    const message = db.prepare(`
      SELECT id, role, content, thinking, action, created_at
      FROM messages
      WHERE id = ?
    `).get(messageId)

    res.json(mapMessage(message))
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 更新消息内容（用于流式更新）
router.put('/:id/messages/:messageId', (req, res) => {
  try {
    const { id, messageId } = req.params
    const { content, thinking, action } = req.body

    const current = db.prepare(`
      SELECT id, role, content, thinking, action, created_at
      FROM messages
      WHERE id = ? AND conversation_id = ?
    `).get(messageId, id) as any

    if (!current) {
      res.status(404).json({ error: '消息不存在' })
      return
    }

    const nextContent = Object.prototype.hasOwnProperty.call(req.body, 'content') ? content : current.content
    const nextThinking = Object.prototype.hasOwnProperty.call(req.body, 'thinking') ? (thinking || null) : current.thinking
    const nextAction = Object.prototype.hasOwnProperty.call(req.body, 'action')
      ? (action ? JSON.stringify(action) : null)
      : current.action

    db.prepare(`
      UPDATE messages
      SET content = ?, thinking = ?, action = ?
      WHERE id = ? AND conversation_id = ?
    `).run(nextContent, nextThinking, nextAction, messageId, id)

    const message = db.prepare(`
      SELECT id, role, content, thinking, action, created_at
      FROM messages
      WHERE id = ?
    `).get(messageId)

    res.json(mapMessage(message))
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 删除对话的所有消息
router.delete('/:id/messages', (req, res) => {
  try {
    const { id } = req.params

    db.prepare('DELETE FROM messages WHERE conversation_id = ?').run(id)

    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 删除单条消息
router.delete('/:id/messages/:messageId', (req, res) => {
  try {
    const { id, messageId } = req.params

    const result = db.prepare('DELETE FROM messages WHERE id = ? AND conversation_id = ?').run(messageId, id)

    if (result.changes === 0) {
      res.status(404).json({ error: '消息不存在' })
      return
    }

    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 获取对话草稿
router.get('/:id/draft', (req, res) => {
  try {
    const { id } = req.params

    const draft = db.prepare(`
      SELECT conversation_id, input_text, attached_files, updated_at
      FROM conversation_drafts
      WHERE conversation_id = ?
    `).get(id)

    if (!draft) {
      res.json({ input_text: '', attached_files: [] })
      return
    }

    res.json({
      ...draft,
      attached_files: JSON.parse(draft.attached_files || '[]')
    })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 保存对话草稿
router.put('/:id/draft', (req, res) => {
  try {
    const { id } = req.params
    const { input_text, attached_files } = req.body

    db.prepare(`
      INSERT OR REPLACE INTO conversation_drafts (conversation_id, input_text, attached_files, updated_at)
      VALUES (?, ?, ?, datetime('now', 'localtime'))
    `).run(id, input_text || '', JSON.stringify(attached_files || []))

    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// 删除对话草稿
router.delete('/:id/draft', (req, res) => {
  try {
    const { id } = req.params

    db.prepare('DELETE FROM conversation_drafts WHERE conversation_id = ?').run(id)

    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
