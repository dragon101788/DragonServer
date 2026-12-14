// 桌面客户端自绘标题栏冒烟：
// 1. 无边框主窗口的登录页出现自绘窗口按钮；
// 2. 最大化/还原通过桥切换并同步图标；
// 3. 关闭按钮隐藏到托盘（进程存活、主窗口句柄为 0）；
// 4. 最大化状态写入 window-state.json，重启后恢复。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const exe = resolve(process.cwd(), '..', 'DragonClient', 'DragonClient.exe')
const userData = mkdtempSync(join(tmpdir(), 'dragon-client-chrome-'))

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

function mainWindowHandle(pid) {
  try {
    const out = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).MainWindowHandle.ToInt64()`],
      { encoding: 'utf8', timeout: 10_000 },
    ).trim()
    return Number(out)
  } catch {
    return 0
  }
}

async function launch(port) {
  const child = spawn(exe, [`--remote-debugging-port=${port}`], {
    env: {
      ...process.env,
      DRAGON_CLIENT_USER_DATA: userData,
      DRAGON_CLIENT_URL: `${base}/files/`,
    },
    stdio: 'ignore',
  })
  let version = null
  for (let index = 0; index < 60; index += 1) {
    await new Promise((done) => setTimeout(done, 400))
    if (child.exitCode !== null) break
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) {
        version = await response.json()
        break
      }
    } catch {
      /* 还没起来 */
    }
  }
  if (!version) throw new Error('客户端未开放调试端口')
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
  const context = browser.contexts()[0]
  let page = context?.pages()[0]
  for (let index = 0; index < 50 && !page; index += 1) {
    await new Promise((done) => setTimeout(done, 400))
    page = context?.pages()[0]
  }
  await page?.waitForFunction(() => Boolean(window.dragonDesktop?.minimizeWindow), null, {
    timeout: 40_000,
  })
  await page?.waitForSelector('.dragon-window-controls', { timeout: 30_000 })
  return { child, browser, page }
}

async function stop(client) {
  await client?.browser?.close().catch(() => {})
  if (client?.child && client.child.exitCode === null) client.child.kill()
  await new Promise((done) => setTimeout(done, 1200))
}

try {
  const port1 = 9333 + Math.floor(Math.random() * 200)
  const first = await launch(port1)
  const { page } = first
  check('登录页出现自绘窗口按钮', (await page.locator('.dragon-window-controls button').count()) === 3)
  check(
    '主窗口为无边框（已注入拖拽区标记）',
    await page.evaluate(() => document.documentElement.classList.contains('dragon-frameless-client')),
  )
  check('启动时未最大化', (await page.evaluate(() => window.dragonDesktop.isWindowMaximized())) === false)

  await page.locator('.dragon-window-controls button[aria-label="最大化"]').click()
  await page.waitForFunction(
    () => window.dragonDesktop.isWindowMaximized() === true,
    null,
    { timeout: 10_000 },
  )
  const restoreLabel = await page.locator('.dragon-window-controls button').nth(1).getAttribute('aria-label')
  check('点击最大化按钮生效并切换图标', restoreLabel === '向下还原', String(restoreLabel))

  await page.locator('.dragon-window-controls button[aria-label="向下还原"]').click()
  await page.waitForFunction(
    () => window.dragonDesktop.isWindowMaximized() === false,
    null,
    { timeout: 10_000 },
  )
  check('点击还原按钮恢复窗口', true)

  // 再最大化后关闭到托盘：状态写入文件、进程存活、窗口隐藏。
  await page.locator('.dragon-window-controls button[aria-label="最大化"]').click()
  await page.waitForFunction(() => window.dragonDesktop.isWindowMaximized() === true, null, {
    timeout: 10_000,
  })
  await page.locator('.dragon-window-controls button[aria-label="关闭"]').click()
  await new Promise((done) => setTimeout(done, 1200))
  const aliveAfterClose = first.child.exitCode === null
  const handleAfterClose = aliveAfterClose ? mainWindowHandle(first.child.pid) : -1
  check('关闭按钮隐藏到托盘（进程存活）', aliveAfterClose)
  check('关闭后主窗口隐藏', handleAfterClose === 0, String(handleAfterClose))

  const stateFile = join(userData, 'window-state.json')
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : null
  check('最大化状态已写入 window-state.json', state?.maximized === true, JSON.stringify(state))
  await stop(first)

  // 使用同一 userData 重启：窗口应按保存的最大化状态打开。
  const port2 = port1 + 1
  const second = await launch(port2)
  const maximized = await second.page.evaluate(() => window.dragonDesktop.isWindowMaximized())
  check('重启后恢复最大化状态', maximized === true)
  await second.page.locator('.dragon-window-controls button[aria-label="向下还原"]').click()
  await second.page.waitForFunction(
    () => window.dragonDesktop.isWindowMaximized() === false,
    null,
    { timeout: 10_000 },
  )
  check('重启后还原按钮可用', true)
  await stop(second)
} catch (error) {
  check('窗口按钮测试流程', false, error.message)
} finally {
  rmSync(userData, { recursive: true, force: true })
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('CLIENT WINDOW CHROME SMOKE OK')
