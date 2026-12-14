// 验证 AI 对话的「停止 / 中断 / 删除」边界：
// 1. 发送后立刻停止（client 可能还在连接，中断需要补发）；
// 2. 流式输出途中停止：回合及时结束、不弹错误；
// 3. 停止后回退：被停止的回合也能回退；
// 4. 停止后继续对话：没有残留 ResultMessage 让下一轮秒失败；
// 5. 运行中的会话拒绝删除（UI 禁用 + 服务端 409）；
// 6. 停止后删除会话：列表移除、历史 404；
// 7. 删除空会话：成功，之后回退返回 400；
// 8. 等待审批时停止：审批被拒绝、回合取消、仍可回退。
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')

const LONG_PROMPT =
  '请逐段分析 D:\\DragonServer\\src\\agent\\session.py 里每个方法的实现思路，' +
  '写一篇不少于 2000 字的长文，不要调用任何工具。'
const SHORT_PROMPT = '只回复 OK，不要调用任何工具。'
const APPROVAL_FILE = resolve(root, 'cache', 'cancel-smoke-approval.txt')
const APPROVAL_PROMPT =
  `请使用 Write 工具把文件 ${APPROVAL_FILE} 的内容写成 HELLO（只写这一行），` +
  '完成后只回复 OK。'

function makeToken() {
  return execFileSync(
    python,
    ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

const token = makeToken()
const authHeaders = { Authorization: `Bearer ${token}` }

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers:
      body === undefined
        ? authHeaders
        : { ...authHeaders, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = text
  }
  return { status: response.status, ok: response.ok, data }
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 800 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

const composer = () => page.locator('.dragon-chat-composer textarea')
const stopButton = () => page.locator('.dragon-chat-composer .ant-btn-dangerous')

let conversationId = null
const createdIds = []

async function waitIdle(timeout = 90_000) {
  await page.waitForFunction(
    () => !document.querySelector('.dragon-chat-composer .ant-btn-dangerous'),
    null,
    { timeout },
  )
}

async function waitStreaming(timeout = 120_000) {
  await page.waitForSelector('.dragon-cursor, .dragon-thinking', { timeout })
}

async function send(text) {
  await composer().fill(text)
  await page.waitForTimeout(200)
  await composer().press('Enter')
  await page.waitForSelector('.dragon-chat-composer .ant-btn-dangerous', { timeout: 20_000 })
}

async function history(id = conversationId) {
  return api(`/api/agent/conversations/${encodeURIComponent(id)}/history`)
}

async function setPermission(mode) {
  return api(`/api/agent/conversations/${encodeURIComponent(conversationId)}/settings`, {
    method: 'POST',
    body: { permission_mode: mode },
  })
}

async function createConversation() {
  const before = await api('/api/agent/conversations')
  const beforeIds = new Set((before.data?.conversations || []).map((item) => item.id))
  await page.getByRole('button', { name: '新对话' }).first().click()
  for (let index = 0; index < 20; index += 1) {
    await page.waitForTimeout(500)
    const after = await api('/api/agent/conversations')
    const created = (after.data?.conversations || []).find((item) => !beforeIds.has(item.id))
    if (created) {
      conversationId = created.id
      createdIds.push(created.id)
      return created.id
    }
  }
  throw new Error('未能创建测试对话')
}

async function selectConversationRow() {
  // 当前会话行带 active，标题可能被 AI 自动改写，按状态选更稳。
  const row = page.locator('.dragon-chat-conv.active')
  await row.waitFor({ timeout: 10_000 })
  return row
}

async function confirmRewind() {
  await page.waitForSelector('.ant-modal-confirm', { timeout: 10_000 })
  await page.locator('.ant-modal-confirm-btns .ant-btn-primary').click()
  await page.waitForFunction(() => !document.querySelector('.ant-modal-confirm'), null, {
    timeout: 30_000,
  })
}

async function noErrorVisible() {
  const toast = await page.locator('.ant-message-error').count()
  const alert = await page.locator('.dragon-chat-error').count()
  return toast === 0 && alert === 0
}

try {
  await page.goto(`${base}/chat/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat', { timeout: 20_000 })
  await page.waitForSelector('.dragon-chat-conn.online', { timeout: 20_000 })
  check('聊天页面加载并连接', true)

  // ---------- 1. 发送后立刻停止 ----------
  await createConversation()
  await setPermission('bypass')
  const quickStart = Date.now()
  await send(LONG_PROMPT)
  await stopButton().click()
  await waitIdle(20_000)
  const quickElapsed = Date.now() - quickStart
  check('发送后立刻停止能在 20 秒内结束', quickElapsed < 20_000, `${quickElapsed}ms`)
  check('快速停止不弹错误', await noErrorVisible())
  const quickHistory = await history()
  check(
    '快速停止的回合不是错误态',
    !quickHistory.data?.conversation?.last_error,
    String(quickHistory.data?.conversation?.last_error || ''),
  )

  // ---------- 2. 停止后回退 ----------
  await page.locator('[aria-label="回退上一轮"]').first().click()
  await confirmRewind()
  await page.waitForFunction(() => document.querySelectorAll('.dragon-msg.user').length === 0, null, {
    timeout: 20_000,
  })
  const quickRewind = await history()
  check('快速停止后回退成功', (quickRewind.data?.messages || []).length === 0)
  check('被停止的原文回到输入框', (await composer().inputValue()) === LONG_PROMPT)

  // ---------- 3. 流式输出途中停止 ----------
  await send(LONG_PROMPT)
  await waitStreaming()
  const streamStart = Date.now()
  await stopButton().click()
  await waitIdle(25_000)
  const streamElapsed = Date.now() - streamStart
  check('流式途中停止能在 25 秒内结束', streamElapsed < 25_000, `${streamElapsed}ms`)
  check('流式停止不弹错误', await noErrorVisible())
  const streamHistory = await history()
  check(
    '流式停止的回合不是错误态',
    !streamHistory.data?.conversation?.last_error,
    String(streamHistory.data?.conversation?.last_error || ''),
  )

  // ---------- 4. 停止后继续对话 ----------
  await send(SHORT_PROMPT)
  await waitIdle(90_000)
  const continueHistory = await history()
  const assistants = (continueHistory.data?.messages || []).filter(
    (item) => item.role === 'assistant' && item.kind === 'text',
  )
  check(
    '停止后继续对话正常',
    assistants.length > 0 && !continueHistory.data?.conversation?.last_error,
    `assistants=${assistants.length}`,
  )

  // ---------- 5. 运行中的会话拒绝删除 ----------
  await send(LONG_PROMPT)
  await waitStreaming()
  const row = await selectConversationRow()
  await row.hover()
  const deleteButton = row.locator('.dragon-chat-conv-action.danger')
  const deleteDisabled = await deleteButton.isDisabled()
  const deleteLabel = await deleteButton.getAttribute('aria-label')
  check('运行中删除按钮被禁用', deleteDisabled, String(deleteLabel))
  const deleteRunning = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/delete`,
    { method: 'POST', body: {} },
  )
  check('服务端拒绝删除运行中的会话（409）', deleteRunning.status === 409, String(deleteRunning.status))

  // ---------- 6. 停止后删除会话 ----------
  await stopButton().click()
  await waitIdle(25_000)
  await row.hover()
  await deleteButton.click()
  await page.waitForFunction(
    () => document.querySelectorAll('.dragon-chat-conv.active').length === 0,
    null,
    { timeout: 15_000 },
  )
  const deletedHistory = await history()
  check('停止后删除会话成功（历史 404）', deletedHistory.status === 404, String(deletedHistory.status))
  const afterDelete = await api('/api/agent/conversations')
  check(
    '删除后会话不在列表',
    !(afterDelete.data?.conversations || []).some((item) => item.id === conversationId),
  )

  // ---------- 7. 删除空会话 ----------
  const emptyCreated = await api('/api/agent/conversations', {
    method: 'POST',
    body: { title: 'cancel-smoke-empty' },
  })
  const emptyId = emptyCreated.data?.id
  createdIds.push(emptyId)
  const emptyDelete = await api(
    `/api/agent/conversations/${encodeURIComponent(emptyId)}/delete`,
    { method: 'POST', body: {} },
  )
  check('删除空会话成功', emptyDelete.status === 200, String(emptyDelete.status))
  const emptyRewind = await api(
    `/api/agent/conversations/${encodeURIComponent(emptyId)}/rewind`,
    { method: 'POST', body: {} },
  )
  check('已删除会话不能再回退（400）', emptyRewind.status === 400, String(emptyRewind.status))

  // ---------- 8. 等待审批时停止 ----------
  await createConversation()
  await setPermission('standard')
  await send(APPROVAL_PROMPT)
  await page.waitForSelector('.dragon-approval', { timeout: 120_000 })
  check('等待审批卡片出现', true)
  await stopButton().click()
  // 普通工具审批的卡片会收起（工具卡仍保留），提问/计划的卡片才需要只读回显。
  await page.waitForFunction(() => !document.querySelector('.dragon-approval'), null, {
    timeout: 30_000,
  })
  await waitIdle(30_000)
  check('审批中停止后卡片消失', true)
  check('审批中停止不弹错误', await noErrorVisible())
  const approvalHistory = await history()
  check('审批中停止后没有待审批', (approvalHistory.data?.pending_approvals || []).length === 0)
  await page.locator('[aria-label="回退上一轮"]').first().click()
  await confirmRewind()
  await page.waitForFunction(() => document.querySelectorAll('.dragon-msg.user').length === 0, null, {
    timeout: 20_000,
  })
  const approvalRewind = await history()
  check('审批中停止后仍可回退', (approvalRewind.data?.messages || []).length === 0)

  // ---------- 9. 刷新页面后停止正在运行的回合 ----------
  await send(LONG_PROMPT)
  await waitStreaming()
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat-conn.online', { timeout: 30_000 })
  await page.waitForSelector('.dragon-chat-composer .ant-btn-dangerous', { timeout: 30_000 })
  check('刷新后恢复运行中状态', true)
  await stopButton().click()
  await waitIdle(25_000)
  check('刷新后仍能停止运行中的回合', true)
  check('刷新后停止不弹错误', await noErrorVisible())
  await page.locator('[aria-label="回退上一轮"]').first().click()
  await confirmRewind()
  await page.waitForFunction(() => document.querySelectorAll('.dragon-msg.user').length === 0, null, {
    timeout: 20_000,
  })
  const reloadRewind = await history()
  check('刷新后停止的回合仍可回退', (reloadRewind.data?.messages || []).length === 0)
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  for (const id of createdIds.filter(Boolean)) {
    try {
      await api(`/api/agent/conversations/${encodeURIComponent(id)}/delete`, {
        method: 'POST',
        body: {},
      })
    } catch {
      // 已删除或正在运行，忽略清理失败。
    }
  }
  const benign = pageErrors.filter(
    (item) =>
      !item.includes('favicon') &&
      !item.includes('Failed to load resource') &&
      !item.includes('net::ERR_ABORTED'),
  )
  check('无页面异常', benign.length === 0, benign.slice(0, 3).join(' | '))
  await browser.close()
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('CHAT CANCEL SMOKE OK')
