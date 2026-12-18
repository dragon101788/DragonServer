/**
 * 第二阶段「缩略图本地缓存 + 缓存设置」端到端测试。
 *
 * 覆盖：缩略图写入 IndexedDB（文件/文件夹/照片墙/封面）、断网命中缓存秒开、
 * 文件更新后版本号换键并重新下载、缓存设置面板（占用统计、容量上限、开关、清空）、
 * 关闭缓存后清空并回退网络直连、重新开启恢复缓存、LRU 上限淘汰、
 * 设置持久化、退出登录保留缓存、账号隔离、IndexedDB 不可用降级。
 *
 * 用法：node scripts/thumb-cache-smoke.mjs
 */
import { deflateSync } from 'node:zlib'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const chromePath =
  process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const guest = { name: process.env.TEST_USER || 'guest', password: process.env.TEST_PASS || 'guest' }
const other = { name: 'phoebe', password: 'phoebe' }

const suffix = String(Date.now())
const short = suffix.slice(-5)
const folderName = `thumb-cache-${short}`
const folderPath = `/${folderName}`
const albumName = 'album'
const albumPath = `${folderPath}/${albumName}`
const imgA = 'alpha.png'
const imgB = 'beta.png'
const imgC = 'gamma.png'
const imgD = 'cover.png'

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
    await sleep(interval)
  }
  throw new Error(`等待超时${label ? `（${label}）` : ''}：${String(last ?? '')}`)
}

// ---------- 生成测试用 PNG ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type, 'ascii')
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const crcBuffer = Buffer.alloc(4)
  crcBuffer.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0)
  return Buffer.concat([length, typeBuffer, data, crcBuffer])
}

function makePng(width, height, rgb) {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y += 1) {
    const row = y * stride
    raw[row] = 0
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3
      raw[offset] = Math.round(rgb[0] * (x / width))
      raw[offset + 1] = Math.round(rgb[1] * (y / height))
      raw[offset + 2] = rgb[2]
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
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
const putPng = (path, buffer) =>
  dav('PUT', path, buffer, { 'Content-Type': 'image/png' })
async function removeDav(path) {
  const res = await fetch(davUrl(path), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok && res.status !== 404) {
    throw new Error(`DAV DELETE ${path} -> HTTP ${res.status}`)
  }
}

await mkcol(folderPath)
await putPng(`${folderPath}/${imgA}`, makePng(240, 180, [255, 80, 80]))
await putPng(`${folderPath}/${imgB}`, makePng(220, 200, [80, 220, 120]))
await putPng(`${folderPath}/${imgC}`, makePng(260, 160, [80, 140, 255]))
await mkcol(albumPath)
await putPng(`${albumPath}/${imgD}`, makePng(200, 200, [255, 200, 60]))

// ---------- 页面辅助 ----------
const browser = await chromium.launch({ headless: true, executablePath: chromePath })
const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

const row = (target, text) => target.locator('.dragon-list-row', { hasText: text }).first()
const prefKey = 'dragon.cache.preferences.v1'

async function loginForm(target, user, readySelector = '.dragon-list-row') {
  await target.waitForSelector('input[autocomplete="username"]', { timeout: 20_000 })
  await target.locator('input[autocomplete="username"]').fill(user.name)
  await target.locator('input[autocomplete="current-password"]').fill(user.password)
  await target.getByRole('button', { name: /登\s*录/ }).click()
  await target.waitForSelector(readySelector, { timeout: 20_000 })
}

async function gotoHash(target, path) {
  await target.evaluate((value) => {
    window.location.hash = value
  }, `#/${enc(path)}`)
}

async function readPrefs(target) {
  return target.evaluate((key) => {
    try {
      const raw = window.localStorage.getItem(key)
      return raw ? JSON.parse(raw) : null
    } catch {
      return null
    }
  }, prefKey)
}

async function contentSnapshot(target) {
  return target.evaluate(
    () =>
      new Promise((resolve) => {
        const empty = { cacheKeys: [], meta: {}, metaKeys: [], blobs: {}, dirKeys: [] }
        let request
        try {
          request = indexedDB.open('dragon-cache')
        } catch {
          resolve(empty)
          return
        }
        request.onerror = () => resolve(empty)
        request.onsuccess = () => {
          const db = request.result
          const names = Array.from(db.objectStoreNames)
          if (!names.includes('content-cache') || !names.includes('content-meta')) {
            resolve(empty)
            return
          }
          const stores = ['content-cache', 'content-meta']
          if (names.includes('dir-listings')) stores.push('dir-listings')
          const tx = db.transaction(stores, 'readonly')
          const keysReq = tx.objectStore('content-cache').getAllKeys()
          const blobsReq = tx.objectStore('content-cache').getAll()
          const metaKeysReq = tx.objectStore('content-meta').getAllKeys()
          const metasReq = tx.objectStore('content-meta').getAll()
          const dirKeysReq = names.includes('dir-listings')
            ? tx.objectStore('dir-listings').getAllKeys()
            : null
          tx.oncomplete = () => {
            const meta = {}
            metaKeysReq.result.forEach((key, index) => {
              meta[String(key)] = metasReq.result[index]
            })
            const blobs = {}
            keysReq.result.forEach((key, index) => {
              const blob = blobsReq.result[index]
              blobs[String(key)] =
                blob instanceof Blob ? { size: blob.size, type: blob.type } : null
            })
            resolve({
              cacheKeys: keysReq.result.map(String),
              meta,
              metaKeys: metaKeysReq.result.map(String),
              blobs,
              dirKeys: dirKeysReq ? dirKeysReq.result.map(String) : [],
            })
          }
          tx.onerror = () => resolve(empty)
        }
      }),
  )
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 文件夹缩略图键带独立策略版本号（folder-3 等），匹配时按前缀处理。
function thumbKeyMatcher(path, size, kind = 'file') {
  const kindPart = kind === 'folder' ? 'folder-\\d+' : 'file'
  return new RegExp(`\\|${size}\\|${kindPart}\\|${escapeRegExp(path)}\\|`)
}

function hasKeyFor(snapshot, path, size, kind = 'file') {
  const matcher = thumbKeyMatcher(path, size, kind)
  return snapshot.cacheKeys.some((key) => matcher.test(key))
}

function keysFor(snapshot, path, size, kind = 'file') {
  const matcher = thumbKeyMatcher(path, size, kind)
  return snapshot.cacheKeys.filter((key) => matcher.test(key))
}

async function waitForKeys(target, predicate, timeout = 15000, label = '') {
  return waitUntil(
    async () => {
      const snap = await contentSnapshot(target)
      return predicate(snap) ? snap : false
    },
    timeout,
    150,
    label,
  )
}

async function waitForLoadedImage(target, locator, timeout = 15000) {
  return waitUntil(
    async () => {
      const element = locator.first()
      if ((await element.count()) === 0) return false
      const info = await element.evaluate((el) => ({
        src: el.currentSrc || el.src || '',
        width: el.naturalWidth,
        height: el.naturalHeight,
        complete: el.complete,
      }))
      if (info.complete && info.width > 0) return info
      return false
    },
    timeout,
    150,
    '缩略图加载完成',
  )
}

async function openCacheSettings(target) {
  // 桌面端设置入口在网格视图目录树底部。
  await target.getByRole('button', { name: '网格', exact: true }).click()
  await target.waitForSelector('.dragon-tree-foot', { timeout: 10_000 })
  await target.locator('.dragon-tree-foot button[aria-label="设置"]').click()
  const drawer = target.locator('.ss-drawer')
  await drawer.waitFor({ state: 'visible', timeout: 10_000 })
  await drawer.getByText('本地缓存', { exact: true }).first().click()
  const panel = drawer.locator('.dragon-cache-settings')
  await panel.waitFor({ state: 'visible', timeout: 10_000 })
  return panel
}

async function confirmClear(target, panel, buttonName) {
  await panel.getByRole('button', { name: buttonName, exact: true }).click()
  const pop = target.locator('.ant-popconfirm:visible')
  await pop.waitFor({ state: 'visible', timeout: 5000 })
  await pop.getByRole('button', { name: /清\s*空/ }).click()
  await pop.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
}

async function closeSettings(target) {
  const drawer = target.locator('.ss-drawer')
  await drawer.locator('.ant-drawer-close').click()
  await drawer.waitFor({ state: 'hidden', timeout: 8000 })
}

async function ensureListView(target) {
  const button = target.getByRole('button', { name: '列表', exact: true })
  await button.waitFor({ state: 'visible', timeout: 10_000 })
  const pressed = await button.getAttribute('aria-pressed')
  if (pressed !== 'true') await button.click()
  await target.waitForSelector('.dragon-list-row', { timeout: 10_000 })
}

async function selectLimit(panel, target, label) {
  const select = panel.locator('.ant-select').first()
  await select.click()
  const option = target
    .locator('.ant-select-dropdown:visible .ant-select-item-option', { hasText: label })
    .first()
  await option.waitFor({ state: 'visible', timeout: 10_000 })
  await option.scrollIntoViewIfNeeded()
  await option.click()
  await waitUntil(
    async () => {
      const prefs = await readPrefs(target)
      return prefs && `${prefs.limitMb}` === label.replace(/[^\d]/g, '').replace(/^(\d+)MB$/, '$1')
    },
    5000,
    100,
    `容量上限切换为 ${label}`,
  )
}

// 网络拦截：统计并控制缩略图请求
const net = { thumbMode: 'pass', pending: [], thumbRequests: [] }
await context.route('**/WEBDAV/**', async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  const isThumb = request.method() === 'GET' && url.searchParams.has('thumb')
  if (!isThumb) {
    try {
      await route.continue()
    } catch {
      /* page closed */
    }
    return
  }
  net.thumbRequests.push({
    path: decodeURIComponent(url.pathname.replace(/^\/WEBDAV/, '')),
    thumb: Number(url.searchParams.get('thumb')),
    folder: url.searchParams.get('folder'),
    at: Date.now(),
  })
  try {
    if (net.thumbMode === 'hold') {
      await new Promise((resolve) => net.pending.push(resolve))
    }
    if (net.thumbMode === 'abort') {
      await route.abort('failed')
      return
    }
    await route.continue()
  } catch {
    /* page closed / route disposed */
  }
})

const thumbRequestsFor = (path) => net.thumbRequests.filter((item) => item.path === path)

try {
  // ========== 1. 登录并打开测试目录，缩略图写入缓存 ==========
  await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await loginForm(page, guest)
  await gotoHash(page, folderPath)
  await row(page, imgA).waitFor({ timeout: 15_000 })
  await waitForLoadedImage(page, row(page, imgA).locator('img'))

  await step('缩略图写入 IndexedDB（文件缩略图）', async () => {
    const snap = await waitForKeys(
      page,
      (value) =>
        hasKeyFor(value, `${folderPath}/${imgA}`, 128) &&
        hasKeyFor(value, `${folderPath}/${imgB}`, 128) &&
        hasKeyFor(value, `${folderPath}/${imgC}`, 128),
      15_000,
      '文件缩略图缓存写入',
    )
    for (const name of [imgA, imgB, imgC]) {
      const keys = keysFor(snap, `${folderPath}/${name}`, 128)
      assert(keys.length > 0, `${name} 没有缩略图缓存键`)
      for (const key of keys) {
        assert(
          key.startsWith(`thumb|1|${base}|${guest.name}|`),
          `缓存键缺少作用域：${key}`,
        )
        const meta = snap.meta[key]
        assert(meta && meta.v === 1 && meta.size > 0, `元数据异常：${key}`)
        assert(meta.category === 'thumb', `缓存分类应为 thumb：${meta.category}`)
        const blob = snap.blobs[key]
        assert(blob && blob.size === meta.size, `Blob 大小与元数据不一致：${key}`)
        assert(blob.type === 'image/png', `Blob 类型应为 image/png，实际 ${blob.type}`)
      }
    }
    return `${snap.cacheKeys.length} 条缩略图缓存`
  })

  await step('文件夹缩略图写入缓存（folder 键）', async () => {
    // 目录缩略图由服务端合成，首次可能稍慢；请求放到路由里能观察到。
    await waitUntil(
      () => thumbRequestsFor(albumPath).length > 0,
      12_000,
      150,
      '请求文件夹缩略图',
    )
    const snap = await waitForKeys(
      page,
      (value) => hasKeyFor(value, albumPath, 128, 'folder'),
      15_000,
      '文件夹缩略图缓存写入',
    )
    const keys = keysFor(snap, albumPath, 128, 'folder')
    assert(keys.length > 0, '文件夹缩略图没有缓存键')
    return keys.length + ' 条'
  })

  await step('目录元数据缓存也同步写入', async () => {
    const snap = await contentSnapshot(page)
    assert(
      snap.dirKeys.includes(`dir|1|${base}|${guest.name}|${folderPath}`),
      `缺少目录缓存键：${snap.dirKeys.join(', ')}`,
    )
    return `${snap.dirKeys.length} 个目录`
  })

  // ========== 2. 断网命中缓存 ==========
  await step('断网重载：列表缩略图直接从本地缓存显示、不发起网络请求', async () => {
    net.thumbRequests.length = 0
    net.thumbMode = 'abort'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, imgA).waitFor({ timeout: 3000 })
    const info = await waitForLoadedImage(page, row(page, imgA).locator('img'))
    assert(info.src.startsWith('blob:'), `缩略图未使用缓存 Blob：${info.src}`)
    const infoB = await waitForLoadedImage(page, row(page, imgB).locator('img'))
    assert(infoB.src.startsWith('blob:'), 'beta.png 未使用缓存 Blob')
    await sleep(300)
    for (const name of [imgA, imgB, imgC]) {
      const requests = thumbRequestsFor(`${folderPath}/${name}`)
      assert(requests.length === 0, `${name} 命中缓存后仍发起 ${requests.length} 次网络请求`)
    }
    return '0 次缩略图请求'
  })

  // ========== 3. 文件更新后版本变化 ==========
  await step('文件内容更新：版本号变化生成新缓存键并重新下载', async () => {
    const before = await contentSnapshot(page)
    const oldKeys = keysFor(before, `${folderPath}/${imgA}`, 128)
    assert(oldKeys.length > 0, '更新前没有 alpha.png 缓存')
    // Last-Modified 精确到秒，等待跨秒后再覆盖文件。
    await sleep(1200)
    await putPng(`${folderPath}/${imgA}`, makePng(300, 220, [120, 40, 220]))
    net.thumbMode = 'pass'
    net.thumbRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, imgA).waitFor({ timeout: 10_000 })
    const info = await waitForLoadedImage(page, row(page, imgA).locator('img'))
    assert(info.src.startsWith('blob:'), '更新后的缩略图未走缓存 Blob')
    const after = await waitForKeys(
      page,
      (value) => keysFor(value, `${folderPath}/${imgA}`, 128).length > oldKeys.length,
      15_000,
      '新版本缓存键写入',
    )
    const newKeys = keysFor(after, `${folderPath}/${imgA}`, 128).filter(
      (key) => !oldKeys.includes(key),
    )
    assert(newKeys.length > 0, '没有生成新的版本缓存键')
    assert(thumbRequestsFor(`${folderPath}/${imgA}`).length > 0, '更新后没有重新请求缩略图')
    return `新增 ${newKeys.length} 个键`
  })

  // ========== 4. 照片墙与封面 ==========
  await step('照片墙：缩略图按 256/512 尺寸缓存，封面背景使用缓存 Blob', async () => {
    await page.getByRole('button', { name: '照片墙', exact: true }).click()
    await page.waitForSelector('.dragon-photo-card', { timeout: 10_000 })
    const cardImgs = page.locator('.dragon-photo-card img')
    const count = await cardImgs.count()
    assert(count >= 4, `照片墙卡片数量异常：${count}`)
    for (let index = 0; index < count; index += 1) {
      const info = await waitForLoadedImage(page, cardImgs.nth(index))
      assert(info.src.startsWith('blob:'), `照片墙缩略图未使用缓存：${info.src}`)
    }
    const snap = await waitForKeys(
      page,
      (value) => {
        const hasSize = (path, kind) =>
          hasKeyFor(value, path, 256, kind) || hasKeyFor(value, path, 512, kind)
        return (
          hasSize(`${folderPath}/${imgA}`, 'file') &&
          hasSize(`${folderPath}/${imgB}`, 'file') &&
          hasSize(`${folderPath}/${imgC}`, 'file') &&
          hasSize(albumPath, 'folder')
        )
      },
      15_000,
      '照片墙缩略图缓存写入',
    )
    const sized = snap.cacheKeys.filter((key) => /\|(256|512)\|(file|folder-\d+)\|/.test(key))
    assert(sized.length > 0, '没有 256/512 尺寸的缓存键')
    await waitUntil(
      async () => {
        const backdrop = page.locator('.dragon-photo-backdrop').first()
        if ((await backdrop.count()) === 0) return false
        const style = await backdrop.getAttribute('style')
        return style && style.includes('blob:')
      },
      10_000,
      150,
      '封面使用缓存 Blob',
    )
    return `${sized.length} 条照片墙缓存`
  })

  await step('照片墙断网重载：缩略图与封面均来自本地缓存', async () => {
    net.thumbRequests.length = 0
    net.thumbMode = 'abort'
    try {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForSelector('.dragon-photo-card', { timeout: 5000 })
      const info = await waitForLoadedImage(page, page.locator('.dragon-photo-card img').first())
      assert(info.src.startsWith('blob:'), '照片墙离线缩略图未使用缓存')
      const backdropStyle = await page.locator('.dragon-photo-backdrop').first().getAttribute('style')
      assert(backdropStyle && backdropStyle.includes('blob:'), '封面未使用缓存 Blob')
      const requests = net.thumbRequests.filter((item) => item.path.startsWith(folderPath))
      assert(
        requests.length === 0,
        `离线照片墙仍发起 ${requests.length} 次缩略图请求：${requests
          .map((item) => `${item.path}?thumb=${item.thumb}`)
          .join(', ')}`,
      )
    } finally {
      net.thumbMode = 'pass'
    }
    await page.getByRole('button', { name: '列表', exact: true }).click()
    await row(page, imgA).waitFor({ timeout: 10_000 })
    return '缩略图/封面均离线命中'
  })

  // ========== 5. 设置面板：占用统计 / 清空 / 开关 / 上限 ==========
  let panel = null
  let cachedCountBeforeClear = 0
  await step('设置 → 本地缓存：显示开关、容量上限、占用统计与清空按钮', async () => {
    panel = await openCacheSettings(page)
    const snap = await contentSnapshot(page)
    cachedCountBeforeClear = snap.cacheKeys.length
    assert(cachedCountBeforeClear > 0, '设置面板打开时没有缩略图缓存')
    const switchEl = panel.getByRole('switch')
    assert((await switchEl.getAttribute('aria-checked')) === 'true', '缓存开关默认应为开启')
    assert(await panel.getByText('容量上限', { exact: true }).isVisible(), '缺少容量上限')
    const selectText = await panel.locator('.ant-select').first().innerText()
    assert(selectText.includes('512 MB'), `默认上限应为 512 MB，实际 ${selectText}`)
    const text = await panel.innerText()
    assert(text.includes(`缩略图缓存`), '缺少缩略图缓存占用文案')
    assert(text.includes(`（${cachedCountBeforeClear} 项）`), `占用条目数与缓存不一致：${text}`)
    assert(text.includes('目录缓存'), '缺少目录缓存占用文案')
    assert(await panel.getByRole('button', { name: '清空缩略图', exact: true }).isVisible(), '缺少清空缩略图按钮')
    assert(await panel.getByRole('button', { name: '清空小文件', exact: true }).isVisible(), '缺少清空小文件按钮')
    assert(await panel.getByRole('button', { name: '清空目录缓存', exact: true }).isVisible(), '缺少清空目录缓存按钮')
    assert(
      (await panel.getByRole('button', { name: '清空本地缓存' }).count()) === 0,
      '不应再提供清空全部缓存按钮',
    )
    return `缩略图 ${cachedCountBeforeClear} 项 / 目录 ${snap.dirKeys.length} 个`
  })

  await step('分项清空：缩略图与目录缓存分别删除，面板归零', async () => {
    await confirmClear(page, panel, '清空缩略图')
    await confirmClear(page, panel, '清空目录缓存')
    await waitUntil(
      async () => {
        const snap = await contentSnapshot(page)
        return snap.cacheKeys.length === 0 && snap.metaKeys.length === 0 && snap.dirKeys.length === 0
      },
      8000,
      150,
      '缓存清空',
    )
    await waitUntil(
      async () => {
        const text = await panel.innerText()
        return text.includes('（0 项）') || text.includes('0 项')
      },
      5000,
      150,
      '面板占用归零',
    )
    const prefs = await readPrefs(page)
    assert((prefs?.enabled ?? true) === true, '清空缓存不应关闭缓存开关')
    assert(
      (await panel.getByRole('button', { name: '清空缩略图', exact: true }).isDisabled()),
      '空缓存时清空缩略图按钮应禁用',
    )
    assert(
      (await panel.getByRole('button', { name: '清空目录缓存', exact: true }).isDisabled()),
      '空目录缓存时清空目录按钮应禁用',
    )
    return '缩略图与目录已分别清空'
  })

  await step('关闭本地缓存：清空已有缓存、写入关闭状态，目录缓存也停止写入', async () => {
    await closeSettings(page)
    // 重新进入目录生成缓存
    await page.getByRole('button', { name: '列表', exact: true }).click()
    await gotoHash(page, folderPath)
    await row(page, imgA).waitFor({ timeout: 10_000 })
    await waitForLoadedImage(page, row(page, imgA).locator('img'))
    await waitForKeys(page, (snap) => snap.cacheKeys.length > 0, 12_000, '重新生成缩略图缓存')
    panel = await openCacheSettings(page)
    await panel.getByRole('switch').click()
    await waitUntil(
      async () => {
        const prefs = await readPrefs(page)
        return prefs && prefs.enabled === false
      },
      5000,
      100,
      '设置关闭缓存',
    )
    await waitUntil(
      async () => {
        const snap = await contentSnapshot(page)
        return snap.cacheKeys.length === 0 && snap.metaKeys.length === 0 && snap.dirKeys.length === 0
      },
      8000,
      150,
      '关闭后清空缓存',
    )
    const switchEl = panel.getByRole('switch')
    assert((await switchEl.getAttribute('aria-checked')) === 'false', '开关应显示关闭')
    const selectClass = await panel.locator('.ant-select').first().getAttribute('class')
    assert(
      selectClass && selectClass.includes('ant-select-disabled'),
      '关闭缓存时容量上限应禁用',
    )
    return '已关闭并清空'
  })

  await step('缓存关闭后：缩略图回退网络直连，且不再写入任何缓存', async () => {
    await closeSettings(page)
    await ensureListView(page)
    net.thumbRequests.length = 0
    net.thumbMode = 'pass'
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, imgA).waitFor({ timeout: 10_000 })
    const info = await waitForLoadedImage(page, row(page, imgA).locator('img'))
    assert(!info.src.startsWith('blob:'), '关闭缓存后仍使用缓存 Blob')
    assert(info.src.includes('thumb='), '关闭缓存后应回退原始缩略图地址')
    await sleep(400)
    assert(thumbRequestsFor(`${folderPath}/${imgA}`).length > 0, '关闭缓存后应直接请求缩略图地址')
    const snap = await contentSnapshot(page)
    assert(snap.cacheKeys.length === 0, '关闭缓存后仍有缩略图缓存写入')
    assert(snap.dirKeys.length === 0, '关闭缓存后仍有目录缓存写入')
    return '网络直连且无写入'
  })

  await step('重新开启本地缓存：缩略图缓存恢复写入', async () => {
    panel = await openCacheSettings(page)
    await panel.getByRole('switch').click()
    await waitUntil(
      async () => {
        const prefs = await readPrefs(page)
        return prefs && prefs.enabled === true
      },
      5000,
      100,
      '重新开启缓存',
    )
    await closeSettings(page)
    await ensureListView(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, imgA).waitFor({ timeout: 10_000 })
    await waitForLoadedImage(page, row(page, imgA).locator('img'))
    await waitForKeys(
      page,
      (value) => hasKeyFor(value, `${folderPath}/${imgA}`, 128),
      12_000,
      '重新开启后写入缓存',
    )
    return '缓存恢复'
  })

  await step('容量上限设置：切换 128 MB 并持久化到 localStorage 与刷新后', async () => {
    panel = await openCacheSettings(page)
    await selectLimit(panel, page, '128 MB')
    const prefs = await readPrefs(page)
    assert(prefs.limitMb === 128, `localStorage limitMb 应为 128，实际 ${prefs.limitMb}`)
    assert((await panel.locator('.ant-select').first().innerText()).includes('128 MB'), '面板未显示 128 MB')
    await closeSettings(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    panel = await openCacheSettings(page)
    const selected = await panel.locator('.ant-select').first().innerText()
    assert(selected.includes('128 MB'), `刷新后上限未持久化：${selected}`)
    return '128 MB 已持久化'
  })

  await step('容量上限与 LRU 淘汰：调低到 64 MB 后淘汰最久未使用的旧条目', async () => {
    await closeSettings(page)
    const seedKeys = ['seed-1', 'seed-2', 'seed-3'].map(
      (name) => `thumb|1|${base}|${guest.name}|256|file|/${name}.png|v1`,
    )
    const tiny = makePng(8, 8, [10, 20, 30])
    await page.evaluate(
      async ({ keys, bytes }) => {
        await new Promise((resolve, reject) => {
          const request = indexedDB.open('dragon-cache')
          request.onerror = () => reject(new Error('open failed'))
          request.onsuccess = () => {
            const db = request.result
            const tx = db.transaction(['content-cache', 'content-meta'], 'readwrite')
            const blobs = tx.objectStore('content-cache')
            const meta = tx.objectStore('content-meta')
            keys.forEach((key, index) => {
              blobs.put(new Blob([new Uint8Array(bytes)], { type: 'image/png' }), key)
              meta.put(
                {
                  v: 1,
                  size: 40 * 1024 * 1024,
                  category: 'thumb',
                  cachedAt: Date.now() - 10_000,
                  lastAccessed: index + 1,
                },
                key,
              )
            })
            tx.oncomplete = () => resolve()
            tx.onerror = () => reject(new Error('seed failed'))
          }
        })
      },
      { keys: seedKeys, bytes: Array.from(tiny) },
    )
    // 刷新页面重置内存索引，同时让真实缩略图命中缓存刷新访问时间。
    await page.reload({ waitUntil: 'domcontentloaded' })
    await page.waitForTimeout(300)
    try {
      await ensureListView(page)
      await row(page, imgA).waitFor({ timeout: 10_000, state: 'visible' })
    } catch (error) {
      const debug = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        body: document.body.innerText.slice(0, 500),
        buttons: Array.from(document.querySelectorAll('button')).slice(0, 20).map((b) => ({
          label: b.getAttribute('aria-label'),
          pressed: b.getAttribute('aria-pressed'),
        })),
      }))
      console.error('LRU 调试信息', JSON.stringify(debug))
      throw error
    }
    await waitForLoadedImage(page, row(page, imgA).locator('img'))
    panel = await openCacheSettings(page)
    await selectLimit(panel, page, '64 MB')
    const snap = await waitUntil(
      async () => {
        const value = await contentSnapshot(page)
        return !value.metaKeys.includes(seedKeys[0]) && !value.metaKeys.includes(seedKeys[1])
          ? value
          : false
      },
      8000,
      150,
      'LRU 淘汰旧条目',
    )
    assert(snap.metaKeys.includes(seedKeys[2]), '最近使用的条目被错误淘汰')
    const totalBytes = Object.values(snap.meta).reduce((sum, item) => sum + (item?.size || 0), 0)
    assert(totalBytes <= 64 * 1024 * 1024, `淘汰后总大小仍超限：${totalBytes}`)
    assert(
      hasKeyFor(snap, `${folderPath}/${imgA}`, 128),
      '最近访问的真实缩略图被错误淘汰',
    )
    const prefs = await readPrefs(page)
    assert(prefs.limitMb === 64, `localStorage limitMb 应为 64，实际 ${prefs.limitMb}`)
    // 清空测试种子数据，避免影响后续用例
    await confirmClear(page, panel, '清空缩略图')
    await waitUntil(
      async () => (await contentSnapshot(page)).cacheKeys.length === 0,
      8000,
      150,
      '清空种子数据',
    )
    return '按最久未使用淘汰到 ≤ 64 MB'
  })

  await step('退出登录保留缩略图与目录缓存', async () => {
    await closeSettings(page)
    await ensureListView(page)
    await gotoHash(page, folderPath)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, imgA).waitFor({ timeout: 10_000 })
    await waitForLoadedImage(page, row(page, imgA).locator('img'))
    await waitForKeys(
      page,
      (snap) => snap.cacheKeys.length > 0 && snap.dirKeys.length > 0,
      12_000,
      '退出前生成缓存',
    )
    const before = await contentSnapshot(page)
    await page.getByRole('button', { name: '更多', exact: true }).click()
    await page
      .locator('.ant-dropdown:visible')
      .getByText('退出登录', { exact: true })
      .last()
      .click()
    await page.waitForSelector('input[autocomplete="username"]', { timeout: 10_000 })
    await page.waitForTimeout(500)
    const after = await contentSnapshot(page)
    assert(
      after.cacheKeys.length === before.cacheKeys.length &&
        after.metaKeys.length === before.metaKeys.length &&
        after.dirKeys.length === before.dirKeys.length,
      `退出登录后缓存被清空：${before.cacheKeys.length}/${before.dirKeys.length} → ${after.cacheKeys.length}/${after.dirKeys.length}`,
    )
    return '退出后缓存保留'
  })

  await step('切换账号：缓存作用域按账号隔离', async () => {
    await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
    await loginForm(page, other)
    await waitUntil(
      async () => {
        const snap = await contentSnapshot(page)
        return snap.dirKeys.some((key) => key.includes(`|${other.name}|`))
      },
      8000,
      150,
      '新账号目录缓存写入',
    )
    const snap = await contentSnapshot(page)
    const otherKeys = [...snap.dirKeys, ...snap.cacheKeys].filter((key) =>
      key.includes(`|${other.name}|`),
    )
    assert(otherKeys.length > 0 && otherKeys.length < snap.dirKeys.length + snap.cacheKeys.length,
      '新账号应独立写入自己的作用域缓存')
    return `${other.name} 作用域独立，上一账号缓存保留不串用`
  })

  await step('IndexedDB 不可用：缩略图仍能正常显示且无页面异常', async () => {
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
      await fallbackPage.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
      await loginForm(fallbackPage, guest)
      await gotoHash(fallbackPage, folderPath)
      await row(fallbackPage, imgA).waitFor({ timeout: 15_000 })
      const info = await waitForLoadedImage(fallbackPage, row(fallbackPage, imgA).locator('img'))
      assert(info.width > 0, '缩略图未加载')
      assert(errors.length === 0, `出现页面异常：${errors.join('; ')}`)
      return '降级后缩略图正常显示'
    } finally {
      await fallbackContext.close()
    }
  })

  check('整个过程无页面异常', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
  net.thumbMode = 'pass'
  for (const resolve of net.pending.splice(0)) resolve()
  try {
    await removeDav(folderPath)
  } catch (error) {
    console.error('清理失败', folderPath, error instanceof Error ? error.message : error)
  }
  await browser.close()
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exit(1)
