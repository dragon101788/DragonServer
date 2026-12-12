import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const demo = `layout-ui-${Date.now()}`

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }
const enc = encodeURIComponent

async function mkcol(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, { method: 'MKCOL', headers: auth })
  if (!response.ok && response.status !== 405) {
    throw new Error(`MKCOL ${path} -> ${response.status}`)
  }
}

async function put(path, body, type = 'application/octet-stream') {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': type },
    body,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
)

// 自建测试目录，避免依赖预置数据
await mkcol(enc(demo))
for (const sub of ['相册', '文档', '项目', '空文件夹']) {
  await mkcol(`${enc(demo)}/${enc(sub)}`)
}
await mkcol(`${enc(demo)}/${enc('项目')}/${enc('2026')}`)
for (let index = 0; index < 9; index += 1) {
  await put(`${enc(demo)}/${enc('相册')}/photo-${index + 1}.png`, pixel, 'image/png')
}
for (let index = 0; index < 12; index += 1) {
  await put(
    `${enc(demo)}/document-${String(index + 1).padStart(2, '0')}.txt`,
    `layout test ${index + 1}`,
    'text/plain',
  )
}

const browser = await chromium.launch({
  headless: true,
  executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const url = `${base}/files/?token=${encodeURIComponent(token)}#/${encodeURIComponent(demo)}`
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', (error) => errors.push(String(error)))
page.on('console', (msg) => {
  if (msg.type() !== 'error') return
  const text = msg.text()
  // 没有可用子图的文件夹，缩略图接口按约定返回 404。
  if (text.includes('Failed to load resource') && text.includes('404')) return
  errors.push(`console: ${text}`)
})

await page.goto(url, { waitUntil: 'domcontentloaded' })
await page.waitForSelector('.dragon-list-row', { timeout: 20_000 })

// URL 默认不带 view，切换后写入
await page.getByRole('button', { name: '网格' }).click()
await page.waitForSelector('.dragon-file-card')
check('视图切换写入 URL', page.url().includes('view=grid'), page.url().split('#')[1])

// 网格多选：点击 header「多选」按钮，勾选两项
await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
await page.waitForSelector('.dragon-card-check')
await page.locator('.dragon-file-card .ant-checkbox-input').nth(0).check({ force: true })
await page.locator('.dragon-file-card .ant-checkbox-input').nth(1).check({ force: true })
await page.waitForFunction(
  () => document.querySelector('.dragon-selection-bar')?.textContent?.includes('2 项'),
  null,
  { timeout: 10_000 },
)
check('网格多选', (await page.locator('.dragon-selection-bar').count()) === 1)
await page.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()

// Ctrl+点击卡片直接加选
await page.locator('.dragon-file-card').nth(0).click({ modifiers: ['Control'] })
await page.locator('.dragon-file-card').nth(1).click({ modifiers: ['Control'] })
await page.waitForFunction(
  () => document.querySelector('.dragon-selection-bar')?.textContent?.includes('2 项'),
  null,
  { timeout: 10_000 },
)
check('Ctrl+点击多选', (await page.locator('.dragon-selection-bar').count()) === 1)
await page.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()

await page.getByRole('button', { name: '照片墙' }).click()
await page.waitForSelector('.dragon-photo-card')
check('照片墙无侧栏', (await page.locator('.dragon-tree').count()) === 0)
await page.waitForTimeout(1500)
const folderCards = await page.locator('.dragon-photo-card.folder').count()
const folderPlain = await page
  .locator('.dragon-photo-card.folder .dragon-photo-plain.folder')
  .count()
const folderImgs = await page.locator('.dragon-photo-card.folder img').count()
check(
  '照片墙无缩略图文件夹透明回退',
  folderCards > 0 &&
    folderPlain > 0 &&
    folderPlain + folderImgs >= folderCards,
  `文件夹 ${folderCards}，图标回退 ${folderPlain}，缩略图 ${folderImgs}`,
)
if (folderImgs > 0) {
  const realSrc = await page
    .locator('.dragon-photo-card.folder img')
    .first()
    .getAttribute('src')
  check('照片墙有子图的文件夹正常显示缩略图', Boolean(realSrc), realSrc ?? '')
}

// 照片墙多选：点击 header「多选」按钮，勾选两项
await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
await page.waitForSelector('.dragon-photo-check')
await page.locator('.dragon-photo-card .ant-checkbox-input').nth(0).check({ force: true })
await page.locator('.dragon-photo-card .ant-checkbox-input').nth(1).check({ force: true })
await page.waitForFunction(
  () => document.querySelector('.dragon-selection-bar')?.textContent?.includes('2 项'),
  null,
  { timeout: 10_000 },
)
check('照片墙多选', (await page.locator('.dragon-selection-bar').count()) === 1)
await page.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()

await page.getByRole('button', { name: '列表' }).click()
await page.waitForSelector('.dragon-list-row')

// 搜索
await page.getByRole('button', { name: '搜索' }).click()
const search = page.getByPlaceholder('在当前目录搜索…')
await search.fill('document-01')
await search.press('Enter')
await page.waitForFunction(() => document.body.innerText.includes('搜索 1 项'), null, {
  timeout: 20_000,
})
check('搜索只返回匹配项', (await page.locator('.dragon-list-row').count()) === 1)
await page.keyboard.press('Control+f')
await search.fill('')
await search.press('Escape')
await page.waitForSelector('.dragon-list-row')
check('退出搜索恢复目录', (await page.locator('.dragon-list-row').count()) > 10)

// 多选（列表复选框只在多选模式出现）
await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
const boxes = page.locator('.dragon-list-row .ant-checkbox-input')
await boxes.first().waitFor({ state: 'visible' })
await boxes.nth(0).check({ force: true })
await boxes.nth(1).check({ force: true })
await page.waitForSelector('.dragon-selection-bar')
check('多选操作条出现', (await page.locator('.dragon-selection-bar').count()) === 1)

// 已有选中时右键：选中条临时隐藏，关闭菜单后恢复
await page.locator('.dragon-list-row').first().click({ button: 'right' })
await page.waitForSelector('.dragon-context-menu')
check('右键打开时隐藏选中条', (await page.locator('.dragon-selection-bar').count()) === 0)
await page.keyboard.press('Escape')
await page.waitForSelector('.dragon-selection-bar')
check('关闭右键菜单后选中条恢复', (await page.locator('.dragon-selection-bar').count()) === 1)
await page.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()

// 行右键菜单（无选中）
await page.locator('.dragon-list-row').first().click({ button: 'right' })
await page.waitForSelector('.dragon-context-menu')
check('右键菜单出现', (await page.locator('.dragon-context-menu').count()) === 1)
check('右键不同时弹出选中条', (await page.locator('.dragon-selection-bar').count()) === 0)
await page.keyboard.press('Escape')
await page.waitForTimeout(300)
check('关闭菜单后仍无选中条', (await page.locator('.dragon-selection-bar').count()) === 0)

// 更多菜单
await page.locator('.dragon-pathbar').getByRole('button', { name: '更多', exact: true }).click()
await page.waitForTimeout(400)
const menuText = await page.locator('.ant-dropdown:visible').innerText()
check(
  '更多菜单包含上传/新建/排序/主题',
  ['上传文件', '新建文件夹', '排序', '深色主题'].every((text) => menuText.includes(text)),
  menuText.replace(/\s+/g, ' ').slice(0, 80),
)
await page.keyboard.press('Escape')

// 目录树导航
await page.getByRole('button', { name: '网格' }).click()
await page.waitForSelector('.dragon-file-card')

// 点卡片进入目录时保留视图参数
await page.locator('.dragon-file-card', { hasText: '相册' }).first().click()
await page.waitForFunction(
  () => decodeURIComponent(location.hash).includes('相册'),
  null,
  { timeout: 15_000 },
)
check('进入目录保留视图参数', page.url().includes('view=grid'), page.url().split('#')[1])
await page.getByRole('button', { name: '返回上级目录' }).click()
await page.waitForFunction(
  (name) => decodeURIComponent(location.hash).includes(name),
  demo,
  { timeout: 15_000 },
)

await page.locator('.dragon-tree-row', { hasText: '相册' }).click()
await page.waitForFunction(
  () => decodeURIComponent(location.hash).includes('相册'),
  null,
  { timeout: 15_000 },
)
check('目录树导航', decodeURIComponent(page.url()).includes('相册'))

// 网格卡片文件名可见
const gridName = await page.locator('.dragon-card-name').first().innerText()
check('网格显示文件名', gridName.length > 0, gridName)

// 照片墙调节
await page.getByRole('button', { name: '照片墙' }).click()
await page.waitForSelector('.dragon-photo-card')
await page.getByRole('button', { name: '照片墙设置' }).click()
await page.waitForSelector('.dragon-photo-settings')
check('照片墙设置面板', (await page.locator('.dragon-photo-settings').count()) === 1)
await page.locator('.dragon-photo-settings .ant-slider').first().click({
  position: { x: 150, y: 4 },
})
await page.waitForTimeout(300)
const storedFiles = await page.evaluate(() =>
  JSON.parse(localStorage.getItem('dragon.files') || '{}'),
)
check(
  '照片墙列宽可调',
  Number(storedFiles?.state?.photoWidth) > 190,
  String(storedFiles?.state?.photoWidth),
)
await page.keyboard.press('Escape')

check('无页面异常', errors.length === 0, errors.join(' | '))
await page.close()

// 移动端
const mobile = await browser.newPage({
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
})
const mobileErrors = []
mobile.on('pageerror', (error) => mobileErrors.push(String(error)))
await mobile.goto(`${base}/files/?token=${encodeURIComponent(token)}#/${encodeURIComponent(demo)}?view=list`, {
  waitUntil: 'domcontentloaded',
})
await mobile.waitForSelector('.dragon-m-list-row', { timeout: 20_000 })

const crumbText = await mobile.locator('.dragon-crumbs').innerText()
check('移动端面包屑不裁切当前目录', crumbText.includes('layout-ui') || crumbText.includes('相册'), crumbText.replace(/\s+/g, ' '))
check('移动端底部视图导航', (await mobile.locator('.dragon-mobile-nav').count()) === 1)

// 进入多选
await mobile.locator('.dragon-pathbar').getByRole('button', { name: '更多', exact: true }).click()
await mobile.getByText('多选', { exact: true }).click()
await mobile.waitForSelector('.dragon-m-check')
check('移动端多选模式', (await mobile.locator('.dragon-m-check').count()) > 0)
await mobile.locator('.dragon-m-list-row').first().click()
await mobile.waitForSelector('.dragon-selection-bar')
check('移动端选择后出现操作条', (await mobile.locator('.dragon-selection-bar').count()) === 1)
check('选中后底部导航隐藏', (await mobile.locator('.dragon-mobile-nav').count()) === 0)
await mobile.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()
await mobile.waitForSelector('.dragon-mobile-nav')
check('取消后底部导航恢复', (await mobile.locator('.dragon-mobile-nav').count()) === 1)

// 长按菜单（模拟 touch 事件）
await mobile.evaluate(() => {
  const row = document.querySelector('.dragon-m-list-row')
  const touch = new Touch({
    identifier: 1,
    target: row,
    clientX: 120,
    clientY: 200,
  })
  row.dispatchEvent(
    new TouchEvent('touchstart', {
      bubbles: true,
      cancelable: true,
      touches: [touch],
      targetTouches: [touch],
      changedTouches: [touch],
    }),
  )
})
await mobile.waitForTimeout(700)
check('移动端长按进入选中', (await mobile.locator('.dragon-selection-bar').count()) === 1)
check('移动端长按显示复选框', (await mobile.locator('.dragon-m-check').count()) > 0)
check('移动端长按不弹浮动菜单', (await mobile.locator('.dragon-context-menu').count()) === 0)
await mobile.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()
await mobile.waitForTimeout(900)

// 进入子目录后，移动端面包屑应保留当前目录
await mobile.locator('.dragon-m-list-row', { hasText: '相册' }).first().click()
await mobile.waitForSelector('.dragon-photo-card, .dragon-m-list-row')
await mobile.waitForFunction(
  () => decodeURIComponent(location.hash).includes('相册'),
  null,
  { timeout: 15_000 },
)
await mobile.waitForFunction(
  () => document.querySelector('.dragon-crumb.current')?.textContent?.includes('相册'),
  null,
  { timeout: 15_000 },
)
const deepCrumb = await mobile.locator('.dragon-crumb.current').innerText()
check('移动端深层目录面包屑', deepCrumb.includes('相册'), deepCrumb)

// 移动端视图切换（底部导航）
await mobile.locator('.dragon-mobile-nav').getByRole('button', { name: '网格', exact: true }).click()
await mobile.waitForSelector('.dragon-m-grid-card')
check('移动端独立网格', (await mobile.locator('.dragon-m-grid-card').count()) > 0)
check(
  '移动端底部导航 active 状态',
  (await mobile.locator('.dragon-mobile-nav button.active').getAttribute('aria-label')) === '网格',
)

// 移动端网格多选
await mobile.locator('.dragon-pathbar').getByRole('button', { name: '更多', exact: true }).click()
await mobile.getByText('多选', { exact: true }).click()
await mobile.waitForSelector('.dragon-m-grid-check')
check('移动端网格多选复选框', (await mobile.locator('.dragon-m-grid-check').count()) > 0)
await mobile.locator('.dragon-m-grid-card').first().click()
await mobile.waitForSelector('.dragon-selection-bar')
check('移动端网格选中', (await mobile.locator('.dragon-selection-bar').count()) === 1)
await mobile.locator('.dragon-selection-bar').getByRole('button', { name: /取\s*消/ }).click()
await mobile.waitForTimeout(300)

check('移动端无页面异常', mobileErrors.length === 0, mobileErrors.join(' | '))
await mobile.close()

// 嵌入模式
const embedPage = await browser.newPage({ viewport: { width: 1200, height: 520 } })
await embedPage.goto(
  `${base}/files/?token=${encodeURIComponent(token)}#/${encodeURIComponent(demo)}?view=grid&embed=1`,
  { waitUntil: 'domcontentloaded' },
)
await embedPage.waitForSelector('.dragon-file-card', { timeout: 20_000 })
const hidden = await embedPage.locator('.dragon-pathbar').boundingBox()
check('嵌入模式路径条默认隐藏', !hidden || hidden.y < 0, JSON.stringify(hidden))
await embedPage.mouse.move(300, 3)
await embedPage.waitForTimeout(400)
const shown = await embedPage.locator('.dragon-pathbar').boundingBox()
check('嵌入模式悬停顶部显示路径条', Boolean(shown && shown.y >= 0), JSON.stringify(shown))
check('嵌入模式隐藏侧栏', (await embedPage.locator('.dragon-tree').count()) === 0)
await embedPage.close()

await browser.close()
await fetch(`${base}/WEBDAV/${enc(demo)}`, { method: 'DELETE', headers: auth }).catch(() => {})

const failed = checks.filter((item) => !item.ok)
console.log(failed.length ? `FAILED ${failed.length}` : 'LAYOUT INTERACT OK')
if (failed.length) process.exitCode = 1
