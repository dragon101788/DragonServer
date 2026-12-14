// 验证已处理的提问/计划卡片不会消失：
// 1. 历史里的 resolved approvals 以只读卡片回显（问题答案、计划正文、状态）；
// 2. 实时回答后，pending 卡片原地变成只读卡片，答案保留；
// 3. AskUserQuestion / ExitPlanMode 的原始工具卡仍然隐藏，不重复。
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

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

const now = Date.now()
const conversation = {
  id: 'resolved-cards-smoke',
  title: '审批回显测试',
  username: 'dragon',
  updated_at: now,
  context_path: null,
  running: false,
  waiting_approval: false,
  plan_mode: 0,
}
const questions = [
  {
    question: '选哪个方案？',
    header: '方案',
    options: [{ label: '方案 A' }, { label: '方案 B' }],
  },
]
const planText = '# 测试计划\n\n- 第一步：确认需求\n- 第二步：开始执行'
const history = {
  conversation,
  messages: [
    {
      id: 1,
      conversation_id: conversation.id,
      role: 'user',
      kind: 'text',
      content: { text: '请选择方案' },
      created_at: now - 5000,
      seq: 1,
    },
  ],
  tool_calls: [
    {
      id: 1,
      tool_use_id: 'tool-q',
      tool_name: 'AskUserQuestion',
      input: { questions },
      status: 'done',
      result: { content: 'The user answered: "选哪个方案？"="方案 A"' },
      started_at: now - 4000,
    },
    {
      id: 2,
      tool_use_id: 'tool-p',
      tool_name: 'ExitPlanMode',
      input: { plan: planText },
      status: 'done',
      result: { content: 'User has approved your plan.' },
      started_at: now - 3000,
    },
  ],
  pending_approvals: [],
  approvals: [
    {
      id: 'approval-q',
      conversation_id: conversation.id,
      tool_call_id: 'tool-q',
      tool_name: 'AskUserQuestion',
      input: { questions },
      summary: '选哪个方案？',
      risk_level: 'low',
      status: 'allowed',
      decision: 'allow_once',
      answers: { '选哪个方案？': '方案 A' },
      created_at: now - 4000,
      decided_at: now - 3900,
      decided_by: 'dragon',
    },
    {
      id: 'approval-p',
      conversation_id: conversation.id,
      tool_call_id: 'tool-p',
      tool_name: 'ExitPlanMode',
      input: { plan: planText },
      summary: '计划已就绪',
      risk_level: 'low',
      status: 'allowed',
      decision: 'allow_once',
      created_at: now - 3000,
      decided_at: now - 2900,
      decided_by: 'dragon',
    },
  ],
}

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

let mockedSocket = null
let liveAnswers = null
await page.routeWebSocket('**/api/agent_ws', (ws) => {
  mockedSocket = ws
  ws.onMessage((message) => {
    let payload
    try {
      payload = JSON.parse(message)
    } catch {
      return
    }
    if (payload.tag === 'agent_subscribe' && payload.body?.history) {
      ws.send(JSON.stringify({ tag: 'agent_history', body: history }))
      return
    }
    if (payload.tag === 'agent_approval_response') {
      liveAnswers = payload.body?.answers || {}
      ws.send(JSON.stringify({
        tag: 'agent_approval_resolved',
        body: {
          conversation_id: conversation.id,
          approval_id: payload.body?.approval_id,
          status: 'allowed',
          decision: payload.body?.decision || 'allow_once',
          decided_by: 'dragon',
          answers: liveAnswers,
        },
      }))
    }
  })
  ws.send(JSON.stringify({
    tag: 'agent_hello',
    body: { username: 'dragon', started: true },
  }))
  ws.send(JSON.stringify({
    tag: 'agent_conversations',
    body: { conversations: [conversation] },
  }))
})

await page.route('**/api/agent/conversations', (route) => {
  const method = route.request().method()
  // 页面进入聊天视图时可能先按当前目录新建对话；直接返回测试会话。
  if (method === 'POST') return route.fulfill({ json: conversation })
  if (method !== 'GET') return route.continue()
  return route.fulfill({ json: { conversations: [conversation] } })
})
await page.route('**/api/agent/conversations/resolved-cards-smoke/history', (route) =>
  route.fulfill({ json: history }),
)

try {
  await page.goto(`${base}/chat/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-question.resolved', { timeout: 30_000 })
  await page.waitForSelector('.dragon-plan.resolved', { timeout: 30_000 })

  // ---------- 1. 历史里的已处理卡片 ----------
  const questionCard = page.locator('.dragon-question.resolved')
  const questionText = await questionCard.innerText()
  check('历史中的提问卡片保留', questionText.includes('选哪个方案？'), questionText.slice(0, 80))
  check('提问卡片显示用户选择', questionText.includes('方案 A'), questionText.slice(0, 120))
  check('提问卡片显示状态', questionText.includes('已回答'), questionText.slice(0, 120))

  const planCard = page.locator('.dragon-plan.resolved')
  const planHead = await planCard.innerText()
  check('历史中的计划卡片保留', planHead.includes('计划已处理'), planHead.slice(0, 80))
  check('计划卡片显示批准状态', planHead.includes('已批准'), planHead.slice(0, 120))
  await planCard.locator('summary').click()
  await page.waitForTimeout(300)
  const planBody = await planCard.innerText()
  check('计划正文可以展开查看', planBody.includes('测试计划') && planBody.includes('开始执行'), planBody.slice(0, 160))

  check('已处理提问不再显示操作按钮', await questionCard.locator('.ant-btn').count() === 0)
  check('已处理计划不再显示操作按钮', await planCard.locator('.ant-btn').count() === 0)
  check(
    '隐藏的原始工具卡没有重复出现',
    (await page.locator('.dragon-tool-item').count()) === 0,
  )

  // ---------- 2. 实时回答后卡片保留 ----------
  mockedSocket.send(JSON.stringify({
    tag: 'agent_approval_request',
    body: {
      conversation_id: conversation.id,
      approval_id: 'approval-live',
      tool_use_id: 'tool-live',
      tool_name: 'AskUserQuestion',
      input: { questions: [{ question: '实时选择？', options: [{ label: '选项一' }, { label: '选项二' }] }] },
      summary: '实时选择？',
      risk_level: 'low',
      kind: 'question',
      questions: [{ question: '实时选择？', options: [{ label: '选项一' }, { label: '选项二' }] }],
      expires_at: Date.now() + 60_000,
    },
  }))
  await page.waitForSelector('.dragon-question:not(.resolved)', { timeout: 10_000 })
  await page.locator('.dragon-question:not(.resolved) .ant-radio-wrapper', { hasText: '选项一' }).click()
  await page.locator('.dragon-question:not(.resolved) .dragon-approval-actions .ant-btn-primary').click()
  await page.waitForFunction(
    () => document.querySelectorAll('.dragon-question.resolved').length === 2,
    null,
    { timeout: 10_000 },
  )
  const liveCardText = await page.locator('.dragon-question.resolved').nth(1).innerText()
  check('实时回答后卡片仍在', liveCardText.includes('实时选择？'), liveCardText.slice(0, 100))
  check('实时回答的选择被保留', liveCardText.includes('选项一'), liveCardText.slice(0, 120))
  check('实时回答后没有 pending 卡片', await page.locator('.dragon-question:not(.resolved)').count() === 0)
} catch (error) {
  check('测试流程', false, error.message)
} finally {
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
console.log('CHAT RESOLVED CARDS SMOKE OK')
