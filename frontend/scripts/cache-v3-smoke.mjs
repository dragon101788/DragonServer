/**
 * 第三阶段（服务端目录/文件 ETag 校验）与小文件本地缓存的端到端测试。
 *
 * 覆盖：
 * - PROPFIND 目录 ETag：带标记头返回 ETag、未变化 304、外部修改 207 更新；
 *   不带标记头的第三方客户端即使发送 If-None-Match 仍按原逻辑返回 207；
 * - GET/HEAD 文件 ETag/304、Range + If-Range 匹配/不匹配行为；
 * - 前端目录缓存复用 304 且不丢失列表；
 * - 文本/HTML/docx/xlsx/pdf 预览字节缓存、离线命中、文件更新后换键；
 * - 设置面板分项清理（小文件/缩略图/目录）与缓存类型开关、持久化。
 *
 * 用法：node scripts/cache-v3-smoke.mjs
 */
import { deflateSync } from 'node:zlib'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const chromePath =
  process.env.CHROME_PATH || 'C:/Program Files/Google/Chrome/Application/chrome.exe'
const guest = { name: process.env.TEST_USER || 'guest', password: process.env.TEST_PASS || 'guest' }

const suffix = String(Date.now())
const short = suffix.slice(-5)
const folderName = `cache-v3-${short}`
const folderPath = `/${folderName}`
const noteName = 'note.txt'
const htmlName = 'page.html'
const docxName = 'sample.docx'
const xlsxName = 'sample.xlsx'
const pdfName = 'sample.pdf'
const picName = 'pic.png'
const audioName = 'sound.wav'
const videoName = 'clip.mp4'
const bigVideoName = 'big.mp4'
const archiveName = 'bundle.zip'
const extraName = 'extra.txt'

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
async function waitUntil(fn, timeout = 6000, interval = 120, label = '') {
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
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function makeWav(seconds = 0.2, rate = 8000) {
  const dataSize = Math.max(1, Math.floor(seconds * rate))
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(rate, 24)
  buf.writeUInt32LE(rate, 28)
  buf.writeUInt16LE(1, 32)
  buf.writeUInt16LE(8, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  buf.fill(128, 44)
  return buf
}

/** 生成不压缩（stored）的最小 ZIP，供压缩包缓存测试使用。 */
function makeZip(files) {
  const chunks = []
  const central = []
  let offset = 0
  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8')
    const dataBuf = Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data)
    const crc = crc32(dataBuf)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0, 6)
    local.writeUInt16LE(0, 8)
    local.writeUInt16LE(0, 10)
    local.writeUInt16LE(0, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(dataBuf.length, 18)
    local.writeUInt32LE(dataBuf.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    chunks.push(local, nameBuf, dataBuf)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(0, 8)
    cd.writeUInt16LE(0, 10)
    cd.writeUInt16LE(0, 12)
    cd.writeUInt16LE(0, 14)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(dataBuf.length, 20)
    cd.writeUInt32LE(dataBuf.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt16LE(0, 30)
    cd.writeUInt16LE(0, 32)
    cd.writeUInt16LE(0, 34)
    cd.writeUInt16LE(0, 36)
    cd.writeUInt32LE(0, 38)
    cd.writeUInt32LE(offset, 42)
    central.push(cd, nameBuf)
    offset += local.length + nameBuf.length + dataBuf.length
  }
  const centralBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...chunks, centralBuf, eocd])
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
const putBytes = (path, data, type = 'application/octet-stream') =>
  dav('PUT', path, data, { 'Content-Type': type })
const putText = (path, text, type = 'text/plain; charset=utf-8') =>
  putBytes(path, text, type)
async function removeDav(path) {
  const res = await fetch(davUrl(path), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!res.ok && res.status !== 404) {
    throw new Error(`DAV DELETE ${path} -> HTTP ${res.status}`)
  }
}

const NOTE_V1 = 'hello cache v3 content'
const NOTE_V2 = 'updated cache v3 content with more text 12345'
const HTML_BODY = '<!doctype html><html><body><h1>HTML PREVIEW OK</h1></body></html>'

await mkcol(folderPath)
await putText(`${folderPath}/${noteName}`, NOTE_V1)
await putText(`${folderPath}/${htmlName}`, HTML_BODY, 'text/html; charset=utf-8')
await putBytes(`${folderPath}/${docxName}`, 'not a real docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
await putBytes(`${folderPath}/${xlsxName}`, 'not a real xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
await putBytes(`${folderPath}/${pdfName}`, 'not a real pdf', 'application/pdf')
await putBytes(`${folderPath}/${picName}`, makePng(120, 90, [30, 160, 230]), 'image/png')
await putBytes(`${folderPath}/${audioName}`, makeWav(), 'audio/wav')
await putBytes(`${folderPath}/${videoName}`, 'not a real mp4', 'video/mp4')
await putBytes(`${folderPath}/${bigVideoName}`, Buffer.alloc(5 * 1024 * 1024 + 2048, 7), 'video/mp4')
await putBytes(
  `${folderPath}/${archiveName}`,
  makeZip([{ name: 'inside.txt', data: 'archive member content' }]),
  'application/zip',
)

// ---------- 页面辅助 ----------
const browser = await chromium.launch({ headless: true, executablePath: chromePath })
const context = await browser.newContext({ viewport: { width: 1440, height: 950 } })
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

const propfindResponses = []
page.on('response', (response) => {
  const request = response.request()
  if (request.method() !== 'PROPFIND') return
  const url = new URL(request.url())
  propfindResponses.push({
    path: decodeURIComponent(url.pathname.replace(/^\/WEBDAV/, '')),
    status: response.status(),
    etag: response.headers()['etag'] || '',
    sentConditional: request.headers()['x-dragon-cache-validate'] === '1',
    sentIfNoneMatch: request.headers()['if-none-match'] || '',
  })
})

const apiNet = { blockArchive: false, listRequests: 0, memberRequests: 0 }
await context.route('**/api/archive/**', async (route) => {
  const url = new URL(route.request().url())
  if (url.pathname.endsWith('/list')) apiNet.listRequests += 1
  else if (url.pathname.endsWith('/member')) apiNet.memberRequests += 1
  try {
    if (apiNet.blockArchive) {
      await route.abort('failed')
      return
    }
    await route.continue()
  } catch {
    /* page closed */
  }
})

const net = { blockFiles: new Set(), fileRequests: [] }
await context.route('**/WEBDAV/**', async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  if (
    (request.method() === 'GET' || request.method() === 'HEAD') &&
    !url.searchParams.has('thumb')
  ) {
    const path = decodeURIComponent(url.pathname.replace(/^\/WEBDAV/, ''))
    net.fileRequests.push({ path, method: request.method() })
    if (net.blockFiles.has(path)) {
      await route.abort('failed').catch(() => {})
      return
    }
  }
  try {
    await route.continue()
  } catch {
    /* page closed */
  }
})

const row = (target, text) => target.locator('.dragon-list-row', { hasText: text }).first()
const prefKey = 'dragon.cache.preferences.v1'

async function loginForm(target, user) {
  await target.waitForSelector('input[autocomplete="username"]', { timeout: 20_000 })
  await target.locator('input[autocomplete="username"]').fill(user.name)
  await target.locator('input[autocomplete="current-password"]').fill(user.password)
  await target.getByRole('button', { name: /登\s*录/ }).click()
  await target.waitForSelector('.dragon-list-row', { timeout: 20_000 })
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

async function cacheSnapshot(target) {
  return target.evaluate(
    () =>
      new Promise((resolve) => {
        const empty = {
          cacheKeys: [],
          meta: {},
          metaKeys: [],
          blobs: {},
          dirKeys: [],
          dirRecords: {},
        }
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
          const dirValsReq = names.includes('dir-listings')
            ? tx.objectStore('dir-listings').getAll()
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
            const dirRecords = {}
            if (dirValsReq) {
              dirKeysReq.result.forEach((key, index) => {
                dirRecords[String(key)] = dirValsReq.result[index]
              })
            }
            resolve({
              cacheKeys: keysReq.result.map(String),
              meta,
              metaKeys: metaKeysReq.result.map(String),
              blobs,
              dirKeys: dirKeysReq ? dirKeysReq.result.map(String) : [],
              dirRecords,
            })
          }
          tx.onerror = () => resolve(empty)
        }
      }),
  )
}

const dirKeyFor = (path) => `dir|1|${base}|${guest.name}|${path}`
const fileKeyPrefix = (group, path) =>
  `file|1|${base}|${guest.name}|${group}|${path}|`
const fileKeysFor = (snapshot, group, path) =>
  snapshot.cacheKeys.filter((key) => key.startsWith(fileKeyPrefix(group, path)))
const categoryKeys = (snapshot, category) =>
  snapshot.metaKeys.filter((key) => snapshot.meta[key]?.category === category)
const groupKeys = (snapshot, group) =>
  snapshot.metaKeys.filter((key) => {
    const meta = snapshot.meta[key]
    return meta?.category === 'file' && meta?.group === group
  })
const archiveListKeys = (snapshot) =>
  snapshot.cacheKeys.filter((key) => key.startsWith('archive-list|'))
const archiveMemberKeys = (snapshot) =>
  snapshot.cacheKeys.filter((key) => key.startsWith('archive-member|'))

async function waitForSnapshot(target, predicate, timeout = 15000, label = '') {
  return waitUntil(
    async () => {
      const snap = await cacheSnapshot(target)
      return predicate(snap) ? snap : false
    },
    timeout,
    150,
    label,
  )
}

async function openCacheSettings(target) {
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
async function closePreview(target) {
  const close = target.locator('.dragon-doc-viewer button[aria-label="关闭"]')
  await close.click()
  await target.locator('.dragon-doc-viewer').waitFor({ state: 'detached', timeout: 8000 })
}
async function confirmPopconfirm(target, buttonName) {
  const button = target.locator('.dragon-cache-settings').getByRole('button', {
    name: buttonName,
    exact: true,
  })
  await button.click()
  const pop = target.locator('.ant-popconfirm:visible')
  await pop.waitFor({ state: 'visible', timeout: 5000 })
  await pop.getByRole('button', { name: /清\s*空/ }).click()
  await pop.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
}
function checkboxIn(panel, label) {
  return panel.locator('label.ant-checkbox-wrapper', { hasText: label }).first()
}

try {
  // ========== 1. 登录并打开目录 ==========
  await page.goto(`${base}/files/`, { waitUntil: 'domcontentloaded' })
  await loginForm(page, guest)
  await gotoHash(page, folderPath)
  await row(page, noteName).waitFor({ timeout: 15_000 })

  await step('目录缓存记录保存服务端目录 ETag', async () => {
    const snap = await waitForSnapshot(
      page,
      (value) => {
        const record = value.dirRecords[dirKeyFor(folderPath)]
        return record && typeof record.etag === 'string' && record.etag.startsWith('"')
      },
      12_000,
      '目录缓存写入 ETag',
    )
    const record = snap.dirRecords[dirKeyFor(folderPath)]
    return record.etag
  })

  const cachedDirEtag = (await cacheSnapshot(page)).dirRecords[dirKeyFor(folderPath)]?.etag
  assert(cachedDirEtag, '未取得目录 ETag')

  // ========== 2. 服务端协议行为（第三方兼容） ==========
  await step('服务端：无标记头保留原行为，带标记头支持 304，GET/HEAD/Range 支持 ETag', async () => {
    const propfindXml =
      '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:displayname/><D:resourcetype/></D:prop></D:propfind>'
    const raw = await fetch(davUrl(folderPath), {
      method: 'PROPFIND',
      headers: {
        Authorization: `Bearer ${token}`,
        Depth: '1',
        'Content-Type': 'application/xml',
        'If-None-Match': cachedDirEtag,
      },
      body: propfindXml,
    })
    assert(raw.status === 207, `第三方 PROPFIND 应仍为 207，实际 ${raw.status}`)
    assert(!raw.headers.get('etag'), '第三方 PROPFIND 不应返回 ETag 头')

    const optIn = await fetch(davUrl(folderPath), {
      method: 'PROPFIND',
      headers: {
        Authorization: `Bearer ${token}`,
        Depth: '1',
        'Content-Type': 'application/xml',
        'X-Dragon-Cache-Validate': '1',
        'If-None-Match': cachedDirEtag,
      },
      body: propfindXml,
    })
    assert(optIn.status === 304, `带标记头未变化应为 304，实际 ${optIn.status}`)
    assert((await optIn.text()) === '', '304 响应应无正文')

    const notePath = `${folderPath}/${noteName}`
    const getRes = await fetch(davUrl(notePath), {
      headers: { Authorization: `Bearer ${token}` },
    })
    const fileEtag = getRes.headers.get('etag')
    assert(getRes.status === 200 && fileEtag, 'GET 应返回 ETag')
    const get304 = await fetch(davUrl(notePath), {
      headers: { Authorization: `Bearer ${token}`, 'If-None-Match': fileEtag },
    })
    assert(get304.status === 304, `GET If-None-Match 应为 304，实际 ${get304.status}`)
    const headRes = await fetch(davUrl(notePath), {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${token}` },
    })
    assert(headRes.status === 200 && headRes.headers.get('etag') === fileEtag, 'HEAD 应返回一致 ETag')
    const rangeMatch = await fetch(davUrl(notePath), {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: 'bytes=0-4',
        'If-Range': fileEtag,
      },
    })
    assert(rangeMatch.status === 206 && (await rangeMatch.text()) === 'hello', 'If-Range 匹配应返回 206')
    const rangeStale = await fetch(davUrl(notePath), {
      headers: {
        Authorization: `Bearer ${token}`,
        Range: 'bytes=0-4',
        'If-Range': '"stale-etag"',
      },
    })
    const staleBody = await rangeStale.text()
    assert(
      rangeStale.status === 200 && staleBody === NOTE_V1,
      `If-Range 不匹配应回完整 200，实际 ${rangeStale.status}`,
    )
    return '兼容性 + 304 + If-Range 正常'
  })

  // ========== 3. 前端命中 304 与外部修改 ==========
  await step('前端后台校验命中 304：仍渲染缓存列表并完成刷新', async () => {
    propfindResponses.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 5000 })
    await waitUntil(
      () =>
        propfindResponses.some(
          (item) => item.path === folderPath && item.status === 304,
        ),
      8000,
      120,
      'PROPFIND 返回 304',
    )
    const hit = propfindResponses.find((item) => item.path === folderPath && item.status === 304)
    assert(hit.sentConditional, '目录请求应带 X-Dragon-Cache-Validate 标记头')
    assert(hit.sentIfNoneMatch === cachedDirEtag, '目录请求应带缓存的 If-None-Match')
    assert(await row(page, noteName).isVisible(), '304 后列表丢失')
    return '304 复用缓存'
  })

  await step('外部修改目录：条件校验返回 207 新 ETag 并刷新列表与缓存', async () => {
    await putText(`${folderPath}/${extraName}`, 'external add')
    propfindResponses.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, extraName).waitFor({ timeout: 12_000 })
    const changed = await waitUntil(
      () =>
        propfindResponses.find(
          (item) =>
            item.path === folderPath && item.sentConditional && item.status === 207 && item.etag,
        ),
      8000,
      120,
      'PROPFIND 207 新 ETag',
    )
    assert(changed.etag !== cachedDirEtag, '目录 ETag 未变化')
    await waitUntil(
      async () => {
        const snap = await cacheSnapshot(page)
        const record = snap.dirRecords[dirKeyFor(folderPath)]
        return record?.etag === changed.etag
      },
      6000,
      120,
      '目录缓存 ETag 更新',
    )
    return '207 更新成功'
  })

  // ========== 4. 小文件缓存：文本预览 ==========
  await step('文本预览写入小文件缓存（分类 file / 分组 text）', async () => {
    await row(page, noteName).locator('.dragon-file-name').click()
    await page.locator('.dragon-text-viewer').waitFor({ timeout: 15_000 })
    await page.getByText(NOTE_V1).first().waitFor({ timeout: 10_000 })
    const snap = await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'text', `${folderPath}/${noteName}`).length > 0,
      12_000,
      '文本缓存写入',
    )
    const keys = fileKeysFor(snap, 'text', `${folderPath}/${noteName}`)
    for (const key of keys) {
      const meta = snap.meta[key]
      assert(meta?.v === 1 && meta.category === 'file' && meta.group === 'text', `元数据异常：${JSON.stringify(meta)}`)
      assert(snap.blobs[key]?.size === meta.size, 'Blob 大小与元数据不一致')
    }
    await closePreview(page)
    return `${keys.length} 条`
  })

  await step('断网重开文本预览：命中本地缓存且不发起文件请求', async () => {
    const notePath = `${folderPath}/${noteName}`
    net.blockFiles.add(notePath)
    net.fileRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 5000 })
    await row(page, noteName).locator('.dragon-file-name').click()
    await page.locator('.dragon-text-viewer').waitFor({ timeout: 10_000 })
    await page.getByText(NOTE_V1).first().waitFor({ timeout: 10_000 })
    const requests = net.fileRequests.filter((item) => item.path === notePath)
    assert(requests.length === 0, `命中缓存后仍发起 ${requests.length} 次文件请求`)
    await closePreview(page)
    net.blockFiles.delete(notePath)
    return '0 次文件请求'
  })

  await step('文件更新后版本号换键：重新下载并显示新内容', async () => {
    const notePath = `${folderPath}/${noteName}`
    const before = await cacheSnapshot(page)
    const oldKeys = fileKeysFor(before, 'text', notePath)
    await sleep(1100)
    await putText(notePath, NOTE_V2)
    net.fileRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 12_000 })
    await row(page, noteName).locator('.dragon-file-name').click()
    await page.locator('.dragon-text-viewer').waitFor({ timeout: 10_000 })
    await page.getByText(NOTE_V2).first().waitFor({ timeout: 10_000 })
    await closePreview(page)
    const after = await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'text', notePath).length > oldKeys.length,
      10_000,
      '新版本小文件缓存键',
    )
    const newKeys = fileKeysFor(after, 'text', notePath).filter((key) => !oldKeys.includes(key))
    assert(newKeys.length > 0, '没有生成新版本缓存键')
    assert(
      net.fileRequests.some((item) => item.path === notePath),
      '文件更新后没有重新请求文件',
    )
    return `新增 ${newKeys.length} 个键`
  })

  await step('HTML 预览同样写入小文件缓存', async () => {
    const htmlPath = `${folderPath}/${htmlName}`
    await row(page, htmlName).locator('.dragon-file-name').click()
    await page.locator('.dragon-preview-html').waitFor({ timeout: 15_000 })
    await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'text', htmlPath).length > 0,
      12_000,
      'HTML 缓存写入',
    )
    await closePreview(page)
    return 'HTML 已缓存'
  })

  await step('docx / xlsx / pdf 预览字节均按类型分组写入缓存', async () => {
    const cases = [
      { name: docxName, group: 'docx', errorText: 'Word 文档预览失败' },
      { name: xlsxName, group: 'xlsx', errorText: 'Excel 预览失败' },
      { name: pdfName, group: 'pdf', errorText: 'PDF 预览失败' },
    ]
    for (const item of cases) {
      await row(page, item.name).locator('.dragon-file-name').click()
      await page.locator('.dragon-doc-viewer').waitFor({ timeout: 15_000 })
      await page.getByText(item.errorText).waitFor({ timeout: 15_000 })
      await waitForSnapshot(
        page,
        (value) => fileKeysFor(value, item.group, `${folderPath}/${item.name}`).length > 0,
        10_000,
        `${item.group} 缓存写入`,
      )
      await closePreview(page)
    }
    return 'docx/xlsx/pdf 分组缓存'
  })

  // ========== 4b. 图片 / 音乐 / 视频 / 压缩包缓存 ==========
  let panel
  await step('图片原图预览写入缓存，断网重开使用本地 Blob', async () => {
    const picPath = `${folderPath}/${picName}`
    await row(page, picName).locator('.dragon-file-name').click()
    await page.waitForSelector('.yarl__root', { timeout: 15_000 })
    await page.waitForSelector('.yarl__slide_image', { timeout: 15_000 })
    const snap = await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'image', picPath).length > 0,
      15_000,
      '图片缓存写入',
    )
    const key = fileKeysFor(snap, 'image', picPath)[0]
    assert(
      snap.meta[key]?.category === 'file' && snap.meta[key]?.group === 'image',
      `图片缓存元数据异常：${JSON.stringify(snap.meta[key])}`,
    )
    await page.keyboard.press('Escape')
    await page.waitForSelector('.yarl__root', { state: 'detached', timeout: 15_000 })

    net.blockFiles.add(picPath)
    net.fileRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, picName).waitFor({ timeout: 12_000 })
    await row(page, picName).locator('.dragon-file-name').click()
    await page.waitForSelector('.yarl__slide_image', { timeout: 15_000 })
    const src = await page.locator('.yarl__slide_image').first().getAttribute('src')
    assert(src?.startsWith('blob:'), `离线图片未使用缓存 Blob：${src}`)
    await sleep(400)
    assert(
      net.fileRequests.filter((item) => item.path === picPath).length === 0,
      '离线图片仍请求了网络文件',
    )
    await page.keyboard.press('Escape')
    await page.waitForSelector('.yarl__root', { state: 'detached', timeout: 15_000 })
    net.blockFiles.delete(picPath)
    return '图片已缓存且离线命中'
  })

  await step('音乐文件写入缓存，断网重开走本地 Blob 且无网络请求', async () => {
    const audioPath = `${folderPath}/${audioName}`
    await row(page, audioName).locator('.dragon-file-name').click()
    await page.locator('.dragon-music-player').waitFor({ timeout: 12_000 })
    await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'audio', audioPath).length > 0,
      15_000,
      '音频缓存写入',
    )
    await page.locator('.dragon-music-header button[aria-label="最小化"]').click()
    await page.locator('.dragon-music-player').waitFor({ state: 'detached', timeout: 8000 })

    net.blockFiles.add(audioPath)
    net.fileRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, audioName).waitFor({ timeout: 12_000 })
    await row(page, audioName).locator('.dragon-file-name').click()
    await page.locator('.dragon-music-player').waitFor({ timeout: 12_000 })
    await sleep(800)
    assert(
      net.fileRequests.filter((item) => item.path === audioPath).length === 0,
      '音频命中缓存后仍请求网络',
    )
    await page.locator('.dragon-music-header button[aria-label="最小化"]').click()
    await page.locator('.dragon-music-player').waitFor({ state: 'detached', timeout: 8000 })
    net.blockFiles.delete(audioPath)
    return '音频缓存离线命中'
  })

  await step('小视频写入缓存，断网重开使用本地 Blob', async () => {
    const videoPath = `${folderPath}/${videoName}`
    await row(page, videoName).locator('.dragon-file-name').click()
    await page.locator('.dragon-video-viewer').waitFor({ timeout: 15_000 })
    await page.locator('.dragon-video-player video').waitFor({ timeout: 15_000 })
    await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'video', videoPath).length > 0,
      15_000,
      '视频缓存写入',
    )
    await page.locator('.dragon-video-close').click()
    await page.locator('.dragon-video-viewer').waitFor({ state: 'detached', timeout: 10_000 })

    net.blockFiles.add(videoPath)
    net.fileRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, videoName).waitFor({ timeout: 12_000 })
    await row(page, videoName).locator('.dragon-file-name').click()
    await page.locator('.dragon-video-viewer').waitFor({ timeout: 15_000 })
    await page.waitForFunction(
      () => {
        const video = document.querySelector('.dragon-video-player video')
        return Boolean(video && video.src.startsWith('blob:'))
      },
      { timeout: 15_000 },
    )
    await sleep(500)
    assert(
      net.fileRequests.filter((item) => item.path === videoPath).length === 0,
      '视频命中缓存后仍请求网络',
    )
    await page.locator('.dragon-video-close').click()
    await page.locator('.dragon-video-viewer').waitFor({ state: 'detached', timeout: 10_000 })
    net.blockFiles.delete(videoPath)
    return '视频缓存离线命中'
  })

  await step('压缩包清单与成员预览写入缓存，断网可离线浏览', async () => {
    const archivePath = `${folderPath}/${archiveName}`
    await row(page, archiveName).locator('.dragon-file-name').click()
    await page.locator('.dragon-archive-table').waitFor({ timeout: 15_000 })
    await page
      .locator('.dragon-archive-table')
      .getByText('inside.txt', { exact: true })
      .waitFor({ timeout: 10_000 })
    await waitForSnapshot(page, (value) => archiveListKeys(value).length > 0, 12_000, '压缩包清单缓存')
    await page.locator('.dragon-archive-table tbody tr', { hasText: 'inside.txt' }).click()
    await page.locator('.dragon-archive-member-modal').waitFor({ state: 'visible', timeout: 10_000 })
    await page.getByText('archive member content').waitFor({ timeout: 10_000 })
    await waitForSnapshot(page, (value) => archiveMemberKeys(value).length > 0, 12_000, '压缩包成员缓存')
    await page
      .locator('.dragon-archive-member-modal .dragon-archive-member-footer')
      .getByRole('button', { name: /关\s*闭/ })
      .click()
    await page
      .locator('.dragon-archive-member-modal')
      .waitFor({ state: 'hidden', timeout: 8000 })
      .catch(() => {})
    await closePreview(page)

    apiNet.blockArchive = true
    apiNet.listRequests = 0
    apiNet.memberRequests = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, archiveName).waitFor({ timeout: 12_000 })
    await row(page, archiveName).locator('.dragon-file-name').click()
    await page.locator('.dragon-archive-table').waitFor({ timeout: 15_000 })
    await page
      .locator('.dragon-archive-table')
      .getByText('inside.txt', { exact: true })
      .waitFor({ timeout: 10_000 })
    await page.locator('.dragon-archive-table tbody tr', { hasText: 'inside.txt' }).click()
    await page.getByText('archive member content').waitFor({ timeout: 10_000 })
    assert(
      apiNet.listRequests === 0 && apiNet.memberRequests === 0,
      `离线仍请求压缩包接口 list=${apiNet.listRequests} member=${apiNet.memberRequests}`,
    )
    await page
      .locator('.dragon-archive-member-modal .dragon-archive-member-footer')
      .getByRole('button', { name: /关\s*闭/ })
      .click()
    await page
      .locator('.dragon-archive-member-modal')
      .waitFor({ state: 'hidden', timeout: 8000 })
      .catch(() => {})
    await closePreview(page)
    apiNet.blockArchive = false
    return '压缩包离线预览成功'
  })

  await step('缓存类型开关：关闭图片类型仅清空图片缓存，其它类型保留', async () => {
    panel = await openCacheSettings(page)
    await checkboxIn(panel, '图片').click()
    await waitUntil(
      async () => (await readPrefs(page))?.fileTypes?.image === false,
      5000,
      100,
      '关闭图片缓存设置',
    )
    const snap = await waitForSnapshot(
      page,
      (value) => groupKeys(value, 'image').length === 0,
      8000,
      '图片缓存清空',
    )
    assert(groupKeys(snap, 'archive').length > 0, '关闭图片缓存时误删了压缩包缓存')
    assert(groupKeys(snap, 'video').length > 0, '关闭图片缓存时误删了视频缓存')
    await checkboxIn(panel, '图片').click()
    await waitUntil(
      async () => (await readPrefs(page))?.fileTypes?.image === true,
      5000,
      100,
      '重新开启图片缓存',
    )
    await closeSettings(page)
    await ensureListView(page)
    return '图片类型开关生效'
  })

  await step('单个文件缓存上限：设为 5 MB 后超过上限的视频不写入缓存，恢复 50 MB 后持久化', async () => {
    panel = await openCacheSettings(page)
    const maxSelect = panel.locator('.ant-select').nth(1)
    assert((await maxSelect.innerText()).includes('50 MB'), '默认单文件上限应为 50 MB')
    await maxSelect.click()
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option')
      .filter({ hasText: /^5 MB$/ })
      .click()
    await waitUntil(
      async () => (await readPrefs(page))?.maxFileMb === 5,
      5000,
      100,
      '单文件上限切换为 5 MB',
    )
    await closeSettings(page)
    await ensureListView(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, bigVideoName).waitFor({ timeout: 12_000 })
    const bigPath = `${folderPath}/${bigVideoName}`
    await row(page, bigVideoName).locator('.dragon-file-name').click()
    await page.locator('.dragon-video-viewer').waitFor({ timeout: 15_000 })
    await sleep(1200)
    const snap = await cacheSnapshot(page)
    assert(
      fileKeysFor(snap, 'video', bigPath).length === 0,
      '超过单文件上限的视频仍被写入缓存',
    )
    await page.locator('.dragon-video-close').click()
    await page.locator('.dragon-video-viewer').waitFor({ state: 'detached', timeout: 10_000 })

    panel = await openCacheSettings(page)
    await panel.locator('.ant-select').nth(1).click()
    await page
      .locator('.ant-select-dropdown:visible .ant-select-item-option')
      .filter({ hasText: /^50 MB$/ })
      .click()
    await waitUntil(
      async () => (await readPrefs(page))?.maxFileMb === 50,
      5000,
      100,
      '单文件上限恢复 50 MB',
    )
    await page.reload({ waitUntil: 'domcontentloaded' })
    panel = await openCacheSettings(page)
    assert(
      (await panel.locator('.ant-select').nth(1).innerText()).includes('50 MB'),
      '刷新后单文件上限未持久化',
    )
    await closeSettings(page)
    await ensureListView(page)
    return '单文件上限生效并持久化'
  })

  // ========== 5. 设置面板：分项清理 ==========
  await step('设置面板：展示分类占用、独立清空按钮与缓存类型开关', async () => {
    panel = await openCacheSettings(page)
    const text = await panel.innerText()
    assert(text.includes('缩略图缓存'), '缺少缩略图缓存占用')
    assert(text.includes('小文件缓存'), '缺少小文件缓存占用')
    assert(text.includes('目录缓存'), '缺少目录缓存占用')
    assert(
      await panel.locator('.dragon-cache-pie svg[aria-label="本地缓存分布图"]').isVisible(),
      '缺少缓存占用饼图',
    )
    assert(
      (await panel.locator('.dragon-cache-pie-legend-item').count()) > 0,
      '饼图缺少分类图例',
    )
    for (const label of [
      '目录列表',
      '缩略图',
      '文本、代码与网页',
      'Word 文档',
      'Excel 表格',
      'PDF 文档',
      '图片',
      '音乐 / 音频',
      '视频',
      '压缩包',
    ]) {
      assert(await checkboxIn(panel, label).isVisible(), `缺少缓存类型选项：${label}`)
    }
    for (const label of ['清空缩略图', '清空小文件', '清空目录缓存']) {
      assert(
        await panel.getByRole('button', { name: label, exact: true }).isVisible(),
        `缺少清空按钮：${label}`,
      )
    }
    assert(
      (await panel.getByRole('button', { name: '清空本地缓存' }).count()) === 0,
      '不应再提供清空全部缓存按钮',
    )
    return '面板控件齐全'
  })

  await step('分开清理：仅清空小文件，缩略图与目录缓存保留', async () => {
    await confirmPopconfirm(page, '清空小文件')
    const snap = await waitForSnapshot(
      page,
      (value) => categoryKeys(value, 'file').length === 0,
      8000,
      '小文件缓存清空',
    )
    assert(categoryKeys(snap, 'thumb').length > 0, '清空小文件时误删了缩略图缓存')
    assert(snap.dirKeys.includes(dirKeyFor(folderPath)), '清空小文件时误删了目录缓存')
    return `保留缩略图 ${categoryKeys(snap, 'thumb').length} 项`
  })

  await step('分开清理：仅清空缩略图，目录缓存保留', async () => {
    await confirmPopconfirm(page, '清空缩略图')
    const snap = await waitForSnapshot(
      page,
      (value) => categoryKeys(value, 'thumb').length === 0,
      8000,
      '缩略图缓存清空',
    )
    assert(snap.dirKeys.includes(dirKeyFor(folderPath)), '清空缩略图时误删了目录缓存')
    assert(categoryKeys(snap, 'file').length === 0, '清空缩略图后出现小文件缓存')
    return '目录缓存保留'
  })

  await step('分开清理：仅清空目录缓存', async () => {
    await confirmPopconfirm(page, '清空目录缓存')
    const snap = await waitForSnapshot(
      page,
      (value) => value.dirKeys.length === 0,
      8000,
      '目录缓存清空',
    )
    return `剩余内容缓存 ${snap.cacheKeys.length} 项`
  })

  // ========== 6. 缓存类型开关 ==========
  await step('关闭“文本、代码与网页”缓存：清理该类缓存、缩略图保留，且不再写入', async () => {
    await closeSettings(page)
    await ensureListView(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 12_000 })
    // 重新生成文本缓存
    await row(page, noteName).locator('.dragon-file-name').click()
    await page.locator('.dragon-text-viewer').waitFor({ timeout: 10_000 })
    await page.getByText(NOTE_V2).first().waitFor({ timeout: 10_000 })
    await closePreview(page)
    await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'text', `${folderPath}/${noteName}`).length > 0,
      10_000,
      '文本缓存重新生成',
    )
    panel = await openCacheSettings(page)
    await checkboxIn(panel, '文本、代码与网页').click()
    await waitUntil(
      async () => {
        const prefs = await readPrefs(page)
        return prefs?.fileTypes?.text === false
      },
      5000,
      100,
      '设置关闭文本缓存',
    )
    const snap = await waitForSnapshot(
      page,
      (value) =>
        value.metaKeys.every((key) => {
          const meta = value.meta[key]
          return !(meta?.category === 'file' && meta?.group === 'text')
        }),
      8000,
      '文本类缓存清空',
    )
    assert(snap.dirKeys.length > 0, '关闭文本缓存时误删目录缓存')
    assert(await checkboxIn(panel, 'Word 文档').isChecked(), 'Word 文档开关不应受影响')
    await closeSettings(page)
    await ensureListView(page)

    net.fileRequests.length = 0
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 12_000 })
    await row(page, noteName).locator('.dragon-file-name').click()
    await page.locator('.dragon-text-viewer').waitFor({ timeout: 10_000 })
    await page.getByText(NOTE_V2).first().waitFor({ timeout: 10_000 })
    await closePreview(page)
    await sleep(400)
    const after = await cacheSnapshot(page)
    assert(
      fileKeysFor(after, 'text', `${folderPath}/${noteName}`).length === 0,
      '关闭文本缓存后仍写入缓存',
    )
    assert(net.fileRequests.some((item) => item.path === `${folderPath}/${noteName}`), '关闭文本缓存后应走网络请求')
    return '仅文本类停止缓存'
  })

  await step('重新开启文本缓存并验证设置持久化', async () => {
    panel = await openCacheSettings(page)
    await checkboxIn(panel, '文本、代码与网页').click()
    await waitUntil(
      async () => {
        const prefs = await readPrefs(page)
        return prefs?.fileTypes?.text === true
      },
      5000,
      100,
      '重新开启文本缓存',
    )
    await closeSettings(page)
    await ensureListView(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 12_000 })
    await row(page, noteName).locator('.dragon-file-name').click()
    await page.locator('.dragon-text-viewer').waitFor({ timeout: 10_000 })
    await page.getByText(NOTE_V2).first().waitFor({ timeout: 10_000 })
    await closePreview(page)
    await waitForSnapshot(
      page,
      (value) => fileKeysFor(value, 'text', `${folderPath}/${noteName}`).length > 0,
      10_000,
      '重新开启后缓存恢复写入',
    )
    panel = await openCacheSettings(page)
    assert(await checkboxIn(panel, '文本、代码与网页').isChecked(), '刷新后开关状态未保留')
    const prefs = await readPrefs(page)
    assert(
      prefs &&
        typeof prefs.cacheListings === 'boolean' &&
        typeof prefs.cacheThumbnails === 'boolean' &&
        typeof prefs.fileTypes === 'object',
      '缓存类型设置未持久化',
    )
    await closeSettings(page)
    return '开关已持久化'
  })

  await step('关闭目录列表缓存：清空目录缓存且不再写入，重新开启后恢复', async () => {
    panel = await openCacheSettings(page)
    await checkboxIn(panel, '目录列表').click()
    await waitUntil(
      async () => (await cacheSnapshot(page)).dirKeys.length === 0,
      8000,
      120,
      '关闭目录缓存后清空',
    )
    await closeSettings(page)
    await ensureListView(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 12_000 })
    await sleep(400)
    assert((await cacheSnapshot(page)).dirKeys.length === 0, '关闭目录缓存后仍写入目录缓存')
    panel = await openCacheSettings(page)
    await checkboxIn(panel, '目录列表').click()
    await waitUntil(
      async () => {
        const prefs = await readPrefs(page)
        return prefs?.cacheListings === true
      },
      5000,
      100,
      '重新开启目录缓存',
    )
    await closeSettings(page)
    await ensureListView(page)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await row(page, noteName).waitFor({ timeout: 12_000 })
    await waitUntil(
      async () => (await cacheSnapshot(page)).dirKeys.length > 0,
      8000,
      120,
      '重新开启后目录缓存恢复写入',
    )
    return '目录缓存开关生效'
  })

  check('整个过程无页面异常', pageErrors.length === 0, pageErrors.join(' | '))
} finally {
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
