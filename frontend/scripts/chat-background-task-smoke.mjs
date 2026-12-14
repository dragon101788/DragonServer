// 聊天后台任务前端流程冒烟：stub WebSocket，验证历史恢复、任务卡片、停止按钮、
// 完成 toast、会话列表后台标记、自动续轮消息展示。
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const token = execFileSync(
  python,
  ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
  { cwd: root, encoding: 'utf8' },
).trim()

const authHeaders = {
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
}

const checks = []
const pageErrors = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

let conversationId = null
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
try {
  const created = await fetch(`${base}/api/agent/conversations`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ title: '后台任务冒烟' }),
  }).then((response) => response.json())
  conversationId = created.id
  const now = Date.now()
  const conversation = {
    ...created,
    title: '后台任务冒烟',
    message_count: 1,
    running: false,
    waiting_approval: false,
    background_tasks_running: 0,
  }
  const history = {
    conversation,
    messages: [
      {
        id: 1,
        conversation_id: conversationId,
        seq: 1,
        role: 'user',
        kind: 'text',
        content: { text: '打包 release' },
        complete: true,
        created_at: now - 5000,
      },
    ],
    tool_calls: [],
    background_tasks: [
      {
        task_id: 'hist-1',
        conversation_id: conversationId,
        description: '历史任务',
        status: 'completed',
        summary: '历史任务已完成',
        started_at: now - 4000,
        updated_at: now - 2000,
        finished_at: now - 2000,
        usage: { total_tokens: 50, tool_uses: 1, duration_ms: 2000 },
      },
    ],
    pending_approvals: [],
    approvals: [],
  }

  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  await context.addCookies([{ name: 'token', value: token, url: base }])
  await context.addInitScript(({ historyData, conversationData, apiBase }) => {
    localStorage.setItem('dragon.token', '')
    window.__sent = []
    window.__emit = (tag, body) => {
      const socket = window.__fakeSocket
      if (!socket || typeof socket.onmessage !== 'function') return
      socket.onmessage({
        data: JSON.stringify({
          tag,
          body: { conversation_id: conversationData.id, seq: 999, ts: Date.now(), ...body },
        }),
      })
    }
    class FakeWebSocket {
      constructor() {
        this.readyState = 0
        window.__fakeSocket = this
        setTimeout(() => {
          this.readyState = 1
          if (typeof this.onopen === 'function') this.onopen({})
        }, 10)
      }
      send(raw) {
        let data = {}
        try {
          data = JSON.parse(raw)
        } catch {
          return
        }
        window.__sent.push(data)
        if (data.tag === 'agent_subscribe' && data.body?.history) {
          setTimeout(() => {
            window.__emit('agent_history', historyData)
          }, 20)
        }
      }
      close() {
        this.readyState = 3
        if (typeof this.onclose === 'function') this.onclose({})
      }
    }
    FakeWebSocket.CONNECTING = 0
    FakeWebSocket.OPEN = 1
    FakeWebSocket.CLOSING = 2
    FakeWebSocket.CLOSED = 3
    window.WebSocket = FakeWebSocket
    window.__apiBase = apiBase
  }, { historyData: history, conversationData: conversation, apiBase: base })

  const page = await context.newPage()
  page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
  page.on('console', (msg) => {
    if (msg.type() === 'error' && !msg.text().includes('Failed to load resource')) {
      pageErrors.push(`console: ${msg.text()}`)
    }
  })

  await page.goto(`${base}/chat/#/c/${conversationId}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat-conn.online', { timeout: 20000 })
  await page.evaluate((conv) => {
    window.__emit('agent_conversations', { conversations: [conv] })
  }, conversation)
  await page.getByText('历史任务', { exact: true }).first().waitFor({ timeout: 10000 })
  check('历史中的后台任务恢复显示', true)

  // 新任务开始
  await page.evaluate(({ id, ts }) => {
    window.__emit('agent_task_started', {
      conversation_id: id,
      task_id: 'task-1',
      description: '打包 release',
      task_type: 'local_bash',
      status: 'running',
      started_at: ts,
      updated_at: ts,
    })
  }, { id: conversationId, ts: Date.now() })
  const taskCard = page.locator('.dragon-bg-task', { hasText: '打包 release' })
  await taskCard.waitFor({ timeout: 5000 })
  check('任务卡片出现并显示运行中', (await taskCard.innerText()).includes('运行中'))
  const stopButton = taskCard.locator('.dragon-bg-task-stop')
  check('运行中的任务有停止按钮', (await stopButton.count()) === 1)
  await stopButton.click()
  await page.waitForFunction(
    () => window.__sent.some((item) => item.tag === 'agent_stop_task' && item.body?.task_id === 'task-1'),
    null,
    { timeout: 5000 },
  )
  check('点击停止发送 agent_stop_task', true)
  await page.getByText('正在停止后台任务…').waitFor({ timeout: 5000 })

  // 进度 + 完成
  await page.evaluate(({ id }) => {
    window.__emit('agent_task_progress', {
      conversation_id: id,
      task_id: 'task-1',
      description: '打包 release',
      status: 'running',
      last_tool_name: 'Bash',
      usage: { total_tokens: 120, tool_uses: 2, duration_ms: 1500 },
    })
  }, { id: conversationId })
  await page.evaluate(({ id, ts }) => {
    window.__emit('agent_task_updated', {
      conversation_id: id,
      task_id: 'task-1',
      description: '打包 release',
      status: 'completed',
      summary: 'release zip built',
      usage: { total_tokens: 150, tool_uses: 3, duration_ms: 3200 },
      finished_at: ts,
    })
  }, { id: conversationId, ts: Date.now() })
  await page.getByText('后台任务已完成：打包 release').waitFor({ timeout: 5000 })
  check('任务完成显示 toast', true)
  const completedCard = page.locator('.dragon-bg-task', { hasText: '打包 release' })
  check('任务卡片显示已完成', (await completedCard.innerText()).includes('已完成'))
  check('完成后停止按钮消失', (await completedCard.locator('.dragon-bg-task-stop').count()) === 0)
  await completedCard.locator('summary').click()
  const cardText = await completedCard.innerText()
  check(
    '任务详情展示摘要和用量',
    cardText.includes('release zip built') && cardText.includes('150 tokens'),
    cardText.replace(/\s+/g, ' ').slice(0, 120),
  )

  // 会话列表后台标记
  await page.evaluate((conv) => {
    window.__emit('agent_conversation_updated', { ...conv, background_tasks_running: 1 })
  }, conversation)
  await page.waitForSelector('.dragon-chat-conv-bg', { timeout: 5000 })
  check('会话列表显示后台任务标记', true)
  await page.evaluate((conv) => {
    window.__emit('agent_conversation_updated', { ...conv, background_tasks_running: 0 })
  }, conversation)
  await page.waitForFunction(
    () => !document.querySelector('.dragon-chat-conv-bg'),
    null,
    { timeout: 5000 },
  )
  check('后台任务结束后列表标记消失', true)

  // 后台任务完成后的自动续轮
  await page.evaluate(({ id }) => {
    window.__emit('agent_turn_started', {
      conversation_id: id,
      turn_id: 'bg-turn-1',
      origin: 'background',
    })
    window.__emit('agent_message', {
      id: 42,
      conversation_id: id,
      seq: 2,
      turn_id: 'bg-turn-1',
      role: 'assistant',
      kind: 'text',
      content: { text: '已校验 release 产物' },
      complete: true,
      created_at: Date.now(),
    })
    window.__emit('agent_turn_complete', {
      conversation_id: id,
      turn_id: 'bg-turn-1',
      status: 'completed',
      origin: 'background',
    })
  }, { id: conversationId })
  await page.getByText('已校验 release 产物').waitFor({ timeout: 5000 })
  await page.waitForFunction(
    () => !document.querySelector('.dragon-chat-composer .ant-btn-dangerous'),
    null,
    { timeout: 5000 },
  )
  check('自动续轮消息展示并回到空闲', true)
  check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))
  await context.close()
} catch (error) {
  console.log(`FAILED: ${error.message}`)
  console.log(pageErrors)
  process.exitCode = 1
} finally {
  if (conversationId) {
    try {
      await fetch(
        `${base}/api/agent/conversations/${encodeURIComponent(conversationId)}/delete`,
        { method: 'POST', headers: authHeaders, body: '{}' },
      )
    } catch {
      /* ignore */
    }
  }
  await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length || pageErrors.length) process.exitCode = 1
