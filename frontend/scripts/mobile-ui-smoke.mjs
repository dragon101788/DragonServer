import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const demo = `mobile-ui-smoke-${Date.now()}`
const enc = encodeURIComponent
const pathOf = (...parts) => parts.map(enc).join('/')

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败: ${login.status}`)
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }

async function mkcol(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, { method: 'MKCOL', headers: auth })
  if (!response.ok && response.status !== 405) throw new Error(`MKCOL ${path} -> ${response.status}`)
}

async function put(path, body) {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

async function exists(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, { method: 'HEAD', headers: auth })
  return response.ok
}

await mkcol(enc(demo))
await mkcol(pathOf(demo, 'src'))
await mkcol(pathOf(demo, 'dest'))
await mkcol(pathOf(demo, 'slash'))
await mkcol(pathOf(demo, 'slash', 'a'))
await mkcol(pathOf(demo, 'slash', 'a', 'b'))
await put(pathOf(demo, 'src', 'cut.txt'), 'cut')
await put(pathOf(demo, 'src', 'copy.txt'), 'copy')
await put(pathOf(demo, 'src', 'multi-a.txt'), 'multi-a')
await put(pathOf(demo, 'src', 'multi-b.txt'), 'multi-b')

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})

async function mobilePage(extraInit) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(String(error)))
  // 移动端默认布局是网格；本套用例针对列表视图的剪切/粘贴/多选流程，先固定为列表。
  await page.addInitScript(() => {
    try {
      const raw = localStorage.getItem('dragon.files')
      const parsed = raw ? JSON.parse(raw) : {}
      parsed.state = { ...(parsed.state || {}), mobileViewMode: 'list' }
      parsed.version = parsed.version ?? 0
      localStorage.setItem('dragon.files', JSON.stringify(parsed))
    } catch {
      /* 忽略持久化读取失败 */
    }
  })
  if (extraInit) await page.addInitScript(extraInit)
  return { context, page, errors }
}

async function openSelectMode(page) {
  await page.locator('.dragon-pathbar').getByRole('button', { name: '更多' }).click()
  await page.locator('.dragon-more-row', { hasText: '多选' }).click()
  await page.waitForSelector('.dragon-m-list-row .ant-checkbox-input', { timeout: 10_000 })
}

/** 多选模式下点击行本身即可切换选中（移动端列表 handleClick）。 */
async function selectRow(page, text) {
  await page.locator('.dragon-m-list-row', { hasText: text }).first().click()
  await page.waitForSelector('.dragon-selection-bar', { timeout: 10_000 })
}

/** 等待粘贴/移动进度弹窗关闭，避免返回键误触取消或遮罩拦截点击。 */
async function waitTransferIdle(page) {
  await page.waitForFunction(
    () => {
      const wraps = document.querySelectorAll('.ant-modal-wrap')
      for (const wrap of wraps) {
        if (getComputedStyle(wrap).display === 'none') continue
        if (wrap.querySelector('.dragon-transfer-body')) return false
      }
      return true
    },
    null,
    { timeout: 15_000 },
  )
}

// ---------------------------------------------------------------------------
// 1. 云盘面包屑：第一个「/」可点击回到根目录
// ---------------------------------------------------------------------------
{
  const { context, page, errors } = await mobilePage()
  try {
    await page.goto(
      `${base}/files/?token=${encodeURIComponent(token)}#/${pathOf(demo, 'slash', 'a', 'b')}`,
      { waitUntil: 'domcontentloaded' },
    )
    await page.waitForSelector('.dragon-crumb-root-slash', { timeout: 20_000 })
    const slash = page.locator('.dragon-crumb-root-slash')
    check('云盘子目录显示可点击的第一个 /', (await slash.count()) === 1)
    const tag = await slash.evaluate((el) => el.tagName)
    check('第一个 / 是 button 元素', tag === 'BUTTON', tag)
    await slash.click()
    await page.waitForFunction(
      () =>
        !document.querySelector('.dragon-crumb-root-slash') &&
        document.querySelector('.dragon-crumb-home.current'),
      null,
      { timeout: 15_000 },
    )
    check('点击第一个 / 回到云盘根目录', true)
  } finally {
    check('云盘面包屑测试无页面异常', errors.length === 0, errors.join('; '))
    await context.close()
  }
}

// ---------------------------------------------------------------------------
// 2. 本机存储面包屑：第一个「/」回到 /_device，根图标仍切换来源
// ---------------------------------------------------------------------------
{
  const { context, page, errors } = await mobilePage(() => {
    window.DragonAndroid = {
      getLocalServerUrl: () => `${location.origin}/__device`,
      hasStorageAccess: () => true,
      requestStorageAccess: () => {},
    }
  })
  const raw = (name, path, dir) => ({
    name,
    path,
    dir,
    size: dir ? 0 : 3,
    mtime: Date.now(),
    mime: dir ? '' : 'text/plain',
  })
  await page.route('**/__device/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/roots')) {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ primary: '/storage/emulated/0', volumes: [] }),
      })
      return
    }
    if (url.pathname.endsWith('/list')) {
      const path = url.searchParams.get('path')
      const entries =
        path === '/storage/emulated/0'
          ? [raw('a', '/storage/emulated/0/a', true)]
          : path === '/storage/emulated/0/a'
            ? [raw('b', '/storage/emulated/0/a/b', true)]
            : []
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ entries }),
      })
      return
    }
    if (url.pathname.endsWith('/stat')) {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify(raw('a', '/storage/emulated/0/a', true)),
      })
      return
    }
    await route.fulfill({ status: 404, body: '' })
  })
  try {
    await page.goto(
      `${base}/files/?token=${encodeURIComponent(token)}#/${'_device/a/b'}`,
      { waitUntil: 'domcontentloaded' },
    )
    await page.waitForSelector('.dragon-crumb-root-slash', { timeout: 20_000 })
    const rootIcon = page.locator('.dragon-crumb-home')
    check(
      '安卓本机目录的根图标提示切换位置',
      (await rootIcon.getAttribute('aria-label')) === '本机存储 · 切换位置',
      await rootIcon.getAttribute('aria-label'),
    )
    await page.locator('.dragon-crumb-root-slash').click()
    await page.waitForFunction(
      () =>
        !document.querySelector('.dragon-crumb-root-slash') &&
        document.querySelector('.dragon-crumb-home.current'),
      null,
      { timeout: 15_000 },
    )
    await page.waitForSelector('.dragon-m-grid-card, .dragon-m-list-row', { timeout: 15_000 })
    const atDeviceRoot =
      (await page.locator('.dragon-crumb-home').getAttribute('aria-label')) === '本机存储 · 切换位置' &&
      (await page.locator('.dragon-m-grid-card, .dragon-m-list-row', { hasText: 'a' }).count()) > 0
    check('点击第一个 / 回到本机存储根 /_device', atDeviceRoot)
    await page.locator('.dragon-crumb-home').click()
    await page.waitForSelector('.dragon-source-panel', { timeout: 15_000 })
    check('点击根图标打开来源切换面板', (await page.locator('.dragon-source-panel').count()) === 1)
    await page.locator('.dragon-source-row', { hasText: '云盘' }).first().click()
    await page.waitForFunction(
      () => document.querySelector('.dragon-crumb-home')?.getAttribute('aria-label') === '云盘 · 切换位置',
      null,
      { timeout: 15_000 },
    )
    check('来源切换面板可切换到云盘', true)
  } finally {
    check('本机面包屑测试无页面异常', errors.length === 0, errors.join('; '))
    await context.close()
  }
}

// ---------------------------------------------------------------------------
// 3. 移动端剪切 → 返回 → 右侧绿色小把手/侧滑面板 → 单项/多项粘贴
// ---------------------------------------------------------------------------
{
  const { context, page, errors } = await mobilePage()
  const openClipboardPanel = async () => {
    await page.locator('.dragon-clipboard-handle').click()
    await page.waitForSelector('.dragon-clipboard-panel', { timeout: 10_000 })
    await page.waitForTimeout(350)
  }
  const closeClipboardPanelByBack = async () => {
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForTimeout(400)
  }
  try {
    await page.goto(
      `${base}/files/?token=${encodeURIComponent(token)}#/${pathOf(demo, 'src')}`,
      { waitUntil: 'domcontentloaded' },
    )
    await page.waitForSelector('.dragon-m-list-row', { timeout: 20_000 })
    check('剪贴板为空时不显示把手', (await page.locator('.dragon-clipboard-handle').count()) === 0)

    await openSelectMode(page)
    await selectRow(page, 'cut.txt')
    check(
      '移动端选择栏保持两行自动换行',
      await page.locator('.dragon-selection-bar').evaluate((el) => {
        const style = getComputedStyle(el)
        return style.flexWrap === 'wrap' && style.whiteSpace === 'normal'
      }),
    )
    await page.locator('.dragon-selection-bar').getByRole('button', { name: /剪\s*切/ }).click()
    await page.waitForSelector('.dragon-clipboard-handle', { timeout: 10_000 })
    const handle = page.locator('.dragon-clipboard-handle')
    const handleText = await handle.innerText()
    const handleHasChevron = (await handle.locator('svg').count()) === 1
    check(
      '剪切后出现带「<」和数量的绿色小把手',
      handleHasChevron && handleText.includes('1'),
      handleText,
    )
    const handleBg = await page
      .locator('.dragon-clipboard-handle')
      .evaluate((el) => getComputedStyle(el).backgroundColor)
    check('小把手为绿色', handleBg === 'rgb(22, 163, 74)', handleBg)

    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-selection-bar', { state: 'detached', timeout: 10_000 })
    check(
      '剪切后按返回：选择栏消失、底部导航恢复、绿色把手保留',
      (await page.locator('.dragon-mobile-nav').isVisible()) &&
        (await page.locator('.dragon-clipboard-handle').count()) === 1 &&
        (await page.locator('.dragon-clipboard-bar').count()) === 0,
    )

    await openClipboardPanel()
    const panelText = await page.locator('.dragon-clipboard-panel').innerText()
    check(
      '侧滑面板显示「已剪切 1 项」和单项粘贴按钮',
      panelText.includes('已剪切 1 项') && panelText.includes('粘贴“cut.txt”'),
      panelText.replace(/\s+/g, ' '),
    )
    await closeClipboardPanelByBack()
    check(
      '返回键关闭侧滑面板且不退出当前目录',
      !(await page.locator('.dragon-clipboard-panel').isVisible()) &&
        decodeURIComponent(await page.evaluate(() => window.location.href)).includes('/src'),
    )

    // 再按一次返回：离开 src 到 demo，把手仍在
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-m-list-row:has-text("dest")', { timeout: 15_000 })
    await page.waitForTimeout(300)
    check(
      '返回上级目录后绿色把手仍在',
      (await page.locator('.dragon-clipboard-handle').count()) === 1,
    )
    await page.locator('.dragon-m-list-row', { hasText: 'dest' }).first().click()
    await page.waitForFunction(
      () => decodeURIComponent(window.location.href).includes('/dest'),
      null,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)
    await openClipboardPanel()
    await page
      .locator('.dragon-clipboard-panel-item', { hasText: 'cut.txt' })
      .click()
    await page.waitForSelector('.dragon-clipboard-handle', { state: 'detached', timeout: 15_000 })
    await page.waitForSelector('.dragon-m-list-row:has-text("cut.txt")', { timeout: 15_000 })
    await waitTransferIdle(page)
    check(
      '侧滑面板单项粘贴成功，剪切剪贴板清空、把手消失',
      (await exists(pathOf(demo, 'dest', 'cut.txt'))) &&
        !(await exists(pathOf(demo, 'src', 'cut.txt'))),
    )

    // 多选剪切两项
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-m-list-row:has-text("src")', { timeout: 15_000 })
    await page.waitForTimeout(300)
    await page.locator('.dragon-m-list-row', { hasText: 'src' }).first().click()
    await page.waitForFunction(
      () => decodeURIComponent(window.location.href).includes('/src'),
      null,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)
    await openSelectMode(page)
    await selectRow(page, 'multi-a.txt')
    await selectRow(page, 'multi-b.txt')
    check(
      '多项选中后选择栏显示已选 2 项',
      (await page.locator('.dragon-selection-bar').innerText()).includes('已选 2 项'),
    )
    await page.locator('.dragon-selection-bar').getByRole('button', { name: /剪\s*切/ }).click()
    await page.waitForFunction(
      () =>
        document.querySelector('.dragon-clipboard-handle')?.getAttribute('aria-label')?.includes('2'),
      null,
      { timeout: 10_000 },
    )
    check('多项剪切后把手中数字变为 2', true)
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-selection-bar', { state: 'detached', timeout: 10_000 })
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-m-list-row:has-text("dest")', { timeout: 15_000 })
    await page.waitForTimeout(300)
    await page.locator('.dragon-m-list-row', { hasText: 'dest' }).first().click()
    await page.waitForFunction(
      () => decodeURIComponent(window.location.href).includes('/dest'),
      null,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)

    await openClipboardPanel()
    const multiPanel = await page.locator('.dragon-clipboard-panel').innerText()
    check(
      '多项剪切面板分别显示多个粘贴按钮和全部粘贴',
      multiPanel.includes('粘贴“multi-a.txt”') &&
        multiPanel.includes('粘贴“multi-b.txt”') &&
        multiPanel.includes('全部粘贴（2 项）'),
      multiPanel.replace(/\s+/g, ' '),
    )
    await page
      .locator('.dragon-clipboard-panel-item', { hasText: 'multi-a.txt' })
      .click()
    await page.waitForSelector('.dragon-m-list-row:has-text("multi-a.txt")', { timeout: 15_000 })
    await waitTransferIdle(page)
    await page.waitForFunction(
      () =>
        document.querySelector('.dragon-clipboard-handle')?.getAttribute('aria-label')?.includes('1'),
      null,
      { timeout: 10_000 },
    )
    check(
      '单项粘贴后只移动该项，把手中剩余数量变为 1',
      (await exists(pathOf(demo, 'dest', 'multi-a.txt'))) &&
        !(await exists(pathOf(demo, 'src', 'multi-a.txt'))) &&
        (await exists(pathOf(demo, 'src', 'multi-b.txt'))) &&
        !(await exists(pathOf(demo, 'dest', 'multi-b.txt'))),
    )

    await openClipboardPanel()
    const remainPanel = await page.locator('.dragon-clipboard-panel').innerText()
    check(
      '面板中仅剩未粘贴的 multi-b 项',
      remainPanel.includes('粘贴“multi-b.txt”') &&
        !remainPanel.includes('multi-a.txt') &&
        !remainPanel.includes('全部粘贴'),
      remainPanel.replace(/\s+/g, ' '),
    )
    await page
      .locator('.dragon-clipboard-panel')
      .getByRole('button', { name: '清空剪贴板' })
      .click()
    await page.waitForSelector('.dragon-clipboard-handle', { state: 'detached', timeout: 10_000 })
    check(
      '清空剪贴板后把手消失且剩余源文件未移动',
      await exists(pathOf(demo, 'src', 'multi-b.txt')),
    )

    // 复制：粘贴成功后剪贴板保留，直到手动清空
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-m-list-row:has-text("src")', { timeout: 15_000 })
    await page.waitForTimeout(300)
    await page.locator('.dragon-m-list-row', { hasText: 'src' }).first().click()
    await page.waitForFunction(
      () => decodeURIComponent(window.location.href).includes('/src'),
      null,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)
    await openSelectMode(page)
    await selectRow(page, 'copy.txt')
    await page.locator('.dragon-selection-bar').getByRole('button', { name: /复\s*制/ }).click()
    await page.waitForSelector('.dragon-clipboard-handle', { timeout: 10_000 })
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-selection-bar', { state: 'detached', timeout: 10_000 })
    await page.evaluate(() => window.__dragonHandleBack?.())
    await page.waitForSelector('.dragon-m-list-row:has-text("dest")', { timeout: 15_000 })
    await page.waitForTimeout(300)
    await page.locator('.dragon-m-list-row', { hasText: 'dest' }).first().click()
    await page.waitForFunction(
      () => decodeURIComponent(window.location.href).includes('/dest'),
      null,
      { timeout: 15_000 },
    )
    await page.waitForTimeout(300)
    await openClipboardPanel()
    const copyPanel = await page.locator('.dragon-clipboard-panel').innerText()
    check(
      '复制面板显示「已复制 1 项」和粘贴按钮',
      copyPanel.includes('已复制 1 项') && copyPanel.includes('粘贴“copy.txt”'),
      copyPanel.replace(/\s+/g, ' '),
    )
    await page
      .locator('.dragon-clipboard-panel-item', { hasText: 'copy.txt' })
      .click()
    await page.waitForSelector('.dragon-m-list-row:has-text("copy.txt")', { timeout: 15_000 })
    await waitTransferIdle(page)
    await page.waitForTimeout(300)
    check(
      '复制粘贴成功后把手仍保留数量 1',
      (await page.locator('.dragon-clipboard-handle').getAttribute('aria-label'))?.includes('1') ===
        true && (await exists(pathOf(demo, 'src', 'copy.txt'))),
    )
    await openClipboardPanel()
    await page
      .locator('.dragon-clipboard-panel')
      .getByRole('button', { name: '清空剪贴板' })
      .click()
    await page.waitForSelector('.dragon-clipboard-handle', { state: 'detached', timeout: 10_000 })
    check('复制状态下清空剪贴板后把手消失', true)
  } finally {
    check('剪贴板把手测试无页面异常', errors.length === 0, errors.join('; '))
    await context.close()
  }
}

await browser.close()
await fetch(`${base}/WEBDAV/${enc(demo)}`, { method: 'DELETE', headers: auth }).catch(() => {})
const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) {
  console.error(failed.map((item) => `✗ ${item.name}${item.detail ? ` — ${item.detail}` : ''}`).join('\n'))
  process.exit(1)
}
