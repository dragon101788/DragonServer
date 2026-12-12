import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const username = process.env.SITE_TEST_USER || 'guest'
const folder = `site-smoke-${Date.now()}`
const siteDir = resolve(root, 'account', username, 'webdav', folder)
const siteConfigPath = resolve(root, 'account', username, 'site.json')
const previousSiteConfig = existsSync(siteConfigPath) ? readFileSync(siteConfigPath) : null

function makeToken() {
  return execFileSync(
    python,
    ['-c', `from src.account import create_access_token; print(create_access_token({"username":"${username}"}))`],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

function hostRequest(host, path = '/') {
  const url = new URL(base)
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        hostname: url.hostname,
        port: url.port || 80,
        path,
        method: 'GET',
        headers: { Host: host },
      },
      (res) => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => { data += chunk })
        res.on('end', () => resolvePromise({ status: res.statusCode, body: data }))
      },
    )
    req.on('error', reject)
    req.end()
  })
}

const token = makeToken()
const auth = { Authorization: `Bearer ${token}` }

mkdirSync(resolve(siteDir, 'assets'), { recursive: true })
writeFileSync(
  resolve(siteDir, 'index.html'),
  '<!doctype html><title>site-smoke</title><h1 id="ok">site-smoke</h1><script src="assets/app.js"></script>',
)
writeFileSync(resolve(siteDir, 'assets', 'app.js'), 'window.SITE_SMOKE = 1')
writeFileSync(resolve(siteDir, '.env'), 'must-not-leak')

let browser
try {
  const saved = await fetch(`${base}/api/site/me`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      enabled: true,
      source: `/${folder}`,
      entry: 'index.html',
      visibility: 'public',
    }),
  })
  check('保存站点设置', saved.ok, String(saved.status))
  const savedData = await saved.json()
  check('返回站点地址', /^https?:\/\//.test(savedData.url || ''), savedData.url)

  const pageResult = await hostRequest(`${username}.localhost`, '/')
  check('子域返回 index.html', pageResult.status === 200 && pageResult.body.includes('site-smoke'), String(pageResult.status))
  const asset = await hostRequest(`${username}.localhost`, '/assets/app.js')
  check('子域返回静态资源', asset.status === 200 && asset.body.includes('SITE_SMOKE'), String(asset.status))
  const jsType = await new Promise((resolvePromise, reject) => {
    const url = new URL(base)
    const req = request(
      { hostname: url.hostname, port: url.port || 80, path: '/assets/app.js', headers: { Host: `${username}.localhost` } },
      (res) => { res.resume(); resolvePromise(res.headers['content-type'] || '') },
    )
    req.on('error', reject)
    req.end()
  })
  check('JS MIME 正确', String(jsType).startsWith('text/javascript'), jsType)
  const dot = await hostRequest(`${username}.localhost`, '/.env')
  check('隐藏文件不可访问', dot.status === 404, String(dot.status))
  const api = await hostRequest(`${username}.localhost`, '/api/version')
  check('子域不暴露主站 API', api.status === 404, String(api.status))
  const unknown = await hostRequest('nobody-not-a-user.localhost', '/')
  check('未知子域 404', unknown.status === 404, String(unknown.status))

  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  })
  const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
  await context.addCookies([{ name: 'token', value: token, url: base }])
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(String(error)))
  await page.goto(`${base}/file/`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-tree', { timeout: 20_000 })
  await page.waitForTimeout(1000)

  const card = page.locator('.dragon-file-card', { hasText: folder }).first()
  await card.click({ button: 'right' })
  await page.waitForSelector('.dragon-context-menu', { timeout: 8_000 })
  await page.locator('.dragon-context-menu').getByText('部署为网站', { exact: true }).click()
  await page.waitForSelector('.dragon-site-settings', { timeout: 8_000 })
  const sourceInput = page.locator('.dragon-site-settings .dragon-site-field input').first()
  check('部署菜单预填当前目录', (await sourceInput.inputValue()) === `/${folder}`, await sourceInput.inputValue())
  const drawerText = await page.locator('.ant-drawer-body').innerText()
  check('面板显示站点地址', drawerText.includes(`${username}.`), drawerText.replace(/\s+/g, ' ').slice(0, 80))
  check('无页面异常', errors.length === 0, errors.join('; '))
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  try { rmSync(siteDir, { recursive: true, force: true }) } catch { /* ignore */ }
  try {
    if (previousSiteConfig) writeFileSync(siteConfigPath, previousSiteConfig)
    else rmSync(siteConfigPath, { force: true })
  } catch { /* ignore */ }
  if (browser) await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exit(1)
