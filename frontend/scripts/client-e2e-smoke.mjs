import { _electron as electron } from 'playwright'
import { readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const apiBase = process.env.API_BASE || base
const demo = `client-e2e-${Date.now()}`
const enc = encodeURIComponent
const electronPath =
  process.env.DRAGON_ELECTRON ||
  'D:/DragonServer/launcher-ui/node_modules/electron/dist/electron.exe'
const clientDir = 'D:/DragonServer/dragon-client'

const login = await fetch(`${apiBase}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败: ${login.status}`)
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }

async function mkcol(path) {
  const response = await fetch(`${apiBase}/WEBDAV/${path}`, { method: 'MKCOL', headers: auth })
  if (!response.ok && response.status !== 405) throw new Error(`MKCOL ${path} -> ${response.status}`)
}

async function put(path, body) {
  const response = await fetch(`${apiBase}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

async function exists(path) {
  const response = await fetch(`${apiBase}/WEBDAV/${path}`, { method: 'HEAD', headers: auth })
  return response.ok
}

async function readText(path) {
  const response = await fetch(`${apiBase}/WEBDAV/${path}`, { headers: auth })
  return response.ok ? response.text() : ''
}

async function waitFor(predicate, timeout = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (await predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

await mkcol(enc(demo))
await mkcol(`${enc(demo)}/sub`)
await put(`${enc(demo)}/a.txt`, 'hello')
await put(`${enc(demo)}/sub/inner.txt`, 'nested')

const localPasteFile = join(tmpdir(), `dragon-client-e2e-${Date.now()}.txt`)
const pasteName = localPasteFile.split(/[\\/]/).pop()
writeFileSync(localPasteFile, 'from-explorer')

let electronApp
try {
  electronApp = await electron.launch({
    executablePath: electronPath,
    args: ['.'],
    cwd: clientDir,
    env: { ...process.env, DRAGON_CLIENT_URL: `${base}/` },
  })
  const page = await electronApp.firstWindow()
  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}#/${enc(demo)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.waitForSelector('.dragon-list-row', { timeout: 30_000 })
  await electronApp.evaluate(({ clipboard }) => {
    clipboard.clear()
  })

  const readClipboardText = () =>
    electronApp.evaluate(async ({ clipboard }) => {
      const items = await clipboard.read()
      for (const item of items) {
        if (item.types.includes('text/uri-list')) {
          const blob = await item.getType('text/uri-list')
          return await blob.text()
        }
      }
      return ''
    })

  const waitForTasksIdle = async () => {
    await page.waitForFunction(
      () =>
        !Array.from(document.querySelectorAll('.dragon-transfer-body')).some((el) => {
          const rect = el.getBoundingClientRect()
          const style = getComputedStyle(el)
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden'
        }),
      null,
      { timeout: 20_000 },
    )
  }

  await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
  const row = page.locator('.dragon-list-row', { hasText: 'a.txt' }).first()
  await row.locator('.ant-checkbox-input').check({ force: true })
  await page.keyboard.press('Control+c')

  let uris = ''
  const copied = await waitFor(async () => {
    uris = String((await readClipboardText()) || '').trim()
    return Boolean(uris)
  })
  const firstUri = uris.split(/\r?\n/).find(Boolean) || ''
  const localCopy = firstUri ? fileURLToPath(firstUri.trim()) : ''
  check('复制到系统剪贴板', copied && Boolean(localCopy), firstUri.slice(0, 120))
  check('系统剪贴板文件内容', Boolean(localCopy) && readFileSync(localCopy, 'utf8') === 'hello')
  await waitForTasksIdle()

  // 站内自己写的系统剪贴板，按 Ctrl+V 应走站内复制，而不是把临时文件重新上传。
  await page.keyboard.press('Control+v')
  check('站内粘贴识别 self', await waitFor(() => exists(`${enc(demo)}/a (1).txt`)))

  // 模拟资源管理器复制本地文件，再在客户端 Ctrl+V。
  await electronApp.evaluate(async ({ clipboard, ClipboardItem }, uri) => {
    await clipboard.write([new ClipboardItem({ 'text/uri-list': uri })])
  }, pathToFileURL(localPasteFile).href)

  await page.keyboard.press('Control+v')
  check('从系统剪贴板上传', await waitFor(() => exists(`${enc(demo)}/${enc(pasteName)}`)))
  await waitForTasksIdle()
  check(
    '上传内容正确',
    (await readText(`${enc(demo)}/${enc(pasteName)}`)) === 'from-explorer',
  )

  // 文件夹整体复制到系统剪贴板。
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-list-row', { timeout: 30_000 })
  await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
  await electronApp.evaluate(({ clipboard }) => {
    clipboard.clear()
  })
  await page
    .locator('.dragon-list-row', { hasText: 'sub' })
    .first()
    .locator('.ant-checkbox-input')
    .check({ force: true })
  await page.keyboard.press('Control+c')

  let folderUris = ''
  const folderCopied = await waitFor(async () => {
    folderUris = String((await readClipboardText()) || '').trim()
    return Boolean(folderUris)
  })
  const folderUri = folderUris.split(/\r?\n/).find((line) => line.trim()) || ''
  const localFolder = folderUri ? fileURLToPath(folderUri.trim()) : ''
  check(
    '文件夹复制到系统剪贴板',
    folderCopied &&
      Boolean(localFolder) &&
      statSync(localFolder).isDirectory() &&
      readFileSync(join(localFolder, 'inner.txt'), 'utf8') === 'nested',
    folderUri.slice(0, 120),
  )
  await waitForTasksIdle()

  await electronApp.evaluate(async ({ clipboard }) => {
    clipboard.clear()
  })
} finally {
  await fetch(`${apiBase}/WEBDAV/${enc(demo)}`, { method: 'DELETE', headers: auth }).catch(() => {})
  rmSync(localPasteFile, { force: true })
  if (electronApp) await electronApp.close().catch(() => {})
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
