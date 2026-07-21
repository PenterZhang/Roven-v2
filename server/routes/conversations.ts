import { Router } from 'express'
import db from '../db.js'

const router = Router()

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

// 获取所有对话（按更新时间倒序）
router.get('/', (_req, res) => {
  try {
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

// 创建新对话
router.post('/', (req, res) => {
  try {
    const { id, title } = req.body

    if (!id) {
      res.status(400).json({ error: 'id is required' })
      return
    }

    db.prepare(`
      INSERT INTO conversations (id, title)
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

// 删除对话（级联删除消息和草稿）
router.delete('/:id', (req, res) => {
  try {
    const { id } = req.params

    const result = db.prepare('DELETE FROM conversations WHERE id = ?').run(id)

    if (result.changes === 0) {
      res.status(404).json({ error: '对话不存在' })
      return
    }

    res.json({ success: true })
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
