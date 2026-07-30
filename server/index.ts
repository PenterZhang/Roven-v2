import express from 'express'
import cors from 'cors'
import ollamaRouter from './routes/ollama.js'
import chatRouter from './routes/chat.js'
import conversationsRouter from './routes/conversations.js'
import runtimeRouter from './routes/runtime.js'
import settingsRouter from './routes/settings.js'
import configRouter from './routes/config.js'
import mediaRouter from './routes/media.js'
import actionRouter from './routes/action.js'
import imessageRouter from './routes/imessage.js'
import { migrateFromDbIfNeeded } from './config.js'

// 启动时自动迁移旧配置
migrateFromDbIfNeeded()

const app = express()
const PORT = 3900

app.use(cors())
app.use(express.json())

// 调试：记录所有请求
app.use((req, _res, next) => {
  if (req.path === '/api/imessage/poll') {
    next()
    return
  }
  console.log(`[REQ] ${req.method} ${req.url}`)
  next()
})

// Routes
app.use('/api/ollama', ollamaRouter)
app.use('/api/chat', chatRouter)
app.use('/api/conversations', conversationsRouter)
app.use('/api/runtime', runtimeRouter)
app.use('/api/settings', settingsRouter)
app.use('/api/config', configRouter)
app.use('/api/media', mediaRouter)
app.use('/api/action', actionRouter)
app.use('/api/imessage', imessageRouter)

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() })
})

app.listen(PORT, () => {
  console.log(`🚀 Roven server running at http://localhost:${PORT}`)
})
