import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roven-imessage-echo-'))
process.env.ROVEN_MESSAGE_RUNTIME_DB = path.join(tmpDir, 'message-runtime.db')

const { MessageStore } = await import('../server/runtime/runtimes/message/store.js')

const store = new MessageStore()
const handle = '+1 (555) 123-4567'
const text = '你好'

store.recordSentMessage({
  source: 'imessage',
  handle: '+15551234567',
  text,
})

const inserted = store.insertSourceMessages([
  {
    source: 'imessage',
    sourceRowId: 1001,
    sourceGuid: 'test-sent-echo-guid',
    handle,
    text,
    service: 'iMessage',
    isFromMe: true,
    messageDate: new Date().toISOString(),
    raw: {},
  },
])

const sentMessages = store.listMessages({ source: 'imessage', direction: 'outbound', status: 'sent' })
const outboundEchoes = store.listMessages({ source: 'imessage', direction: 'outbound', status: 'outbound_echo' })
const pendingRegistry = store.listSentRegistry({ source: 'imessage', status: 'pending' })

if (inserted.sentEchoCount !== 1) {
  throw new Error(`Expected sentEchoCount=1, got ${inserted.sentEchoCount}`)
}
if (sentMessages.length !== 1 || sentMessages[0].text !== text) {
  throw new Error(`Expected one sent message, got ${sentMessages.length}`)
}
if (outboundEchoes.length !== 0) {
  throw new Error(`Expected no outbound_echo rows, got ${outboundEchoes.length}`)
}
if (pendingRegistry.length !== 0) {
  throw new Error(`Expected no pending registry rows, got ${pendingRegistry.length}`)
}

console.log('iMessage sent echo test passed: Roven self echo is marked sent and will not be polled as outbound_echo.')
