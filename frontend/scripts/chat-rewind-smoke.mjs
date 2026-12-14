// 验证 AI 对话的「回退」功能：
// 1. 真实跑一轮让 AI 用 Write 修改文件；
// 2. 点消息气泡上的回退按钮，确认后消息被截断、文件恢复、原文回到输入框；
// 3. 多轮时回退到指定轮次，只截断该轮及之后；
// 4. 回退后重新发送会从检查点 fork，不丢上下文；
// 5. 顶部「回退上一轮」、首轮回退重置 CLI 会话、进行中拒绝回退、非法目标等边界。
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const testDir = resolve(root, 'cache', 'rewind-smoke')
const samplePath = resolve(testDir, 'sample.txt')

const ORIGINAL = 'ORIGINAL_CONTENT\n'
const P1 =
  `请使用 Write 工具把文件 ${samplePath} 的内容写成 CHANGED_ONE（只写这一行），` +
  '不要读取或修改其他文件。完成后只回复 OK。'
const P2 =
  `请使用 Write 工具把文件 ${samplePath} 的内容写成 CHANGED_TWO（只写这一行），` +
  '不要读取或修改其他文件。完成后只回复 OK。'
const P2B =
  `请使用 Write 工具把文件 ${samplePath} 的内容写成 CHANGED_TWO_ALT（只写这一行），` +
  '不要读取或修改其他文件。完成后只回复 OK。'
const P3 = '请只回复 OK，不要调用任何工具。'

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

function readSample() {
  try {
    return readFileSync(samplePath, 'utf8')
  } catch {
    return null
  }
}

mkdirSync(testDir, { recursive: true })
writeFileSync(samplePath, ORIGINAL, 'utf8')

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

let conversationId = null
const composer = () => page.locator('.dragon-chat-composer textarea')

async function history() {
  const result = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/history`,
  )
  if (!result.ok) throw new Error(`读取历史失败（${result.status}）：${result.data?.detail}`)
  return result.data
}

async function waitUserCount(count) {
  await page.waitForFunction(
    (expected) => document.querySelectorAll('.dragon-msg.user').length === expected,
    count,
    { timeout: 30000 },
  )
}

async function waitTurnDone(assistantCountBefore) {
  // 先尽量等到「停止」按钮出现，再等它消失（回合结束）。
  try {
    await page.waitForSelector('.dragon-chat-composer .ant-btn-dangerous', { timeout: 15000 })
  } catch {
    // 回合可能极快，没捕捉到停止按钮也没关系。
  }
  await page.waitForFunction(
    () => !document.querySelector('.dragon-chat-composer .ant-btn-dangerous'),
    null,
    { timeout: 240000 },
  )
  await page.waitForFunction(
    (before) => document.querySelectorAll('.dragon-msg.assistant').length > before,
    assistantCountBefore,
    { timeout: 120000 },
  )
}

async function send(text) {
  const assistantBefore = await page.locator('.dragon-msg.assistant').count()
  await composer().fill(text)
  await page.waitForTimeout(200)
  await composer().press('Enter')
  await page.waitForFunction(
    (target) =>
      Array.from(document.querySelectorAll('.dragon-msg.user .dragon-msg-text')).some(
        (element) => (element.textContent || '') === target,
      ),
    text,
    { timeout: 20000 },
  )
  await waitTurnDone(assistantBefore)
  const data = await history()
  const lastUser = [...data.messages].reverse().find((item) => item.role === 'user')
  return { lastUser, data }
}

async function confirmRewind() {
  await page.waitForSelector('.ant-modal-confirm', { timeout: 10000 })
  await page.locator('.ant-modal-confirm-btns .ant-btn-primary').click()
  await page.waitForFunction(() => !document.querySelector('.ant-modal-confirm'), null, {
    timeout: 30000,
  })
}

try {
  await page.goto(`${base}/chat/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-chat', { timeout: 20000 })
  await page.waitForSelector('.dragon-chat-conn.online', { timeout: 20000 })
  check('聊天页面加载并连接', true)

  const before = await api('/api/agent/conversations')
  const beforeIds = new Set((before.data.conversations || []).map((item) => item.id))
  await page.getByRole('button', { name: '新对话' }).first().click()
  for (let index = 0; index < 20 && !conversationId; index += 1) {
    await page.waitForTimeout(500)
    const after = await api('/api/agent/conversations')
    conversationId =
      (after.data.conversations || []).find((item) => !beforeIds.has(item.id))?.id || null
  }
  if (!conversationId) throw new Error('未能创建测试对话')
  check('新建测试对话', true, conversationId)

  const permission = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/settings`,
    { method: 'POST', body: { permission_mode: 'bypass' } },
  )
  check('临时开启 bypass（测试用）', permission.ok, String(permission.status))

  // ---------- 第 1 轮：写文件 ----------
  const turn1 = await send(P1)
  check('第 1 轮完成', Boolean(turn1.lastUser))
  check('第 1 轮改写文件', (readSample() || '').includes('CHANGED_ONE'), (readSample() || '').trim())

  // ---------- 第 2 轮：再次写文件 ----------
  const turn2 = await send(P2)
  check('第 2 轮完成', Boolean(turn2.lastUser))
  check('第 2 轮改写文件', (readSample() || '').includes('CHANGED_TWO'), (readSample() || '').trim())

  // ---------- 回退到第 2 轮之前（消息气泡按钮） ----------
  const secondBubble = page.locator('.dragon-msg.user').nth(1)
  await secondBubble.hover()
  await secondBubble.locator('.dragon-msg-rewind').click()
  await page.waitForSelector('.ant-modal-confirm', { timeout: 10000 })
  const modalText = await page.locator('.ant-modal-confirm').innerText()
  check('回退确认框包含撤销说明', modalText.includes('撤销') || modalText.includes('undo'), modalText.split('\n')[0])
  await confirmRewind()
  await waitUserCount(1)

  const afterRewind2 = await history()
  check(
    '多轮回退只截断第 2 轮',
    afterRewind2.messages.filter((item) => item.role === 'user').length === 1 &&
      afterRewind2.messages.every((item) => item.turn_id !== turn2.lastUser.turn_id) &&
      afterRewind2.messages.every((item) => item.seq < turn2.lastUser.seq),
    `messages=${afterRewind2.messages.length} users=${
      afterRewind2.messages.filter((item) => item.role === 'user').length
    }`,
  )
  check(
    '被回退的用户消息已删除',
    !afterRewind2.messages.some((item) => item.id === turn2.lastUser.id),
  )
  check(
    '文件恢复为第 1 轮结束状态',
    (readSample() || '').includes('CHANGED_ONE') && !(readSample() || '').includes('CHANGED_TWO'),
    (readSample() || '').trim(),
  )
  check('原文放回输入框', (await composer().inputValue()) === P2)
  check(
    '会话设置了回退游标',
    Boolean(afterRewind2.conversation.resume_at) &&
      Boolean(afterRewind2.conversation.resume_drops_turn),
    `resume_at=${afterRewind2.conversation.resume_at ? 'yes' : 'no'}`,
  )

  // ---------- 回退后重新发送：应 fork 且正常执行 ----------
  const turn2b = await send(P2B)
  check('回退后重新发送完成', Boolean(turn2b.lastUser))
  check('重新发送改写文件', (readSample() || '').includes('CHANGED_TWO_ALT'), (readSample() || '').trim())
  const afterFork = await history()
  check('fork 后消息为 2 轮', afterFork.messages.filter((item) => item.role === 'user').length === 2)
  check(
    'fork 后回退游标清空',
    !afterFork.conversation.resume_at && !afterFork.conversation.resume_drops_turn,
  )

  // ---------- 顶部「回退上一轮」 ----------
  await page.locator('[aria-label="回退上一轮"]').first().click()
  await confirmRewind()
  await waitUserCount(1)
  const afterToolbar = await history()
  check(
    '顶部回退上一轮生效',
    afterToolbar.messages.filter((item) => item.role === 'user').length === 1 &&
      afterToolbar.messages.every((item) => item.turn_id !== turn2b.lastUser.turn_id),
    `messages=${afterToolbar.messages.length} users=${
      afterToolbar.messages.filter((item) => item.role === 'user').length
    }`,
  )
  check('文件回到 CHANGED_ONE', (readSample() || '').includes('CHANGED_ONE'), (readSample() || '').trim())
  check('原文放回输入框（上一轮）', (await composer().inputValue()) === P2B)

  // ---------- 回退首轮：重置 CLI 会话 ----------
  const firstBubble = page.locator('.dragon-msg.user').first()
  await firstBubble.hover()
  await firstBubble.locator('.dragon-msg-rewind').click()
  await confirmRewind()
  await waitUserCount(0)
  const afterFirst = await history()
  check('首轮回退清空消息', afterFirst.messages.length === 0, `messages=${afterFirst.messages.length}`)
  check('文件恢复原始内容', (readSample() || '').trim() === ORIGINAL.trim(), (readSample() || '').trim())
  check('原文放回输入框（首轮）', (await composer().inputValue()) === P1)
  check(
    '首轮回退重置 CLI 会话',
    !afterFirst.conversation.cli_session_id && !afterFirst.conversation.resume_at,
  )

  // ---------- 重置后能正常开新会话 ----------
  const assistantBefore = await page.locator('.dragon-msg.assistant').count()
  await composer().fill(P3)
  await page.waitForTimeout(150)
  await composer().press('Enter')
  const busyRewind = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/rewind`,
    { method: 'POST', body: {} },
  )
  check('回合进行中拒绝回退（409）', busyRewind.status === 409, `${busyRewind.status} ${busyRewind.data?.detail || ''}`)
  await page.waitForFunction(
    (target) =>
      Array.from(document.querySelectorAll('.dragon-msg.user .dragon-msg-text')).some(
        (element) => (element.textContent || '') === target,
      ),
    P3,
    { timeout: 20000 },
  )
  await waitTurnDone(assistantBefore)
  const afterReset = await history()
  check('重置后新会话可正常对话', afterReset.messages.some((item) => item.role === 'assistant'))

  // ---------- 停止回合后再回退：被停止的回合也必须写检查点 ----------
  const stopPrompt =
    '请写一篇不少于 1500 字的技术随笔，主题是“为什么本地优先”，不要调用任何工具。'
  await composer().fill(stopPrompt)
  await page.waitForTimeout(150)
  await composer().press('Enter')
  // 等真正开始输出后再停止，确保不是“发送后立刻停止”的空回合。
  await page.waitForSelector('.dragon-cursor, .dragon-thinking', { timeout: 120000 })
  await page.locator('.dragon-chat-composer .ant-btn-dangerous').click()
  await page.waitForFunction(
    () => !document.querySelector('.dragon-chat-composer .ant-btn-dangerous'),
    null,
    { timeout: 60000 },
  )
  const afterCancel = await history()
  const stoppedTurn = [...afterCancel.messages]
    .reverse()
    .find((item) => item.role === 'user')?.turn_id
  check('停止的回合留在会话里', Boolean(stoppedTurn), String(stoppedTurn))
  await page.locator('[aria-label="回退上一轮"]').first().click()
  await confirmRewind()
  const afterStop = await history()
  check(
    '停止回合后回退成功',
    afterStop.messages.filter((item) => item.role === 'user').length === 1 &&
      afterStop.messages.every((item) => item.turn_id !== stoppedTurn),
    `messages=${afterStop.messages.length} users=${
      afterStop.messages.filter((item) => item.role === 'user').length
    }`,
  )
  check('停止的原文回到输入框', (await composer().inputValue()) === stopPrompt)

  // ---------- 非法目标 ----------
  const assistantMessage = afterStop.messages.find((item) => item.role === 'assistant')
  const badTarget = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/rewind`,
    { method: 'POST', body: { message_id: assistantMessage.id } },
  )
  check('拒绝回退到助手消息（400）', badTarget.status === 400, `${badTarget.status} ${badTarget.data?.detail || ''}`)

  // ---------- API 契约：返回原文 / turn_id / 空消息 ----------
  const lastUser = [...afterReset.messages].reverse().find((item) => item.role === 'user')
  const apiRewind = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/rewind`,
    { method: 'POST', body: { message_id: lastUser.id } },
  )
  check('API 回退成功', apiRewind.ok, String(apiRewind.status))
  check('返回被回退原文', apiRewind.data?.text === P3)
  check('返回 turn_id', apiRewind.data?.turn_id === lastUser.turn_id)
  check('返回截断后的消息列表', Array.isArray(apiRewind.data?.messages) && apiRewind.data.messages.length === 0)
  check('返回会话已重置', !apiRewind.data?.conversation?.cli_session_id)

  // ---------- 空会话 / 不存在会话 ----------
  const emptyRewind = await api(
    `/api/agent/conversations/${encodeURIComponent(conversationId)}/rewind`,
    { method: 'POST', body: {} },
  )
  check('空会话回退返回 400', emptyRewind.status === 400, `${emptyRewind.status} ${emptyRewind.data?.detail || ''}`)
  const missingRewind = await api('/api/agent/conversations/not-exist/rewind', {
    method: 'POST',
    body: {},
  })
  check('不存在的会话返回 400', missingRewind.status === 400, `${missingRewind.status} ${missingRewind.data?.detail || ''}`)
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  if (conversationId) {
    try {
      const response = await api(
        `/api/agent/conversations/${encodeURIComponent(conversationId)}/delete`,
        { method: 'POST', body: {} },
      )
      check('清理测试对话', response.ok, String(response.status))
    } catch (error) {
      check('清理测试对话', false, error.message)
    }
  }
  if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
  const benign = pageErrors.filter(
    (item) => !item.includes('favicon') && !item.includes('Failed to load resource'),
  )
  check('无页面异常', benign.length === 0, benign.slice(0, 3).join(' | '))
  await browser.close()
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('CHAT REWIND SMOKE OK')
