// 压缩包内容预览冒烟测试：
// 1. 单击 zip 打开包内列表（摘要/行数/过滤）；
// 2. 包内文本、图片预览；
// 3. 包内单个文件下载；
// 4. 从预览里「解压」，目标文件夹出现；
// 5. 列表接口失败时显示「无法加载…请下载到本地」；
// 6. 加密 7z 的密码输入流程。
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const stamp = Date.now()
const testName = `archive-smoke-${stamp}`
const testDir = resolve(root, 'workspace', testName)
const webDir = `/DragonServer服务目录/workspace/${testName}`
const downloadDir = resolve(root, 'cache', `archive-smoke-download-${stamp}`)

function runPython(code) {
  execFileSync(python, ['-c', code], { cwd: root, encoding: 'utf8' })
}

function makeToken() {
  return execFileSync(
    python,
    ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

// 生成一个 1x1 PNG，供图片预览使用。
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const token = makeToken()

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

mkdirSync(testDir, { recursive: true })
mkdirSync(downloadDir, { recursive: true })

runPython(`
import base64, os, zipfile
import py7zr

base_dir = r"${testDir}"
png = base64.b64decode("${PNG_BASE64}")
with zipfile.ZipFile(os.path.join(base_dir, "demo.zip"), "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("readme.txt", "hello 压缩包\\n第二行")
    zf.writestr("data/nested.csv", "a,b\\n1,2\\n")
    zf.writestr("images/pic.png", png)
# 未打开过的压缩包：清单不会命中本地预览缓存，用来验证接口失败时的降级提示。
with zipfile.ZipFile(os.path.join(base_dir, "offline.zip"), "w", zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("readme.txt", "offline fallback")
with py7zr.SevenZipFile(os.path.join(base_dir, "secret.7z"), "w", password="secret-pass", header_encryption=True) as zf:
    zf.writestr("secret data", "inside.txt")
`)

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({
  viewport: { width: 1280, height: 900 },
  acceptDownloads: true,
})
await context.addCookies([{ name: 'token', value: token, url: base }])
await context.addInitScript((value) => {
  localStorage.setItem('dragon.token', value)
}, token)
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

const fileRow = (name) =>
  page.locator('.dragon-file-name', { hasText: name }).first()
const archiveView = () => page.locator('.dragon-archive-view')
const archiveRows = () => page.locator('.dragon-archive-table .ant-table-tbody > tr.ant-table-row')
const modal = () => page.locator('.dragon-archive-member-modal')

async function openArchive(name) {
  await fileRow(name).click()
  await archiveView().waitFor({ timeout: 20_000 })
}

async function closeArchive() {
  await page.locator('.dragon-doc-actions button[aria-label="关闭"]').click()
  await page.waitForFunction(() => !document.querySelector('.dragon-doc-viewer'), null, {
    timeout: 10_000,
  })
}

async function closeMember() {
  await modal().waitFor({ timeout: 10_000 })
  await page.locator('.dragon-archive-member-footer .ant-btn-default').click()
  await page.waitForFunction(() => !document.querySelector('.dragon-archive-member-modal'), null, {
    timeout: 10_000,
  })
}

try {
  await page.goto(`${base}/files/#${webDir}`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-file-name', { timeout: 30_000 })
  await page.waitForFunction(
    (name) => Array.from(document.querySelectorAll('.dragon-file-name')).some((node) => node.textContent?.includes(name)),
    'demo.zip',
    { timeout: 30_000 },
  )
  check('测试目录加载', true)

  // ---------- 1. 打开 zip 内容预览 ----------
  await openArchive('demo.zip')
  await page.waitForSelector('.dragon-archive-table .ant-table-tbody > tr.ant-table-row', { timeout: 20_000 })
  const summary = await page.locator('.dragon-archive-summary').innerText()
  check('读取压缩包摘要', summary.includes('3 个文件') && summary.includes('解压后'), summary)
  const rowText = await archiveRows().allInnerTexts()
  check(
    '列出包内文件',
    ['readme.txt', 'nested.csv', 'pic.png'].every((name) => rowText.some((row) => row.includes(name))),
    rowText.join(' | '),
  )

  // ---------- 2. 过滤 ----------
  await page.locator('.dragon-archive-filter input').fill('readme')
  await page.waitForTimeout(300)
  const filteredRows = await archiveRows().allInnerTexts()
  check(
    '过滤只保留匹配项',
    filteredRows.length === 1 && filteredRows[0].includes('readme.txt'),
    filteredRows.join(' | '),
  )
  await page.locator('.dragon-archive-filter input').fill('')
  await page.waitForTimeout(300)

  // ---------- 3. 文本与图片预览 ----------
  await archiveRows().filter({ hasText: 'readme.txt' }).click()
  await modal().waitFor({ timeout: 10_000 })
  await page.waitForSelector('.dragon-archive-text', { timeout: 10_000 })
  const text = await page.locator('.dragon-archive-text').innerText()
  check('文本预览内容正确', text.includes('hello 压缩包') && text.includes('第二行'), text.slice(0, 40))
  await closeMember()

  await archiveRows().filter({ hasText: 'pic.png' }).click()
  await modal().waitFor({ timeout: 10_000 })
  await page.waitForSelector('.dragon-archive-image', { timeout: 10_000 })
  await page.waitForFunction(
    () => {
      const image = document.querySelector('.dragon-archive-image')
      return Boolean(image && image.complete && image.naturalWidth > 0)
    },
    null,
    { timeout: 10_000 },
  )
  check('图片预览加载成功', true)
  await closeMember()

  // ---------- 4. 包内单文件下载 ----------
  const downloadPromise = page.waitForEvent('download', { timeout: 20_000 })
  await archiveRows()
    .filter({ hasText: 'readme.txt' })
    .locator('button[aria-label="下载"]')
    .click()
  const download = await downloadPromise
  const downloadPath = resolve(downloadDir, 'readme.txt')
  await download.saveAs(downloadPath)
  const downloaded = readFileSync(downloadPath, 'utf8')
  check('包内文件下载成功', downloaded.includes('hello 压缩包'), downloaded.trim().slice(0, 40))

  // ---------- 5. 从预览解压 ----------
  await page.locator('.dragon-doc-actions button[aria-label="解压"]').click()
  await page.waitForSelector('.ant-modal-confirm-title, .ant-modal-title', { timeout: 10_000 })
  const extractTitle = await page.locator('.ant-modal-title').first().innerText()
  check('解压对话框标题正确', extractTitle.includes('demo.zip'), extractTitle)
  const extractInput = page.locator('.ant-modal-container input').first()
  check('解压文件夹名预填', (await extractInput.inputValue()) === 'demo')
  await page.locator('.ant-modal-footer .ant-btn-primary').click()
  await page.waitForSelector('.ant-message-success', { timeout: 60_000 })
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.dragon-file-name')).some((node) => node.textContent?.trim() === 'demo'),
    null,
    { timeout: 60_000 },
  )
  check('解压后目标文件夹出现', true)

  // ---------- 6. 列表加载失败的降级提示 ----------
  await page.route('**/api/archive/list', (route) => route.abort())
  await openArchive('offline.zip')
  await page.waitForFunction(
    () => document.querySelector('.dragon-archive-state .ant-empty-description')?.textContent?.includes('无法加载压缩包内容'),
    null,
    { timeout: 30_000 },
  )
  const fallbackText = await page.locator('.dragon-archive-state .ant-empty-description').innerText()
  const fallbackDownload = await page
    .locator('.dragon-archive-state')
    .getByRole('button', { name: '下载压缩包' })
    .count()
  check('列表失败时提示下载到本地', fallbackText.includes('无法加载压缩包内容，请下载到本地查看'), fallbackText)
  check('降级状态提供下载按钮', fallbackDownload === 1)
  await closeArchive()
  await page.unroute('**/api/archive/list')

  // ---------- 7. 加密 7z 的密码流程 ----------
  await openArchive('secret.7z')
  await page.waitForSelector('.dragon-archive-password-row input', { timeout: 30_000 })
  check('加密 7z 要求输入密码', true)
  await page.locator('.dragon-archive-password-row input').fill('secret-pass')
  await page.locator('.dragon-archive-password-row input').press('Enter')
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll('.dragon-archive-table .ant-table-tbody > tr.ant-table-row'))
      .some((row) => row.textContent?.includes('inside.txt')),
    null,
    { timeout: 30_000 },
  )
  check('输入密码后列出包内文件', true)
  await archiveRows().filter({ hasText: 'inside.txt' }).click()
  await modal().waitFor({ timeout: 10_000 })
  await page.waitForSelector('.dragon-archive-text', { timeout: 10_000 })
  const secretText = await page.locator('.dragon-archive-text').innerText()
  check('加密 7z 内容预览正确', secretText.includes('secret data'), secretText.trim())
  await closeMember()
  await closeArchive()
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  try {
    rmSync(testDir, { recursive: true, force: true })
  } catch {
    // 忽略清理失败。
  }
  try {
    rmSync(downloadDir, { recursive: true, force: true })
  } catch {
    // 忽略清理失败。
  }
  const benign = pageErrors.filter(
    (item) =>
      !item.includes('favicon') &&
      !item.includes('Failed to load resource') &&
      !item.includes('net::ERR_ABORTED') &&
      !item.includes('net::ERR_FAILED'),
  )
  check('无页面异常', benign.length === 0, benign.slice(0, 3).join(' | '))
  await browser.close()
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('ARCHIVE SMOKE OK')
