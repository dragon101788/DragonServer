// 桌面客户端拖拽桥冒烟：启动打包后的 DragonClient（CDP 调试端口），
// 确认 preload 暴露了拖出/拖入桥，并验证空路径反查。
// 真实拖拽需要鼠标按住 + 系统 drop，端到端验证请手动拖到资源管理器。
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const exe = resolve(process.cwd(), '..', 'DragonClient', 'DragonClient.exe')
const userData = mkdtempSync(join(tmpdir(), 'dragon-client-drag-'))
const port = 9333 + Math.floor(Math.random() * 200)

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

let child = null
let browser = null
try {
  child = spawn(exe, [`--remote-debugging-port=${port}`], {
    env: {
      ...process.env,
      DRAGON_CLIENT_USER_DATA: userData,
      DRAGON_CLIENT_URL: `${base}/files/`,
    },
    detached: false,
    stdio: 'ignore',
  })
  child.on('error', (error) => console.error('spawn error', error.message))

  let version = null
  for (let index = 0; index < 60; index += 1) {
    await new Promise((done) => setTimeout(done, 500))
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
  check('客户端启动并开放调试端口', Boolean(version), version?.Browser || '')
  if (version) {
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`)
    const context = browser.contexts()[0]
    let page = context?.pages()[0]
    for (let index = 0; index < 40 && !page; index += 1) {
      await new Promise((done) => setTimeout(done, 500))
      page = context?.pages()[0]
    }
    await page?.waitForFunction(() => Boolean(window.dragonDesktop?.isDesktop), null, {
      timeout: 40_000,
    })
    const keys = await page.evaluate(() => Object.keys(window.dragonDesktop || {}))
    check(
      'preload 暴露拖出桥',
      [
        'dragOut',
        'startDragOut',
        'cancelDragOut',
        'resolveDragOut',
        'pathsForFiles',
      ].every((key) => keys.includes(key)),
      keys.join(','),
    )
    const resolved = await page.evaluate(() =>
      window.dragonDesktop.resolveDragOut(['C:\\definitely-not-a-drag-cache-file.txt']),
    )
    check(
      '空拖出会话反查为空',
      Array.isArray(resolved?.entries) && resolved.entries.length === 0,
      JSON.stringify(resolved),
    )
  }
} catch (error) {
  check('客户端拖拽桥', false, error.message)
} finally {
  await browser?.close().catch(() => {})
  if (child && child.exitCode === null) child.kill()
  await new Promise((done) => setTimeout(done, 1500))
  rmSync(userData, { recursive: true, force: true })
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('CLIENT DRAG BRIDGE SMOKE OK')
