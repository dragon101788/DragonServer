/**
 * 第一阶段「目录元数据持久化缓存」端到端测试。
 *
 * 覆盖：缓存写入、重启后先展示缓存并后台校验、外部改动同步、离线兜底与重试、
 * 未缓存目录错误页、写操作（新建/重命名/删除/上传/移动）缓存失效、目录树缓存、
 * 缓存版本/损坏数据兜底、退出登录保留缓存与账号隔离、IndexedDB 不可用降级、
 * 安卓根目录 serverOffline 合成清单不覆盖缓存。
 *
 * 用法：node scripts/dir-cache-smoke.mjs
 */
import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const chromePath =
  process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const guest = { name: process.env.TEST_USER || 'guest', password: process.env.TEST_PASS || 'guest' }
const other = { name: 'phoebe', password: 'phoebe' }

const suffix = String(Date.now())
const short = suffix.slice(-5)
const folderName = `cache-smoke-${short}`
const subName = `sub-${short}`
const leafName = `leaf-${short}`
const uncachedName = `cache-uncached-${short}`
const mvSrcName = `cache-mv-src-${short}`
const mvTargetName = `cache-mv-target-${short}`
const uiNewFolder = `cache-ui-new-${short}`
const uiRenamedFolder = `cache-ui-renamed-${short}`
const uploadName = `cache-upload-${short}.txt`
const uiSrcName = `alpha.txt`
const uiBetaName = `beta.txt`
const externalName = 'external.txt'
const afterRetryName = 'after-retry.txt'

const enc = (path) =>
  path
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/')
const davUrl = (path) => `${base}/WEBDAV/${enc(path)}`

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

async function step(name, fn) {
  try {
    const detail = await fn()
    check(name, true, typeof detail === 'string' ? detail : '')
    return true
  } catch (error) {
    check(name, false, error instanceof Error ? error.message : String(error))
    return false
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function waitUntil(fn, timeout = 6000, interval = 100, label = '') {
  const started = Date.now()
  let last = null
  while (Date.now() - started < timeout) {
    try {
      last = await fn()
      if (last) return last
    } catch (error) {
      last = error
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
  throw new Error(`等待超时${label ? `（${label}）` : ''}：${String(last ?? '')}`)
}

// ---------- 服务端夹具 ----------
const loginResponse = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: guest.name, password: guest.password }),
})
if (!loginResponse.ok) throw new Error(`登录失败：HTTP ${loginResponse.status}`)
const { access_token: token } = await loginResponse.json()

async function dav(method, path, body, extraHeaders = {}) {
  const res = await fetch(davUrl(path), {
    method,
    headers: { Authorization: `Bearer ${token}`, ...extraHeaders },
    body,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`DAV ${method} ${path} -> HTTP ${res.status} ${text}`)
  }
  return res
}
const mkcol = (path) => dav('MKCOL', path)
const putText = (path, text) =>
  dav('PUT', path, text, { 'Content-Type': 'text/plain; charset=utf-8' })
async function removeDav(path) {
  const res = await fetch(davUrl(path), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok && res.status !== 404) {
    throw new Error(`DAV DELETE ${path} -> HTTP ${res.status}`)
  }
}

const folderPath = `/${folderName}`
const subPath = `${folderPath}/${subName}`
const leafPath = `${subPath}/${leafName}`

await mkcol(folderPath)
await putText(`${folderPath}/${uiSrcName}`, 'alpha content')
await putText(`${folderPath}/${uiBetaName}`, 'beta content')
await mkcol(subPath)
await putText(`${subPath}/deep.txt`, 'deep content')
await mkcol(leafPath)

// ---------- 页面辅助 ----------
const browser = await chromium.launch({ headless: true, executablePath: chromePath })
const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

const cacheKey = (user, path) => `dir|1|${base}|${user}|${path}`

async function cacheSnapshot(target) {
  return target.evaluate(
    () =>
      new Promise((resolve) => {
        let request
        try {
          request = indexedDB.open('dragon-cache')
        } catch {
          resolve({ keys: [], records: [] })
          return
        }
        request.onerror = () => resolve({ keys: [], records: [] })
        request.onsuccess = () => {
          const db = request.result
          if (!db.objectStoreNames.contains('dir-listings')) {
            resolve({ keys: [], records: [] })
            return
          }
          const tx = db.transaction('dir-listings', 'readonly')
          const store = tx.objectStore('dir-listings')
          const keysReq = store.getAllKeys()
          const valsReq = store.getAll()
          tx.oncomplete = () =>
            resolve({ keys: keysReq.result.map(String), records: valsReq.result })
          tx.onerror = () => resolve({ keys: [], records: [] })
        }
      }),
  )
}

async function getRecord(target, user, path) {
  const snap = await cacheSnapshot(target)
  const key = cacheKey(user, path)
  const index = snap.keys.indexOf(key)
  return index >= 0 ? { key, record: snap.records[index] } : null
}

async function waitForNames(target, user, path, names, present = true, timeout = 8000) {
  const wanted = Array.isArray(names) ? names : [names]
  return waitUntil(
    async () => {
      const hit = await getRecord(target, user, path)
      if (!hit?.record || !Array.isArray(hit.record.entries)) return false
      const have = hit.record.entries.map((entry) => entry.name)
      const matched = wanted.every((name) => have.includes(name) === present)
      return matched ? have : false
    },
    timeout,
    120,
    `${path} ${present ? '包含' : '不包含'} ${wanted.join(',')}`,
  )
}

async function writeRawRecord(target, key, value) {
  await target.evaluate(
    ({ key, value }) =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open('dragon-cache')
        request.onerror = () => reject(new Error('打开缓存失败'))
        request.onsuccess = () => {
          const db = request.result
          const tx = db.transaction('dir-listings', 'readwrite')
          tx.objectStore('dir-listings').put(value, key)
          tx.oncomplete = () => resolve(true)
          tx.onerror = () => reject(new Error('写入缓存失败'))
        }
      }),
    { key, value },
  )
}

// 网络控制：prodfind 可放行 / 挂起 / 中断
function createNetwork() {
  return {
    mode: 'pass',
    pending: [],
    requests: [],
    release() {
      for (const resolve of this.pending.splice(0)) resolve()
    },
  }
}
async function attachNetwork(ctx, net) {
  await ctx.route('**/WEBDAV/**', async (route) => {
    const request = route.request()
    if (request.method() !== 'PROPFIND') {
      try {
        await route.continue()
      } catch {
        /* page closed */
      }
      return
    }
    const url = new URL(request.url())
    net.requests.push({
      path: decodeURIComponent(url.pathname.replace(/^\/WEBDAV/, '')),
      depth: request.headers()['depth'],
      at: Date.now(),
    })
    try {
      if (net.mode === 'abort') {
        await route.abort('failed')
        return
      }
      if (net.mode === 'hold') {
        await new Promise((resolve) => net.pending.push(resolve))
        if (net.mode === 'abort') {
          await route.abort('failed')
          return
        }
        await route.continue()
        return
      }
      await route.continue()
    } catch {
      /* page closed / route disposed */
    }
  })
}
const net = createNetwork()
await attachNetwork(context, net)

const row = (target, text) => target.locator('.dragon-list-row', { hasText: text }).first()
const rowExists = async (target, text) =>
  (await target.locator('.dragon-list-row', { hasText: text }).count()) > 0
const offlineBanner = (target) =>
  target.locator('.dragon-offline-banner', { hasText: '离线，显示上次缓存的内容' })
const offlineBannerShown = async (target) => offlineBanner(target).isVisible().catch(() => false)

async function loginForm(target, user, readySelector = '.dragon-list-row') {
  await target.waitForSelector('input[autocomplete="username"]', { timeout: 20_000 })
  await target.locator('input[autocomplete="username"]').fill(user.name)
  await target.locator('input[autocomplete="current-password"]').fill(user.password)
  await target.getByRole('button', { name: /登\s*录/ }).click()
  await target.waitForSelector(readySelector, { timeout: 20_000 })
}

async function openMore(target) {
  await target.getByRole('button', { name: '更多', exact: true }).click()
  await target.waitForSelector('.ant-dropdown:visible')
}
const menuItem = (target, text) =>
  target.locator('.ant-dropdown:visible').getByText(text, { exact: true }).last()

async function createFolderUI(target, name) {
  await openMore(target)
  await menuItem(target, '新建文件夹').click()
  await target.getByPlaceholder('文件夹名称').fill(name)
  await target.locator('.ant-modal-footer').getByRole('button', { name: /创\s*建/ }).click()
  await target
    .locator('.ant-modal-wrap')
    .waitFor({ state: 'hidden', timeout: 8000 })
    .catch(() => {})
  await row(target, name).waitFor({ timeout: 15_000 })
  await target.waitForTimeout(250)
}

async function renameUI(target, oldName, newName) {
  await row(target, oldName).getByRole('button', { name: '更多操作' }).click()
  await menuItem(target, '重命名').click()
  await target.getByPlaceholder('新名称').fill(newName)
  await target.locator('.ant-modal-footer').getByRole('button', { name: /保\s*存/ }).click()
  await row(target, newName).waitFor({ timeout: 15_000 })
  await row(target, oldName).waitFor({ state: 'detached', timeout: 8000 })
}

async function deleteUI(target, name) {
  const targetRow = row(target, name)
  await targetRow.getByRole('button', { name: '更多操作' }).click()
  await menuItem(target, '删除').click()
  await target.locator('.ant-modal-confirm-btns').getByRole('button', { name: /删\s*除/ }).click()
  await targetRow.waitFor({ state: 'detached', timeout: 15_000 })
}

async function gotoHash(target, path) {
  await target.evaluate((value) => {
    window.location.hash = value
  }, `#/${enc(path)}`)
}

let folderUrl = ''
const tempDir = mkdtempSync(join(tmpdir(), 'dragon-cache-test-'))

try {
  // ========== 1. 首次加载写入缓存 ==========
  await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await loginForm(page, guest)
  await row(page, folderName).waitFor({ timeout: 20_000 })
  await waitForNames(page, guest.name, '/', [folderName])
  await step('首次登录根目录写入缓存（v=1，含当前测试目录）', async () => {
    const hit = await getRecord(page, guest.name, '/')
    assert(hit, '没有找到根目录缓存记录')
    assert(hit.record.v === 1, `缓存版本应为 1，实际 ${hit.record.v}`)
    assert(Array.isArray(hit.record.entries), '缓存 entries 不是数组')
    assert(hit.record.entries.some((e) => e.name === folderName), '缓存缺少测试目录')
    return `${hit.record.entries.length} 项`
  })

  await row(page, folderName).locator('.dragon-file-name').click()
  await row(page, uiSrcName).waitFor({ timeout: 15_000 })
  folderUrl = page.url()
  await step('打开子目录写入缓存（文件 + 子目录）', async () => {
    const names = await waitForNames(page, guest.name, folderPath, [
      uiSrcName,
      uiBetaName,
      subName,
    ])
    return names.join(', ')
  })

  await row(page, subName).locator('.dragon-file-name').click()
  await row(page, 'deep.txt').waitFor({ timeout: 15_000 })
  await step('打开二级目录写入缓存', async () => {
    const names = await waitForNames(page, guest.name, subPath, ['deep.txt', leafName])
    return names.join(', ')
  })

  await gotoHash(page, folderPath)
  await row(page, uiSrcName).waitFor({ timeout: 15_000 })

  // ========== 2. 重启后先展示缓存、后台请求挂起时也能渲染 ==========
  await step('重启（刷新）后：网络挂起时立即展示缓存列表', async () => {
    await waitForNames(page, guest.name, folderPath, [uiSrcName, uiBetaName])
    const before = net.requests.length
    net.mode = 'hold'
    const startedAt = Date.now()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 3000 })
    await row(page, uiBetaName).waitFor({ timeout: 3000 })
    const elapsed = Date.now() - startedAt
    assert(net.pending.length > 0 || net.requests.length > before, '没有正在进行的后台 PROPFIND')
    assert((await page.locator('.dragon-state-loading').count()) === 0, '展示缓存时仍显示骨架屏')
    assert(!(await offlineBannerShown(page)), '校验进行中不应显示离线提示条')
    net.mode = 'pass'
    const responsePromise = page.waitForResponse(
      (response) => response.request().method() === 'PROPFIND',
      { timeout: 8000 },
    )
    net.release()
    await responsePromise
    await page.waitForTimeout(400)
    assert(await rowExists(page, uiSrcName), '后台校验后列表丢失')
    assert(!(await offlineBannerShown(page)), '后台校验成功后仍显示离线提示条')
    return `缓存渲染耗时 ${elapsed}ms`
  })

  // ========== 3. 后台校验同步外部改动 ==========
  await putText(`${folderPath}/${externalName}`, 'created by another device')
  await step('后台校验能发现其它设备的改动并刷新缓存', async () => {
    const beforeRecord = await getRecord(page, guest.name, folderPath)
    assert(
      !beforeRecord?.record?.entries?.some((e) => e.name === externalName),
      '缓存里不应提前出现外部改动文件',
    )
    net.mode = 'hold'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 3000 })
    await page.waitForTimeout(150)
    assert(!(await rowExists(page, externalName)), '挂起期间不应凭空出现新文件')
    assert(!(await offlineBannerShown(page)), '后台校验挂起时不应显示离线提示条')
    net.mode = 'pass'
    const responsePromise = page.waitForResponse(
      (response) => response.request().method() === 'PROPFIND',
      { timeout: 8000 },
    )
    net.release()
    await responsePromise
    await row(page, externalName).waitFor({ timeout: 8000 })
    assert(!(await offlineBannerShown(page)), '校验成功不应显示离线提示条')
    await waitForNames(page, guest.name, folderPath, [externalName])
    return '外部新文件已展示并写入缓存'
  })

  // ========== 4. 离线兜底与重试 ==========
  await step('断网/服务不可达：展示缓存并提示离线，缓存未被破坏', async () => {
    net.mode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 3000 })
    await offlineBanner(page).waitFor({ state: 'visible', timeout: 8000 })
    assert(await rowExists(page, externalName), '离线时应展示缓存的全部条目')
    const hit = await getRecord(page, guest.name, folderPath)
    assert(
      hit?.record?.entries?.some((e) => e.name === externalName),
      '离线校验失败后缓存记录被破坏',
    )
    return '缓存列表 + 离线提示条'
  })

  await step('离线提示条点击重试：恢复后刷新列表并自动消失', async () => {
    await putText(`${folderPath}/${afterRetryName}`, 'after retry')
    net.mode = 'pass'
    await offlineBanner(page).getByRole('button', { name: '重试' }).click()
    await row(page, afterRetryName).waitFor({ timeout: 10_000 })
    await waitUntil(async () => !(await offlineBannerShown(page)), 5000, 100, '离线提示条消失')
    await waitForNames(page, guest.name, folderPath, [afterRetryName])
    return '重试后列表更新、提示消失'
  })

  // ========== 5. 未缓存目录离线 → 错误页 ==========
  await mkcol(`/${uncachedName}`)
  await step('未缓存目录离线：显示加载失败错误页，不伪造缓存', async () => {
    net.mode = 'abort'
    await gotoHash(page, `/${uncachedName}`)
    await page.getByText('目录加载失败').waitFor({ timeout: 10_000 })
    assert(!(await rowExists(page, uiSrcName)), '未缓存目录离线时不应出现旧目录内容')
    const hit = await getRecord(page, guest.name, `/${uncachedName}`)
    assert(hit === null, '失败目录不应写入缓存')
    return '错误页 + 重试按钮'
  })

  await step('未缓存目录恢复后重试：正常加载并写入缓存', async () => {
    net.mode = 'pass'
    await page.locator('.dragon-state').getByRole('button', { name: /重\s*试/ }).click()
    await page.getByText('这个文件夹是空的').waitFor({ timeout: 10_000 })
    const hit = await waitUntil(
      async () => {
        const record = await getRecord(page, guest.name, `/${uncachedName}`)
        return record?.record?.entries?.length === 0 ? record : false
      },
      5000,
      120,
      '空目录缓存写入',
    )
    assert(hit, '空目录缓存未写入')
    return '空目录缓存已写入'
  })

  await gotoHash(page, folderPath)
  await row(page, uiSrcName).waitFor({ timeout: 15_000 })

  // ========== 6. 写操作失效缓存 ==========
  await step('UI 新建文件夹：父目录缓存刷新，离线重载可见新文件夹', async () => {
    await createFolderUI(page, uiNewFolder)
    await waitForNames(page, guest.name, folderPath, [uiNewFolder])
    net.mode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiNewFolder).waitFor({ timeout: 3000 })
    await offlineBanner(page).waitFor({ state: 'visible', timeout: 8000 })
    assert(await rowExists(page, externalName), '离线列表应包含之前缓存文件')
    net.mode = 'pass'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiNewFolder).waitFor({ timeout: 10_000 })
    return '新建后缓存与离线回退均为最新'
  })

  await step('UI 重命名：缓存更新，旧名称不残留', async () => {
    await renameUI(page, uiNewFolder, uiRenamedFolder)
    await waitForNames(page, guest.name, folderPath, [uiRenamedFolder])
    await waitForNames(page, guest.name, folderPath, [uiNewFolder], false)
    net.mode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiRenamedFolder).waitFor({ timeout: 3000 })
    assert(!(await rowExists(page, uiNewFolder)), '离线缓存里回退出了旧名称')
    net.mode = 'pass'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiRenamedFolder).waitFor({ timeout: 10_000 })
    return '重命名后旧名已清除'
  })

  await step('UI 删除文件夹：缓存移除且离线重载不复活', async () => {
    await deleteUI(page, uiRenamedFolder)
    await waitForNames(page, guest.name, folderPath, [uiRenamedFolder], false)
    net.mode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 3000 })
    assert(!(await rowExists(page, uiRenamedFolder)), '已删除文件夹在离线缓存中复活')
    net.mode = 'pass'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 10_000 })
    return '删除后缓存已清理'
  })

  await step('UI 上传文件：父目录缓存刷新为最新', async () => {
    const uploadPath = join(tempDir, uploadName)
    writeFileSync(uploadPath, 'uploaded via ui', 'utf8')
    await page.locator('input[type=file]').nth(0).setInputFiles(uploadPath)
    await row(page, uploadName).waitFor({ timeout: 30_000 })
    await waitForNames(page, guest.name, folderPath, [uploadName])
    return '上传后缓存包含新文件'
  })

  await step('UI 删除上传文件：缓存移除且离线重载不复活', async () => {
    await deleteUI(page, uploadName)
    await waitForNames(page, guest.name, folderPath, [uploadName], false)
    net.mode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 3000 })
    assert(!(await rowExists(page, uploadName)), '已删除上传文件在离线缓存中复活')
    net.mode = 'pass'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 10_000 })
    return '删除上传文件后缓存已清理'
  })

  await step('UI 文本编辑保存：父目录缓存刷新（大小/修改时间更新）', async () => {
    const editName = `cache-edit-${short}.txt`
    await putText(`${folderPath}/${editName}`, 'old')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, editName).waitFor({ timeout: 15_000 })
    await row(page, editName).getByRole('button', { name: '更多操作' }).click()
    await menuItem(page, '编辑').click()
    const editor = page.locator('.dragon-text-editor')
    await editor.waitFor({ timeout: 15_000 })
    const content = editor.locator('.cm-content')
    await content.waitFor({ timeout: 10_000 })
    const nextText = 'edited by cache smoke test with longer content 1234567890'
    await content.click()
    await page.keyboard.press('Control+A')
    await page.keyboard.type(nextText)
    await editor.getByRole('button', { name: /保\s*存/ }).click()
    await editor.locator('.dragon-text-editor-dirty').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
    await page.waitForTimeout(500)
    await editor.getByRole('button', { name: '关闭' }).click()
    await editor.waitFor({ state: 'detached', timeout: 8000 })
    await waitUntil(
      async () => {
        const hit = await getRecord(page, guest.name, folderPath)
        const entry = hit?.record?.entries?.find((item) => item.name === editName)
        return entry && entry.size === nextText.length
      },
      8000,
      150,
      '编辑保存后目录缓存大小更新',
    )
    return '保存后缓存条目已刷新'
  })

  await step('UI 移动目录：整树缓存失效，旧路径缓存不再保留', async () => {
    await mkcol(`/${mvSrcName}`)
    await putText(`/${mvSrcName}/inside.txt`, 'move me')
    await mkcol(`/${mvTargetName}`)
    await gotoHash(page, `/${mvSrcName}`)
    await row(page, 'inside.txt').waitFor({ timeout: 10_000 })
    await waitForNames(page, guest.name, `/${mvSrcName}`, ['inside.txt'])

    await gotoHash(page, '/')
    await row(page, mvSrcName).waitFor({ timeout: 10_000 })
    await row(page, mvTargetName).waitFor({ timeout: 10_000 })

    await row(page, mvSrcName).getByRole('button', { name: '更多操作' }).click()
    await menuItem(page, '移动到…').click()
    await page.getByRole('dialog', { name: /移动「/ }).getByText(mvTargetName, { exact: true }).click()
    await page.getByRole('button', { name: '移动到这里' }).click()
    await row(page, mvSrcName).waitFor({ state: 'detached', timeout: 15_000 })

    await waitUntil(async () => (await getRecord(page, guest.name, `/${mvSrcName}`)) === null, 5000, 120, '旧路径缓存清除')

    await gotoHash(page, `/${mvTargetName}`)
    await row(page, mvSrcName).waitFor({ timeout: 10_000 })
    await waitForNames(page, guest.name, `/${mvTargetName}`, [mvSrcName])
    return '旧路径缓存已清空，新路径可正常加载'
  })

  // ========== 7. 缓存版本 / 损坏数据兜底 ==========
  await gotoHash(page, folderPath)
  await row(page, uiSrcName).waitFor({ timeout: 15_000 })
  await waitForNames(page, guest.name, folderPath, [uiSrcName])

  await step('缓存版本号不匹配：忽略旧版本数据并重新校验覆盖', async () => {
    const key = cacheKey(guest.name, folderPath)
    await writeRawRecord(page, key, {
      v: 999,
      cachedAt: Date.now(),
      self: null,
      quota: null,
      entries: [
        {
          path: `${folderPath}/ghost.txt`,
          name: 'ghost.txt',
          type: 'file',
          readonly: false,
          contentType: 'text/plain',
          size: 1,
          created: '',
          modified: '',
          limits: [],
        },
      ],
    })
    net.mode = 'hold'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(500)
    assert(!(await rowExists(page, 'ghost.txt')), '版本不匹配的缓存记录仍被渲染')
    net.mode = 'pass'
    net.release()
    await row(page, uiSrcName).waitFor({ timeout: 8000 })
    assert(!(await rowExists(page, 'ghost.txt')), '校验后仍显示幽灵条目')
    await waitUntil(
      async () => {
        const hit = await getRecord(page, guest.name, folderPath)
        return hit?.record?.v === 1 && hit.record.entries.some((e) => e.name === uiSrcName)
      },
      6000,
      120,
      '缓存被新版本覆盖',
    )
    return '旧版本记录被忽略并覆盖'
  })

  await step('缓存记录损坏（entries 非数组）：不崩溃，重新校验后恢复', async () => {
    const key = cacheKey(guest.name, folderPath)
    await writeRawRecord(page, key, { v: 1, cachedAt: Date.now(), entries: 'corrupt', self: null, quota: null })
    net.mode = 'hold'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(400)
    net.mode = 'pass'
    net.release()
    await row(page, uiSrcName).waitFor({ timeout: 8000 })
    await waitUntil(
      async () => {
        const hit = await getRecord(page, guest.name, folderPath)
        return hit?.record?.v === 1 && Array.isArray(hit.record.entries)
      },
      6000,
      120,
      '损坏缓存被修复',
    )
    return '损坏记录被忽略并修复'
  })

  // ========== 8. 目录树复用缓存 ==========
  await step('目录树节点：重启后网络挂起时由缓存渲染子目录', async () => {
    await page.goto(
      `${base}/file/#/${enc(folderPath)}/${enc(subName)}`,
      { waitUntil: 'domcontentloaded' },
    )
    await page.waitForSelector('.dragon-tree', { timeout: 15_000 })
    await page.locator('.dragon-tree-label', { hasText: leafName }).waitFor({ timeout: 10_000 })
    await page.locator('.dragon-tree-label', { hasText: subName }).first().waitFor({ timeout: 10_000 })
    await waitForNames(page, guest.name, subPath, [leafName, 'deep.txt'])

    net.mode = 'hold'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.dragon-tree-label', { hasText: leafName }).waitFor({ timeout: 3000 })
    assert(net.pending.length > 0 || net.requests.length > 0, '目录树应有后台校验请求')
    net.mode = 'pass'
    net.release()
    await page.waitForTimeout(500)
    assert(
      (await page.locator('.dragon-tree-label', { hasText: leafName }).count()) > 0,
      '目录树后台校验后子节点丢失',
    )
    return '目录树缓存渲染正常'
  })

  await step('目录树离线：缓存子节点保留并提示离线', async () => {
    net.mode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.locator('.dragon-tree-label', { hasText: leafName }).waitFor({ timeout: 3000 })
    await offlineBanner(page).waitFor({ state: 'visible', timeout: 8000 })
    assert(
      (await page.locator('.dragon-tree-label', { hasText: subName }).count()) > 0,
      '离线时目录树祖先节点丢失',
    )
    net.mode = 'pass'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.dragon-tree', { timeout: 10_000 })
    await page.locator('.dragon-tree-label', { hasText: leafName }).waitFor({ timeout: 8000 })
    return '离线目录树缓存可用'
  })

  // ========== 9. 退出登录保留缓存 + 账号隔离 ==========
  await step('退出登录保留本地目录缓存', async () => {
    // 回到列表视图再通过「更多 → 退出登录」退出
    await page.goto(folderUrl, { waitUntil: 'domcontentloaded' })
    await row(page, uiSrcName).waitFor({ timeout: 15_000 })
    const before = (await cacheSnapshot(page)).keys.filter((key) => key.startsWith('dir|'))
    await openMore(page)
    await menuItem(page, '退出登录').click()
    await page.waitForSelector('input[autocomplete="username"]', { timeout: 10_000 })
    await page.waitForTimeout(500)
    const after = (await cacheSnapshot(page)).keys.filter((key) => key.startsWith('dir|'))
    assert(after.length >= before.length && before.length > 0,
      `退出登录后目录缓存被清空：${before.length} → ${after.length}`)
    return 'IndexedDB 目录缓存保留'
  })

  await step('切换账号后缓存按用户隔离，不展示上一账号数据', async () => {
    await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
    await loginForm(page, other, '.dragon-list-row')
    await waitUntil(
      async () => {
        const snap = await cacheSnapshot(page)
        return snap.keys.some((key) => key.startsWith('dir|') && key.includes(`|${other.name}|`))
      },
      8000,
      120,
      '新账号缓存写入',
    )
    const snap = await cacheSnapshot(page)
    const otherKeys = snap.keys.filter(
      (key) => key.startsWith('dir|') && key.includes(`|${other.name}|`),
    )
    assert(otherKeys.length > 0, '新账号应写入自己作用域的目录缓存')
    const body = await page.locator('body').innerText()
    assert(!body.includes(folderName), '新账号页面出现了上一账号的目录名')
    return `${otherKeys.length} 条缓存为 ${other.name}，上一账号缓存保留但未展示`
  })

  // ========== 10. IndexedDB 不可用降级 ==========
  await step('IndexedDB open 抛错：应用正常加载目录不报错', async () => {
    const fallbackContext = await browser.newContext({ viewport: { width: 1440, height: 950 } })
    await fallbackContext.addInitScript(() => {
      try {
        IDBFactory.prototype.open = function blockedOpen() {
          throw new Error('indexedDB blocked for test')
        }
      } catch {
        /* ignore */
      }
    })
    const fallbackPage = await fallbackContext.newPage()
    const errors = []
    fallbackPage.on('pageerror', (error) => errors.push(String(error)))
    try {
      await fallbackPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
        waitUntil: 'domcontentloaded',
      })
      await row(fallbackPage, folderName).waitFor({ timeout: 15_000 })
      await row(fallbackPage, folderName).locator('.dragon-file-name').click()
      await row(fallbackPage, uiSrcName).waitFor({ timeout: 15_000 })
      assert(errors.length === 0, `出现页面异常：${errors.join('; ')}`)
      assert(!(await offlineBannerShown(fallbackPage)), '降级模式下不应出现离线提示')
      return '无缓存也能正常浏览'
    } finally {
      await fallbackContext.close()
    }
  })

  await step('window.indexedDB 为 undefined：应用正常加载目录不报错', async () => {
    const fallbackContext = await browser.newContext({ viewport: { width: 1440, height: 950 } })
    await fallbackContext.addInitScript(() => {
      try {
        Object.defineProperty(window, 'indexedDB', { configurable: true, value: undefined })
      } catch {
        /* ignore */
      }
    })
    const fallbackPage = await fallbackContext.newPage()
    const errors = []
    fallbackPage.on('pageerror', (error) => errors.push(String(error)))
    try {
      await fallbackPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
        waitUntil: 'domcontentloaded',
      })
      await row(fallbackPage, folderName).waitFor({ timeout: 15_000 })
      await row(fallbackPage, folderName).locator('.dragon-file-name').click()
      await row(fallbackPage, uiBetaName).waitFor({ timeout: 15_000 })
      assert(errors.length === 0, `出现页面异常：${errors.join('; ')}`)
      return '无 IndexedDB 也能正常浏览'
    } finally {
      await fallbackContext.close()
    }
  })

  // ========== 11. 安卓根目录 serverOffline 行为 ==========
  await step('安卓根目录离线兜底：合成清单不写入缓存', async () => {
    const androidContext = await browser.newContext({ viewport: { width: 1440, height: 950 } })
    await androidContext.addInitScript(() => {
      window.DragonAndroid = {
        getLocalServerUrl: () => '',
        getStatusBarHeight: () => 0,
        syncAuthToken: () => {},
        clearAuthToken: () => {},
      }
    })
    const androidNet = createNetwork()
    androidNet.mode = 'abort'
    await attachNetwork(androidContext, androidNet)
    const androidPage = await androidContext.newPage()
    const errors = []
    androidPage.on('pageerror', (error) => errors.push(String(error)))
    try {
      await androidPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
        waitUntil: 'domcontentloaded',
      })
      await row(androidPage, '本机存储').waitFor({ timeout: 15_000 })
      await androidPage
        .locator('.dragon-offline-banner', { hasText: '云盘暂时不可用' })
        .waitFor({ state: 'visible', timeout: 8000 })
      await androidPage.waitForTimeout(300)
      const offlineRecord = await getRecord(androidPage, guest.name, '/')
      assert(offlineRecord === null, 'serverOffline 合成清单不应写入缓存')

      // 恢复网络，重试加载真实根目录并写入缓存
      androidNet.mode = 'pass'
      await androidPage
        .locator('.dragon-offline-banner', { hasText: '云盘暂时不可用' })
        .getByRole('button', { name: '重试' })
        .click()
      await row(androidPage, folderName).waitFor({ timeout: 15_000 })
      await waitForNames(androidPage, guest.name, '/', [folderName, '本机存储'])

      // 再次断网重载：应展示缓存（含测试目录），而不是只剩「本机存储」
      androidNet.mode = 'abort'
      await androidPage.reload({ waitUntil: 'domcontentloaded' })
      await row(androidPage, folderName).waitFor({ timeout: 3000 })
      await row(androidPage, '本机存储').waitFor({ timeout: 3000 })
      await offlineBanner(androidPage).waitFor({ state: 'visible', timeout: 8000 })
      const noSyntheticBanner = !(await androidPage
        .locator('.dragon-offline-banner', { hasText: '云盘暂时不可用' })
        .isVisible()
        .catch(() => false))
      assert(noSyntheticBanner, '有缓存时不应显示合成清单的离线横幅')
      const cachedAfter = await getRecord(androidPage, guest.name, '/')
      assert(
        cachedAfter?.record?.entries?.some((e) => e.name === folderName),
        '离线重载后根目录缓存被合成清单覆盖',
      )
      assert(errors.length === 0, `出现页面异常：${errors.join('; ')}`)
      return '合成清单不写缓存，断网时优先展示缓存'
    } finally {
      androidNet.mode = 'pass'
      androidNet.release()
      await androidContext.close()
    }
  })

  check('整个过程无页面异常', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  net.mode = 'pass'
  net.release()
  // 清理测试目录（递归删除）
  for (const path of [
    `/${folderName}`,
    `/${uncachedName}`,
    `/${mvTargetName}`,
    `/${mvSrcName}`,
  ]) {
    try {
      await removeDav(path)
    } catch (error) {
      console.error('清理失败', path, error instanceof Error ? error.message : error)
    }
  }
  await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exit(1)
