// Android 通知与通知点击跳转冒烟（浏览器里模拟 DragonAndroid 通知桥）：
// 1. 上传进度/完成通知桥调用与目标目录参数；
// 2. 上传失败通知包含失败原因；
// 3. window.__dragonOpenPath 能在文件管理器中打开指定虚拟路径。
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const folder = `android-notify-${Date.now()}`
const enc = encodeURIComponent
const tempDir = mkdtempSync(join(tmpdir(), 'dragon-android-notify-'))

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败：HTTP ${login.status}`)
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }

const mkcol = await fetch(`${base}/WEBDAV/${enc(folder)}`, { method: 'MKCOL', headers: auth })
if (!mkcol.ok && mkcol.status !== 405) throw new Error(`MKCOL 失败：HTTP ${mkcol.status}`)

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({ headless: true, executablePath: chromePath })
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
try {
  await page.goto(`${base}/files/?token=${enc(token)}#/${enc(folder)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.waitForSelector('.dragon-list-row, .dragon-state', { timeout: 20_000 })
  await page.evaluate(() => {
    window.__androidNotificationCalls = []
    window.DragonAndroid = {
      showUploadNotification: (requestId, fileName, percent, cancellable) =>
        window.__androidNotificationCalls.push({
          type: 'upload-progress',
          requestId,
          fileName,
          percent,
          cancellable,
        }),
      cancelUploadNotification: (requestId) =>
        window.__androidNotificationCalls.push({ type: 'upload-cancel', requestId }),
      finishUploadNotification: (requestId, fileName, ok, detail, openPath) =>
        window.__androidNotificationCalls.push({
          type: 'upload-finish',
          requestId,
          fileName,
          ok,
          detail,
          openPath,
        }),
    }
  })

  // 1. 上传成功通知
  const okFile = join(tempDir, 'note.txt')
  writeFileSync(okFile, 'android notification smoke', 'utf8')
  await page.locator('input[type=file]').nth(0).setInputFiles(okFile)
  await page.waitForFunction(
    () =>
      window.__androidNotificationCalls.some(
        (item) => item.type === 'upload-finish' && item.fileName === 'note.txt',
      ),
    null,
    { timeout: 30_000 },
  )
  const calls = await page.evaluate(() => window.__androidNotificationCalls)
  const progress = calls.find(
    (item) => item.type === 'upload-progress' && item.fileName === 'note.txt',
  )
  const finished = calls.find(
    (item) => item.type === 'upload-finish' && item.fileName === 'note.txt',
  )
  check('上传过程调用进度通知', Boolean(progress), JSON.stringify(progress || {}))
  check('进度通知可取消', progress?.cancellable === true)
  check('上传成功通知 ok=true', finished?.ok === true, JSON.stringify(finished || {}))
  check('上传成功通知目标目录正确', finished?.openPath === `/${folder}`, finished?.openPath || '')
  check(
    '上传成功通知文本包含目标目录',
    Boolean(finished?.detail?.includes(`/${folder}`)),
    finished?.detail || '',
  )

  // 2. 上传失败通知
  await page.route('**/WEBDAV/**', (route) => {
    if (route.request().method() === 'PUT') {
      return route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' })
    }
    return route.continue()
  })
  const failFile = join(tempDir, 'fail.txt')
  writeFileSync(failFile, 'should fail', 'utf8')
  await page.locator('input[type=file]').nth(0).setInputFiles(failFile)
  await page.waitForFunction(
    () =>
      window.__androidNotificationCalls.some(
        (item) => item.type === 'upload-finish' && item.fileName === 'fail.txt',
      ),
    null,
    { timeout: 30_000 },
  )
  const failed = await page.evaluate(() =>
    window.__androidNotificationCalls.find(
      (item) => item.type === 'upload-finish' && item.fileName === 'fail.txt',
    ),
  )
  check('上传失败通知 ok=false', failed?.ok === false, JSON.stringify(failed || {}))
  check('上传失败通知包含失败原因', Boolean(failed?.detail?.includes('上传失败')), failed?.detail || '')
  await page.unroute('**/WEBDAV/**')

  // 3. 通知栏取消上传：__dragonUploadCancel 中止进行中的上传并移除通知
  let releaseSlowPut = null
  await page.route('**/WEBDAV/**', async (route) => {
    const request = route.request()
    if (
      request.method() === 'PUT'
      && decodeURIComponent(request.url()).endsWith('/slow.txt')
    ) {
      await new Promise((resolve) => {
        releaseSlowPut = resolve
      })
      try {
        await route.abort('failed')
      } catch {
        /* 请求已被 XHR 中止 */
      }
      return
    }
    await route.continue()
  })
  const slowFile = join(tempDir, 'slow.txt')
  writeFileSync(slowFile, Buffer.alloc(1024 * 1024, 7))
  await page.locator('input[type=file]').nth(0).setInputFiles(slowFile)
  await page.waitForFunction(
    () =>
      window.__androidNotificationCalls.some(
        (item) =>
          item.type === 'upload-progress'
          && item.fileName === 'slow.txt'
          && Boolean(item.requestId),
      ),
    null,
    { timeout: 15_000 },
  )
  const slowId = await page.evaluate(
    () =>
      window.__androidNotificationCalls.find(
        (item) => item.type === 'upload-progress' && item.fileName === 'slow.txt',
      )?.requestId || '',
  )
  await page.evaluate((requestId) => window.__dragonUploadCancel(requestId), slowId)
  await page.waitForFunction(
    (requestId) =>
      window.__androidNotificationCalls.some(
        (item) => item.type === 'upload-cancel' && item.requestId === requestId,
      ),
    slowId,
    { timeout: 10_000 },
  )
  releaseSlowPut?.()
  await page.unroute('**/WEBDAV/**')
  await page.waitForTimeout(400)
  const slowExists = await fetch(
    `${base}/WEBDAV/${enc(folder)}/${enc('slow.txt')}`,
    { method: 'HEAD', headers: auth },
  )
    .then((response) => response.ok)
    .catch(() => false)
  check('通知栏取消上传调用 cancelUploadNotification', Boolean(slowId), slowId)
  check('取消上传后远端无残留文件', !slowExists)

  // 4. 通知点击跳转：__dragonOpenPath 打开目标目录
  await page.evaluate(() => {
    window.location.hash = '#/'
  })
  await page.waitForFunction(
    (name) => !decodeURIComponent(location.hash).includes(name),
    folder,
    { timeout: 15_000 },
  )
  await page.waitForFunction(() => typeof window.__dragonOpenPath === 'function', null, {
    timeout: 10_000,
  })
  await page.evaluate((path) => window.__dragonOpenPath(path), `/${folder}`)
  await page.waitForFunction(
    (name) => decodeURIComponent(location.hash).includes(name),
    folder,
    { timeout: 15_000 },
  )
  await page.locator('.dragon-list-row', { hasText: 'note.txt' }).first().waitFor({
    timeout: 15_000,
  })
  check('__dragonOpenPath 打开指定虚拟目录', true)

  check('页面无异常', errors.length === 0, errors.join(' | '))
} finally {
  const createdDeviceId = await page
    .evaluate(() => {
      const raw = Object.entries(localStorage).find(([key]) =>
        key.startsWith('dragon.p2p.identity:'),
      )
      return raw ? JSON.parse(raw[1]).deviceId || '' : ''
    })
    .catch(() => '')
  await browser.close()
  rmSync(tempDir, { recursive: true, force: true })
  if (createdDeviceId) {
    await fetch(`${base}/api/p2p/devices/${enc(createdDeviceId)}`, {
      method: 'DELETE',
      headers: auth,
    }).catch(() => {})
  }
  await fetch(`${base}/WEBDAV/${enc(folder)}`, { method: 'DELETE', headers: auth }).catch(() => {})
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) {
  console.error(failed.map((item) => `✗ ${item.name}`).join('\n'))
  process.exit(1)
}
