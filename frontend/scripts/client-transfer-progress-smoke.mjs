// 桌面客户端拷贝 / 粘贴 / 复制 / 移动的进度与取消冒烟：
// 通过本机限速代理放大传输耗时，验证进度弹窗、取消按钮、取消清理与可恢复性。
import http from 'node:http'
import { Transform } from 'node:stream'
import { _electron as electron } from 'playwright'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const upstreamBase = process.env.APP_BASE || 'http://127.0.0.1:8800'
const upstreamUrl = new URL(upstreamBase)
const electronPath =
  process.env.DRAGON_ELECTRON ||
  'D:/DragonServer/launcher-ui/node_modules/electron/dist/electron.exe'
const clientDir = 'D:/DragonServer/dragon-client'
const enc = encodeURIComponent
const demo = `progress-smoke-${Date.now()}`

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const login = await fetch(`${upstreamBase}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败: ${login.status}`)
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }

async function mkcol(path) {
  const response = await fetch(`${upstreamBase}/WEBDAV/${path}`, {
    method: 'MKCOL',
    headers: auth,
  })
  if (!response.ok && response.status !== 405) throw new Error(`MKCOL ${path} -> ${response.status}`)
}

async function putText(path, text) {
  const response = await fetch(`${upstreamBase}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body: text,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

async function putBuffer(path, buffer) {
  const response = await fetch(`${upstreamBase}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/octet-stream' },
    body: buffer,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

async function exists(path) {
  const response = await fetch(`${upstreamBase}/WEBDAV/${path}`, {
    method: 'HEAD',
    headers: auth,
  })
  return response.ok
}

async function waitFor(predicate, timeout = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  return false
}

// 本机限速代理：只对 /WEBDAV/ 的 GET（下载）和 PUT（上传）逐块延迟，其它请求透传。
let downloadChunks = 0
let uploadChunks = 0
const proxy = http.createServer((req, res) => {
  const isWebdav = (req.url || '').includes('/WEBDAV/')
  const upstream = http.request(
    {
      hostname: upstreamUrl.hostname,
      port: upstreamUrl.port || (upstreamUrl.protocol === 'https:' ? 443 : 80),
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: upstreamUrl.host },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers)
      if (isWebdav && req.method === 'GET') {
        const slow = new Transform({
          transform(chunk, _encoding, callback) {
            downloadChunks += 1
            setTimeout(() => callback(null, chunk), 35)
          },
        })
        upstreamRes.pipe(slow).pipe(res)
      } else {
        upstreamRes.pipe(res)
      }
    },
  )
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(502)
    res.end()
  })
  req.on('aborted', () => upstream.destroy())
  if (isWebdav && req.method === 'PUT') {
    const slow = new Transform({
      transform(chunk, _encoding, callback) {
        uploadChunks += 1
        setTimeout(() => callback(null, chunk), 35)
      },
    })
    req.pipe(slow).pipe(upstream)
  } else {
    req.pipe(upstream)
  }
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const proxyPort = proxy.address().port
const proxyBase = `http://127.0.0.1:${proxyPort}`

// 测试数据
const bigDownloadName = 'big-download.bin'
const bigDownloadSize = 6 * 1024 * 1024
const copySourceName = 'copy-source.txt'
const moveSourceName = 'move-source.txt'
const localRoot = mkdtempSync(join(tmpdir(), 'dragon-progress-smoke-'))
const localUploadCancel = join(localRoot, 'upload-cancel-local.bin')
const localUploadOk = join(localRoot, 'upload-ok-local.bin')
writeFileSync(localUploadCancel, Buffer.alloc(2 * 1024 * 1024, 5))
writeFileSync(localUploadOk, 'ok-local')

const tempClipboardBefore = (() => {
  try {
    return new Set(readdirSync(join(tmpdir(), 'DragonClientClipboard')))
  } catch {
    return new Set()
  }
})()

await mkcol(enc(demo))
await mkcol(`${enc(demo)}/move-target`)
await putBuffer(`${enc(demo)}/${enc(bigDownloadName)}`, Buffer.alloc(bigDownloadSize, 6))
await putText(`${enc(demo)}/${enc(copySourceName)}`, 'copy-content')
await putText(`${enc(demo)}/${enc(moveSourceName)}`, 'move-content')
await putText(`${enc(demo)}/move-target/multi-a.txt`, 'a')
await putText(`${enc(demo)}/move-target/multi-b.txt`, 'b')
await putText(`${enc(demo)}/move-target/multi-c.txt`, 'c')

const userData = mkdtempSync(join(tmpdir(), 'dragon-progress-userdata-'))
let app
try {
  app = await electron.launch({
    executablePath: electronPath,
    args: ['.'],
    cwd: clientDir,
    env: {
      ...process.env,
      DRAGON_CLIENT_URL: `${proxyBase}/`,
      DRAGON_CLIENT_USER_DATA: userData,
    },
  })
  const page = await app.firstWindow()
  const pageErrors = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.goto(`${proxyBase}/files/?token=${encodeURIComponent(token)}#/${enc(demo)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.waitForSelector('.dragon-list-row', { timeout: 30_000 })

  const row = (name) => page.locator('.dragon-list-row', { hasText: name }).first()
  const taskVisible = async () =>
    page.evaluate(() =>
      Array.from(document.querySelectorAll('.dragon-transfer-body')).some((el) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
      }),
    )
  const waitForTaskVisible = async (title, timeout = 8000) => {
    await page.getByText(title, { exact: true }).first().waitFor({ state: 'visible', timeout })
    await page.waitForFunction(
      () =>
        Array.from(document.querySelectorAll('.dragon-transfer-body')).some((el) => {
          const rect = el.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0
        }),
      null,
      { timeout },
    )
  }
  const waitForTasksIdle = async (timeout = 20_000) => {
    await page.waitForFunction(
      () =>
        !Array.from(document.querySelectorAll('.dragon-transfer-body')).some((el) => {
          const rect = el.getBoundingClientRect()
          const style = getComputedStyle(el)
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
        }),
      null,
      { timeout },
    )
  }
  const cancelVisibleTask = async () => {
    await page.evaluate(() => {
      const visible = Array.from(document.querySelectorAll('.dragon-transfer-body')).filter((el) => {
        const rect = el.getBoundingClientRect()
        const style = getComputedStyle(el)
        const wrap = el.closest('.ant-modal-wrap')
        const wrapStyle = wrap ? getComputedStyle(wrap) : null
        return (
          rect.width > 0
          && rect.height > 0
          && style.display !== 'none'
          && style.visibility !== 'hidden'
          && (!wrapStyle || wrapStyle.display !== 'none')
        )
      })
      const button = visible.at(-1)?.querySelector('.dragon-transfer-actions button')
      if (!button) throw new Error('未找到可见任务的取消按钮')
      button.click()
    })
    await waitForTasksIdle()
  }
  const readClipboardText = () =>
    app.evaluate(({ clipboard }) => clipboard.readText())

  // ---------- 1. 拷贝到系统剪贴板：进度 + 取消 ----------
  await app.evaluate(({ clipboard }) => clipboard.writeText('keep-old-clipboard'))
  await row(bigDownloadName).click()
  await page.keyboard.press('Control+c')
  await waitForTaskVisible('正在准备系统剪贴板…')
  check('拷贝到系统剪贴板显示进度弹窗', true)
  await page.waitForTimeout(500)
  const copyTaskText = await page.locator('.dragon-transfer-body:visible').last().innerText()
  check(
    '拷贝弹窗显示当前文件与百分比',
    copyTaskText.includes('big-download.bin') && /%/.test(copyTaskText),
    copyTaskText.replace(/\s+/g, ' ').slice(0, 120),
  )
  await cancelVisibleTask()
  check('取消拷贝弹窗已关闭', !(await taskVisible()))
  check('取消拷贝未破坏系统剪贴板', (await readClipboardText()) === 'keep-old-clipboard')
  check(
    '取消拷贝提示已取消',
    await waitFor(async () => (await page.getByText('已取消复制到系统剪贴板').count()) > 0, 5000),
  )
  const tempClipboardAfter = (() => {
    try {
      return readdirSync(join(tmpdir(), 'DragonClientClipboard'))
    } catch {
      return []
    }
  })()
  const leaked = tempClipboardAfter.filter((name) => !tempClipboardBefore.has(name))
  check('取消拷贝清理临时目录', leaked.length === 0, leaked.join(', '))

  // 取消后可继续复制小文件
  await row(copySourceName).click()
  await page.keyboard.press('Control+c')
  await waitForTasksIdle()
  const copiedUris = await app.evaluate(async ({ clipboard }) => {
    const items = await clipboard.read()
    for (const item of items) {
      if (item.types.includes('text/uri-list')) {
        const blob = await item.getType('text/uri-list')
        return await blob.text()
      }
    }
    return ''
  })
  const copiedLocal = copiedUris
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  check(
    '取消后可重新完成拷贝',
    Boolean(copiedLocal) && readFileSync(fileURLToPath(copiedLocal), 'utf8') === 'copy-content',
    copiedLocal,
  )

  // ---------- 2. 系统剪贴板粘贴：进度 + 取消 + 清理 ----------
  await app.evaluate(async ({ clipboard, ClipboardItem }, uri) => {
    await clipboard.write([new ClipboardItem({ 'text/uri-list': uri })])
  }, pathToFileURL(localUploadCancel).href)
  await page.keyboard.press('Control+v')
  await waitForTaskVisible('正在处理系统剪贴板…')
  check('系统剪贴板粘贴显示进度弹窗', true)
  await page.waitForTimeout(500)
  const pasteTaskText = await page.locator('.dragon-transfer-body:visible').last().innerText()
  check(
    '粘贴弹窗显示文件名与百分比',
    pasteTaskText.includes('upload-cancel-local.bin') && /%/.test(pasteTaskText),
    pasteTaskText.replace(/\s+/g, ' ').slice(0, 120),
  )
  check('上传进度确实变化', uploadChunks > 0, `${uploadChunks} chunks`)
  await cancelVisibleTask()
  check('取消粘贴弹窗已关闭', !(await taskVisible()))
  check(
    '取消粘贴提示已取消',
    await waitFor(async () => (await page.getByText('已取消粘贴', { exact: true }).count()) > 0, 5000),
  )
  check(
    '取消粘贴清理远端半截文件',
    await waitFor(async () => !(await exists(`${enc(demo)}/upload-cancel-local.bin`)), 5000),
  )

  await app.evaluate(async ({ clipboard, ClipboardItem }, uri) => {
    await clipboard.write([new ClipboardItem({ 'text/uri-list': uri })])
  }, pathToFileURL(localUploadOk).href)
  await page.keyboard.press('Control+v')
  check(
    '取消后可重新完成粘贴',
    await waitFor(() => exists(`${enc(demo)}/upload-ok-local.bin`), 15_000),
  )
  await waitForTasksIdle()

  // ---------- 3. 站内复制：进度 + 取消 ----------
  await row(copySourceName).click()
  await page.keyboard.press('Control+c')
  await waitForTasksIdle()

  let copyRequests = 0
  let heldRoutes = []
  const releaseHeldRoutes = () => {
    const pending = heldRoutes
    heldRoutes = []
    for (const release of pending) release()
  }
  const routeHandler = async (route) => {
    const method = route.request().method()
    if (method === 'COPY' || method === 'MOVE') {
      if (method === 'COPY') copyRequests += 1
      // 挂起服务端 COPY/MOVE，直到测试点击取消后再释放，避免请求过早完成导致弹窗消失。
      await new Promise((resolve) => heldRoutes.push(resolve))
    }
    try {
      await route.continue()
    } catch {
      /* 请求已被前端取消 */
    }
  }
  await page.route('**/WEBDAV/**', routeHandler)
  await page.keyboard.press('Control+v')
  await waitForTaskVisible('正在复制 1 项…')
  check('站内复制显示进度弹窗', true)
  await page.waitForTimeout(250)
  await cancelVisibleTask()
  releaseHeldRoutes()
  check('取消复制弹窗已关闭', !(await taskVisible()))
  check('站内复制请求已发出', copyRequests > 0, `${copyRequests} 次`)
  check(
    '取消复制提示已取消',
    await waitFor(
      async () =>
        (await page.getByText('已取消', { exact: true }).count()) > 0
        || (await page.getByText(/已取消，成功/).count()) > 0,
      5000,
    ),
  )
  await page.waitForTimeout(300)

  // ---------- 4. 站内移动：进度 + 取消 ----------
  await row(moveSourceName).click()
  await page.keyboard.press('Control+x')
  await waitForTasksIdle()
  await page.locator('.dragon-list-row', { hasText: 'move-target' }).first().dblclick()
  await page.waitForFunction(
    () => decodeURIComponent(window.location.hash).includes('move-target'),
    null,
    { timeout: 15_000 },
  )
  await page.waitForSelector('.dragon-state:not(.dragon-state-loading), .dragon-list-row', {
    timeout: 15_000,
  })
  await page.waitForTimeout(400)
  await page.keyboard.press('Control+v')
  await waitForTaskVisible('正在移动 1 项…')
  check('站内移动显示进度弹窗', true)
  await page.waitForTimeout(250)
  await cancelVisibleTask()
  releaseHeldRoutes()
  check('取消移动弹窗已关闭', !(await taskVisible()))
  check(
    '取消移动提示已取消',
    await waitFor(
      async () =>
        (await page.getByText('已取消', { exact: true }).count()) > 0
        || (await page.getByText(/已取消，成功/).count()) > 0,
      5000,
    ),
  )
  await page.unroute('**/WEBDAV/**', routeHandler)
  await page.waitForTimeout(300)
  check('取消移动后源文件仍在', await exists(`${enc(demo)}/${enc(moveSourceName)}`))
  check(
    '取消移动后目标未出现文件',
    !(await exists(`${enc(demo)}/move-target/${enc(moveSourceName)}`)),
  )

  // ---------- 5. 多项目站内复制：部分完成后取消 ----------
  await page.waitForSelector('.dragon-list-row', { timeout: 15_000 })
  await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
  for (const name of ['multi-a.txt', 'multi-b.txt', 'multi-c.txt']) {
    await page
      .locator('.dragon-list-row', { hasText: name })
      .first()
      .locator('.ant-checkbox-input')
      .check({ force: true })
  }
  await page.keyboard.press('Control+c')
  await waitForTasksIdle()

  let multiCopyCount = 0
  let releaseSecondCopy = null
  const multiRouteHandler = async (route) => {
    if (route.request().method() === 'COPY') {
      multiCopyCount += 1
      if (multiCopyCount === 2) {
        await new Promise((resolve) => {
          releaseSecondCopy = resolve
        })
      }
    }
    try {
      await route.continue()
    } catch {
      /* 请求已被取消 */
    }
  }
  await page.route('**/WEBDAV/**', multiRouteHandler)
  await page.keyboard.press('Control+v')
  await waitForTaskVisible('正在复制 3 项…')
  check('多项目复制显示进度弹窗', true)
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.dragon-transfer-body')).some((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0 && /multi-b\.txt/.test(el.innerText)
      }),
    null,
    { timeout: 8000 },
  )
  check('多项目复制显示当前项目名称', true)
  await cancelVisibleTask()
  releaseSecondCopy?.()
  check(
    '多项目取消提示已完成数量',
    await waitFor(async () => (await page.getByText('已取消，成功 1 项').count()) > 0, 5000),
  )
  await page.waitForTimeout(400)
  check(
    '多项目取消保留已完成项',
    await exists(`${enc(demo)}/move-target/${enc('multi-a (1).txt')}`),
  )
  check(
    '多项目取消跳过未执行项',
    !(await exists(`${enc(demo)}/move-target/${enc('multi-b (1).txt')}`))
      && !(await exists(`${enc(demo)}/move-target/${enc('multi-c (1).txt')}`)),
  )
  await page.unroute('**/WEBDAV/**', multiRouteHandler)
  check('无页面异常', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  if (app) await app.close().catch(() => {})
  await new Promise((resolve) => proxy.close(resolve))
  await fetch(`${upstreamBase}/WEBDAV/${enc(demo)}`, {
    method: 'DELETE',
    headers: auth,
  }).catch(() => {})
  rmSync(localRoot, { recursive: true, force: true })
  try {
    rmSync(userData, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch {
    /* 临时目录可能被 Electron 持有 */
  }
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
