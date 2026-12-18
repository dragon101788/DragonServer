/**
 * 多客户端互联冒烟测试（浏览器 + 模拟 Windows 桌面端 localFs）：
 * 1. 两台“设备”（模拟桌面端被访问方 + 浏览器访问方）同账号上线
 * 2. 桌面端在设置里添加共享目录
 * 3. 浏览器端从文件管理器「远程设备」进入：浏览目录、文本预览、上传、新建文件夹、删除
 * 4. 第三台模拟桌面端设备通过 WebRTC P2P 直连访问并验证设置面板显示「P2P 直连」
 */

import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const username = process.env.TEST_USER || 'guest'
const password = process.env.TEST_PASS || 'guest'
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const suffix = Date.now()
const readmeText = `hello from mock pc ${suffix}`
const uploadName = `p2p-upload-${suffix}.txt`
const uploadContent = `uploaded through p2p ${suffix}\n${'u'.repeat(1300 * 1024)}`
const folderName = `p2p-dir-${suffix}`
const copyName = `p2p-copy-${suffix}.txt`
const copyContent = `copied from cloud to remote ${suffix}
${'x'.repeat(700 * 1024)}`

function mockDesktopScript(readmeText) {
  const dirs = new Map()
  const files = new Map()
  const stats = {
    reads: 0,
    readActive: 0,
    readMax: 0,
    writes: 0,
    writeActive: 0,
    writeMax: 0,
  }
  const norm = (value) => {
    const text = String(value ?? '').replace(/\//g, '\\')
    if (/^[A-Za-z]:\\?$/.test(text)) return `${text.slice(0, 2)}\\`
    return text.replace(/\\+$/, '')
  }
  const keyOf = (value) => norm(value).toLowerCase()
  const mimeOf = (file) => {
    const ext = file.toLowerCase().split('.').pop()
    if (ext === 'txt') return 'text/plain; charset=utf-8'
    if (ext === 'md') return 'text/markdown; charset=utf-8'
    if (ext === 'png') return 'image/png'
    if (ext === 'json') return 'application/json'
    return 'application/octet-stream'
  }
  const addDir = (path) => {
    dirs.set(keyOf(path), norm(path))
  }
  const addFile = (path, content) => {
    const bytes = new TextEncoder().encode(content)
    files.set(keyOf(path), { path: norm(path), data: bytes, mtime: Date.now() })
  }
  const stat = async (input) => {
    const path = norm(input)
    const key = keyOf(path)
    if (dirs.has(key)) {
      return { name: path.split('\\').pop() || path, path, dir: true, size: 0, mtime: Date.now(), mime: 'httpd/unix-directory' }
    }
    const file = files.get(key)
    if (file) {
      return { name: file.path.split('\\').pop(), path: file.path, dir: false, size: file.data.length, mtime: file.mtime, mime: mimeOf(file.path) }
    }
    throw new Error(`[ENOENT] 文件或文件夹不存在: ${path}`)
  }
  const list = async (input) => {
    const path = norm(input)
    const key = keyOf(path)
    if (!dirs.has(key)) throw new Error(`[ENOENT] 目录不存在: ${path}`)
    const prefix = `${key}\\`
    const out = []
    for (const [dirKey, dirPath] of dirs) {
      if (!dirKey.startsWith(prefix)) continue
      const rest = dirKey.slice(prefix.length)
      if (!rest || rest.includes('\\')) continue
      out.push({ name: dirPath.split('\\').pop(), path: dirPath, dir: true, size: 0, mtime: Date.now(), mime: 'httpd/unix-directory' })
    }
    for (const [fileKey, file] of files) {
      if (!fileKey.startsWith(prefix)) continue
      const rest = fileKey.slice(prefix.length)
      if (!rest || rest.includes('\\')) continue
      out.push({ name: file.path.split('\\').pop(), path: file.path, dir: false, size: file.data.length, mtime: file.mtime, mime: mimeOf(file.path) })
    }
    return { entries: out }
  }
  const write = async (input, offset, data) => {
    const path = norm(input)
    const key = keyOf(path)
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    stats.writes += 1
    stats.writeActive += 1
    stats.writeMax = Math.max(stats.writeMax, stats.writeActive)
    try {
      let file = files.get(key)
      if (!file) {
        file = { path, data: new Uint8Array(0), mtime: Date.now() }
        files.set(key, file)
      }
      if (offset === 0) {
        const copy = new Uint8Array(bytes.length)
        copy.set(bytes)
        file.data = copy
      } else {
        if (offset > file.data.length + 1) throw new Error('[EINVAL] 写入位置超出文件范围')
        const next = new Uint8Array(Math.max(file.data.length, offset + bytes.length))
        next.set(file.data)
        next.set(bytes, offset)
        file.data = next
      }
      file.mtime = Date.now()
    } finally {
      stats.writeActive -= 1
    }
  }
  const remove = async (input) => {
    const key = keyOf(input)
    if (dirs.has(key)) {
      const prefix = `${key}\\`
      for (const fileKey of [...files.keys()]) {
        if (fileKey.startsWith(prefix)) files.delete(fileKey)
      }
      for (const dirKey of [...dirs.keys()]) {
        if (dirKey.startsWith(prefix)) dirs.delete(dirKey)
      }
      dirs.delete(key)
      return { permanent: true }
    }
    if (files.has(key)) {
      files.delete(key)
      return { permanent: true }
    }
    throw new Error(`[ENOENT] 文件不存在: ${input}`)
  }
  const noop = async () => {}
  const copyEntry = async (input, targetInput) => {
    const fromKey = keyOf(input)
    const toKey = keyOf(targetInput)
    if (dirs.has(fromKey)) {
      addDir(targetInput)
      const prefix = `${fromKey}\\`
      for (const [dirKey, dirPath] of [...dirs]) {
        if (!dirKey.startsWith(prefix)) continue
        addDir(`${norm(targetInput)}\\${dirPath.slice(norm(input).length + 1)}`)
      }
      for (const [, file] of [...files]) {
        if (!keyOf(file.path).startsWith(prefix)) continue
        addFile(`${norm(targetInput)}\\${file.path.slice(norm(input).length + 1)}`, new TextDecoder().decode(file.data))
      }
      return
    }
    const file = files.get(fromKey)
    if (!file) throw new Error(`[ENOENT] 文件不存在: ${input}`)
    addFile(targetInput, new TextDecoder().decode(file.data))
  }
  const moveEntry = async (input, targetInput) => {
    await copyEntry(input, targetInput)
    await remove(input)
  }
  const localFs = {
    roots: async () => ({ quick: [], drives: [{ id: 'C:', label: '系统', kind: 'fixed', size: 0, free: 0 }], network: [] }),
    list,
    stat,
    search: async (input, query) => {
      const needle = String(query || '').trim().toLowerCase()
      const prefix = `${keyOf(input)}\\`
      const out = []
      for (const [dirKey, dirPath] of dirs) {
        if (!dirKey.startsWith(prefix)) continue
        const name = dirPath.split('\\').pop()
        if (name.toLowerCase().includes(needle)) out.push(await stat(dirPath))
      }
      for (const [fileKey, file] of files) {
        if (!fileKey.startsWith(prefix)) continue
        const name = file.path.split('\\').pop()
        if (name.toLowerCase().includes(needle)) out.push(await stat(file.path))
      }
      return { entries: out }
    },
    thumb: async () => ({
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      mime: 'image/png',
    }),
    mkdir: async (input) => {
      addDir(input)
    },
    read: async (input, offset, length) => {
      const file = files.get(keyOf(input))
      if (!file) throw new Error(`[ENOENT] 文件不存在: ${input}`)
      stats.reads += 1
      stats.readActive += 1
      stats.readMax = Math.max(stats.readMax, stats.readActive)
      try {
        // 模拟磁盘/网络延迟，便于观察分块流水线的并发窗口。
        await new Promise((resolve) => setTimeout(resolve, 12))
        return file.data.slice(Number(offset), Number(offset) + Number(length))
      } finally {
        stats.readActive -= 1
      }
    },
    write,
    rename: async (input, newName) => {
      const file = files.get(keyOf(input))
      if (!file) throw new Error('[ENOENT] 文件不存在')
      const target = `${norm(input).slice(0, norm(input).lastIndexOf('\\') + 1)}${newName}`
      files.delete(keyOf(input))
      files.set(keyOf(target), { ...file, path: target })
      return { path: target }
    },
    remove,
    move: moveEntry,
    replace: async (input, targetInput) => {
      const file = files.get(keyOf(input))
      if (!file) throw new Error('[ENOENT] 文件不存在')
      const target = norm(targetInput)
      files.delete(keyOf(input))
      files.set(keyOf(target), { ...file, path: target, mtime: Date.now() })
    },
    copy: copyEntry,
    open: noop,
    chooseDirectory: async () => 'C:\\Shared',
    startDrag: async () => ({ ok: false }),
    reveal: () => {},
    listNetwork: async () => [],
    addNetwork: async () => [],
    removeNetwork: async () => [],
  }
  addDir('C:\\Shared')
  addDir('C:\\Shared\\docs')
  addDir('C:\\Shared\\docs\\sub')
  addDir('C:\\Shared\\upload')
  addDir('C:\\Other')
  addFile('C:\\Other\\other.txt', 'other share file')
  addFile('C:\\Shared\\docs\\readme.txt', readmeText)
  addFile('C:\\Shared\\docs\\big.txt', 'B'.repeat(1300 * 1024))
  addFile('C:\\Shared\\docs\\pic.png', 'png')
  addFile('C:\\Shared\\docs\\sub\\note.md', '# note')
  Object.defineProperty(window, 'dragonDesktop', {
    value: { isDesktop: true, localFs },
    configurable: true,
  })
  window.__mockFs = {
    listFiles: () =>
      Array.from(files.values()).map((file) => ({
        path: file.path,
        content: new TextDecoder().decode(file.data),
      })),
    dirs: () => Array.from(dirs.values()),
    stats: () => ({ ...stats }),
  }
}

const loginResponse = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username, password }),
})
if (!loginResponse.ok) {
  throw new Error(`登录失败：HTTP ${loginResponse.status}`)
}
const { access_token: token } = await loginResponse.json()
const authHeaders = { Authorization: `Bearer ${token}` }

async function api(path) {
  const response = await fetch(`${base}${path}`, { headers: authHeaders })
  if (!response.ok) throw new Error(`API ${path} 失败：HTTP ${response.status}`)
  return response.json()
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`)
}

const tableRow = (page, text) => page.locator('.dragon-list-row', { hasText: text }).first()
const openMore = async (page) => {
  await page.getByRole('button', { name: '更多', exact: true }).first().click()
  await page.waitForSelector('.ant-dropdown:visible')
}
const menuItem = (page, text) =>
  page.locator('.ant-dropdown:visible').getByText(text, { exact: true }).last()
// 设备互联设置入口已移到左上角来源切换面板里。
const openP2PSettings = async (page) => {
  await page.locator('.dragon-crumb-home').first().click()
  await page.locator('.dragon-source-manage').click()
}

const browser = await chromium.launch({ headless: true, executablePath: chromePath })
const pageErrors = []
const tmp = mkdtempSync(join(tmpdir(), 'dragon-p2p-smoke-'))
let contextProvider
let contextAccessor
let contextP2P
const createdDeviceIds = []
try {
  // 被访问方：模拟 Windows 桌面客户端
  contextProvider = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  await contextProvider.addInitScript(mockDesktopScript, readmeText)
  const providerPage = await contextProvider.newPage()
  providerPage.on('pageerror', (error) => pageErrors.push(`provider: ${error}`))

  // 访问方：普通浏览器（强制走主服务器中继）
  contextAccessor = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  const accessorPage = await contextAccessor.newPage()
  accessorPage.on('pageerror', (error) => pageErrors.push(`accessor: ${error}`))

  const openFiles = async (page, label) => {
    await page.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
      waitUntil: 'domcontentloaded',
    })
    await page.waitForSelector('.dragon-list', { timeout: 20_000 })
    console.log(`✓ ${label} 已登录并加载文件管理器`)
  }
  await openFiles(providerPage, '模拟桌面端')
  await openFiles(accessorPage, '浏览器访问端')

  // 1. 模拟桌面端在设置中配置共享目录
  const readIdentity = (page) =>
    page.evaluate(() => {
      const raw = Object.entries(localStorage).find(([key]) => key.startsWith('dragon.p2p.identity:'))
      return raw ? JSON.parse(raw[1]) : null
    })
  await waitFor(
    async () => {
      const me = await readIdentity(providerPage)
      return Boolean(me?.deviceId)
    },
    8000,
    '桌面端注册设备',
  )
  const providerDeviceId = (await readIdentity(providerPage)).deviceId
  const accessorDeviceId = await waitFor(
    async () => {
      const me = await readIdentity(accessorPage)
      return me?.deviceId || null
    },
    8000,
    '浏览器端注册设备',
  )
  createdDeviceIds.push(providerDeviceId, accessorDeviceId)
  await openP2PSettings(providerPage)
  await providerPage.getByRole('button', { name: '添加共享文件夹' }).waitFor({ timeout: 10_000 })
  await providerPage.getByRole('button', { name: '添加共享文件夹' }).click()
  await providerPage.getByText('C:\\Shared', { exact: false }).first().waitFor({ timeout: 10_000 })
  console.log('✓ 模拟桌面端添加共享目录 C:\\Shared')

  // 关闭设置抽屉
  await providerPage.locator('.ant-drawer-close').first().click().catch(() => {})
  await providerPage.keyboard.press('Escape')
  await providerPage.waitForTimeout(300)

  // 2. 等两台设备都上线，且共享目录已生效
  const peers = await waitFor(
    async () => {
      const devices = (await api('/api/p2p/devices')).devices || []
      const desktop = devices.find((item) => item.id === providerDeviceId)
      const web = devices.find((item) => item.id === accessorDeviceId)
      if (!desktop || !web || !desktop.online || !web.online) return null
      const peerData = await api('/api/p2p/peers')
      const target = (peerData.devices || []).find((item) => item.id === desktop.id)
      if (!target || !target.online || !(target.access || []).length) return null
      return { desktop, web, target }
    },
    15_000,
    '设备上线与共享目录同步',
  )
  console.log(`✓ 设备上线：桌面端 ${peers.desktop.id} / 访问端 ${peers.web.id}`)
  const accessId = peers.target.access[0].id
  const docsRemote = `/_remote/${peers.desktop.id}/${accessId}/docs`

  // 3. 浏览器访问端：目录树「远程设备」→ 桌面端 → Shared → docs → 文本预览
  await accessorPage.locator('.dragon-tree-row', { hasText: '远程设备' }).first().click()
  await tableRow(accessorPage, '我的电脑').waitFor({ timeout: 15_000 })
  await tableRow(accessorPage, '我的电脑').locator('.dragon-file-name').click()
  await tableRow(accessorPage, 'Shared').waitFor({ timeout: 15_000 })
  await tableRow(accessorPage, 'Shared').locator('.dragon-file-name').click()
  await tableRow(accessorPage, 'docs').waitFor({ timeout: 15_000 })
  await tableRow(accessorPage, 'upload').waitFor({ timeout: 15_000 })
  console.log('✓ 远程设备目录浏览')

  await tableRow(accessorPage, 'docs').locator('.dragon-file-name').click()
  await tableRow(accessorPage, 'readme.txt').waitFor({ timeout: 15_000 })
  await tableRow(accessorPage, 'readme.txt').locator('.dragon-file-name').click()
  await accessorPage.waitForFunction(
    (text) => document.querySelector('.dragon-text-viewer')?.textContent?.includes(text),
    readmeText,
    { timeout: 20_000 },
  )
  console.log('✓ 远程文本预览（经主服务器中继）')
  await accessorPage.keyboard.press('Escape')
  await accessorPage.waitForTimeout(300)

  // 3.1 远程 Range 流式读取（Service Worker 走 P2P 隧道分块读取）
  const streamUrl = `${base}/files/__dragon_remote_stream__?path=${encodeURIComponent(`${docsRemote}/readme.txt`)}`
  const streamResult = await waitFor(
    async () => {
      const value = await accessorPage
        .evaluate(async (url) => {
          if (!('serviceWorker' in navigator)) return null
          if (!navigator.serviceWorker.controller) return null
          const response = await fetch(url, { headers: { Range: 'bytes=0-5' } })
          return {
            status: response.status,
            contentRange: response.headers.get('content-range'),
            text: await response.text(),
          }
        }, streamUrl)
        .catch(() => null)
      return value && value.status === 206 ? value : null
    },
    15_000,
    '远程 Range 流式读取',
  )
  if (streamResult.text !== readmeText.slice(0, 6)) throw new Error('远程 Range 流读取内容不一致')
  if (!streamResult.contentRange?.startsWith('bytes 0-5/')) {
    throw new Error(`远程 Range 响应头错误: ${streamResult.contentRange}`)
  }
  console.log('✓ 远程 Range 流式读取')

  // 3.1.1 远程大 Range 流式读取：验证分块读取流水线并发
  const bigStreamUrl = `${base}/files/__dragon_remote_stream__?path=${encodeURIComponent(`${docsRemote}/big.txt`)}`
  const bigRangeResult = await waitFor(
    async () => {
      const value = await accessorPage
        .evaluate(async (url) => {
          if (!('serviceWorker' in navigator)) return null
          if (!navigator.serviceWorker.controller) return null
          const response = await fetch(url, { headers: { Range: 'bytes=0-1299999' } })
          const text = await response.text()
          return {
            status: response.status,
            length: text.length,
            head: text.slice(0, 4),
          }
        }, bigStreamUrl)
        .catch(() => null)
      return value && value.status === 206 && value.length === 1300000 ? value : null
    },
    20_000,
    '远程大 Range 流式读取',
  )
  if (bigRangeResult.head !== 'BBBB') throw new Error('远程大 Range 流内容不一致')
  const readStats = await providerPage.evaluate(() => window.__mockFs.stats())
  if (readStats.readMax < 2) {
    throw new Error(`远程读取未启用分块流水线并发：${JSON.stringify(readStats)}`)
  }
  console.log(`✓ 远程读取分块流水线（并发峰值 ${readStats.readMax}）`)

  // 3.2 远程缩略图：列表行加载远端生成的图片
  await accessorPage.waitForFunction(
    () => {
      const rows = Array.from(document.querySelectorAll('.dragon-list-row'))
      const row = rows.find((item) => item.textContent?.includes('pic.png'))
      const image = row?.querySelector('img')
      return Boolean(image && image.complete && image.naturalWidth > 0)
    },
    null,
    { timeout: 15_000 },
  )
  console.log('✓ 远程缩略图')

  // 3.3 远程搜索
  await accessorPage.getByRole('button', { name: '搜索', exact: true }).click()
  await accessorPage.getByPlaceholder('在当前目录搜索…').fill('note')
  await accessorPage.getByPlaceholder('在当前目录搜索…').press('Enter')
  await tableRow(accessorPage, 'note.md').waitFor({ timeout: 15_000 })
  console.log('✓ 远程搜索')
  await accessorPage.keyboard.press('Escape')
  await accessorPage.waitForTimeout(300)

  // 4. 上传 / 新建文件夹 / 删除（在共享目录 upload 下）
  await accessorPage.evaluate(
    (hash) => {
      window.location.hash = hash
    },
    `#/_remote/${peers.desktop.id}/${accessId}/upload`,
  )
  await accessorPage.waitForFunction(
    () => window.location.hash.includes('/upload'),
    null,
    { timeout: 5000 },
  )
  await accessorPage.waitForTimeout(600)

  const uploadPath = join(tmp, uploadName)
  writeFileSync(uploadPath, uploadContent, 'utf8')
  await accessorPage.locator('input[type=file]').nth(0).setInputFiles(uploadPath)
  await tableRow(accessorPage, uploadName).waitFor({ timeout: 20_000 })

  const written = await waitFor(
    async () => {
      const filesInMock = await providerPage.evaluate(() => window.__mockFs.listFiles())
      return filesInMock.find((item) => item.path === `C:\\Shared\\upload\\${uploadName}`)
    },
    10_000,
    '上传文件写入被访问端',
  )
  if (written.content !== uploadContent) throw new Error('上传内容不一致')
  const uploadStats = await providerPage.evaluate(() => window.__mockFs.stats())
  if (uploadStats.writes < 3) {
    throw new Error(`远程上传未按分块流水线写入：${JSON.stringify(uploadStats)}`)
  }
  console.log('✓ 远程上传写入被访问端（多块流水线顺序写入）')

  await openMore(accessorPage)
  await accessorPage
    .locator('.ant-dropdown:visible')
    .getByText('新建文件夹', { exact: true })
    .click()
  await accessorPage.getByPlaceholder('文件夹名称').fill(folderName)
  await accessorPage
    .locator('.ant-modal-footer')
    .getByRole('button', { name: /创\s*建/ })
    .click()
  await tableRow(accessorPage, folderName).waitFor({ timeout: 15_000 })
  const folderCreated = await waitFor(
    async () => {
      const dirList = await providerPage.evaluate(() => window.__mockFs.dirs())
      return dirList.some((item) => item.toLowerCase() === `c:\\shared\\upload\\${folderName}`.toLowerCase())
    },
    8000,
    '远程新建文件夹',
  )
  if (!folderCreated) throw new Error('远程新建文件夹未写入')
  console.log('✓ 远程新建文件夹')

  const uploadRow = tableRow(accessorPage, uploadName)
  await uploadRow.getByRole('button', { name: '更多操作' }).click()
  await menuItem(accessorPage, '删除').click()
  await accessorPage
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await uploadRow.waitFor({ state: 'detached', timeout: 15_000 })
  await waitFor(
    async () => {
      const filesInMock = await providerPage.evaluate(() => window.__mockFs.listFiles())
      return !filesInMock.some((item) => item.path === `C:\\Shared\\upload\\${uploadName}`)
    },
    8000,
    '远程删除文件',
  )
  console.log('✓ 远程删除文件')

  // 4.1 云盘 → 远程设备：复制粘贴（跨后端传输，经 P2P 隧道分块写入）
  const cloudPut = await fetch(`${base}/WEBDAV/${encodeURIComponent(copyName)}`, {
    method: 'PUT',
    headers: { ...authHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
    body: copyContent,
  })
  if (!cloudPut.ok) throw new Error(`创建云盘测试文件失败：HTTP ${cloudPut.status}`)
  await accessorPage.evaluate(() => {
    window.location.hash = '#/'
  })
  await tableRow(accessorPage, copyName).waitFor({ timeout: 15_000 })
  await tableRow(accessorPage, copyName).getByRole('button', { name: '更多操作' }).click()
  await menuItem(accessorPage, '复制').click()
  await accessorPage.evaluate(
    (hash) => {
      window.location.hash = hash
    },
    `#/_remote/${peers.desktop.id}/${accessId}/upload`,
  )
  await tableRow(accessorPage, folderName).waitFor({ timeout: 15_000 })
  await accessorPage.keyboard.press('Control+v')
  await tableRow(accessorPage, copyName).waitFor({ timeout: 20_000 })
  const copied = await waitFor(
    async () => {
      const filesInMock = await providerPage.evaluate(() => window.__mockFs.listFiles())
      return filesInMock.find((item) => item.path === `C:\\Shared\\upload\\${copyName}`)
    },
    10_000,
    '云盘文件复制到远程设备',
  )
  if (copied.content !== copyContent) throw new Error('复制到远程设备的内容不一致')
  await fetch(`${base}/WEBDAV/${encodeURIComponent(copyName)}`, {
    method: 'DELETE',
    headers: authHeaders,
  }).catch(() => {})
  console.log('✓ 云盘文件复制到远程设备')

  // 4.2 远程设备内部重命名 / 复制
  const renamedFolder = `${folderName}-r`
  await tableRow(accessorPage, folderName).getByRole('button', { name: '更多操作' }).click()
  await menuItem(accessorPage, '重命名').click()
  await accessorPage.getByPlaceholder('新名称').fill(renamedFolder)
  await accessorPage
    .locator('.ant-modal-footer')
    .getByRole('button', { name: /保\s*存/ })
    .click()
  await tableRow(accessorPage, renamedFolder).waitFor({ timeout: 15_000 })
  await waitFor(
    async () => {
      const dirList = await providerPage.evaluate(() => window.__mockFs.dirs())
      return dirList.some((item) => item === `C:\\Shared\\upload\\${renamedFolder}`)
    },
    10_000,
    '远程重命名',
  )
  console.log('✓ 远程重命名')

  await tableRow(accessorPage, renamedFolder).getByRole('button', { name: '更多操作' }).click()
  await menuItem(accessorPage, '复制').click()
  await accessorPage.keyboard.press('Control+v')
  const copiedFolder = `${renamedFolder} (1)`
  await tableRow(accessorPage, copiedFolder).waitFor({ timeout: 15_000 })
  await waitFor(
    async () => {
      const dirList = await providerPage.evaluate(() => window.__mockFs.dirs())
      return dirList.some((item) => item === `C:\\Shared\\upload\\${copiedFolder}`)
    },
    10_000,
    '远程内部复制',
  )
  console.log('✓ 远程设备内部复制')

  // 5. 浏览器端设置面板：显示可访问设备与中继传输标记
  await openP2PSettings(accessorPage)
  await accessorPage.getByText('可访问的设备', { exact: true }).waitFor({ timeout: 10_000 })
  await accessorPage.getByText('Shared', { exact: false }).first().waitFor({ timeout: 10_000 })
  await accessorPage.getByText('主服务器中继', { exact: true }).first().waitFor({ timeout: 10_000 })
  console.log('✓ 浏览器端经主服务器中继')
  await accessorPage.locator('.ant-drawer-close').first().click().catch(() => {})
  await accessorPage.keyboard.press('Escape')
  await accessorPage.waitForTimeout(300)

  // 6. 第三台“桌面端”访问方：应优先 WebRTC P2P 直连
  contextP2P = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  await contextP2P.addInitScript(mockDesktopScript, readmeText)
  const p2pPage = await contextP2P.newPage()
  p2pPage.on('pageerror', (error) => pageErrors.push(`p2p: ${error}`))
  await p2pPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await p2pPage.waitForSelector('.dragon-list', { timeout: 20_000 })

  const p2pDeviceId = await waitFor(
    async () => {
      const me = await readIdentity(p2pPage)
      return me?.deviceId || null
    },
    10_000,
    'P2P 访问端设备注册',
  )
  createdDeviceIds.push(p2pDeviceId)
  const p2pDevice = await waitFor(
    async () => {
      const devices = (await api('/api/p2p/devices')).devices || []
      const device = devices.find((item) => item.id === p2pDeviceId)
      return device && device.online ? device : null
    },
    10_000,
    'P2P 访问端设备上线',
  )
  await p2pPage.evaluate((hash) => {
    window.location.hash = hash
  }, `#/_remote/${peers.desktop.id}/${accessId}/docs`)
  await tableRow(p2pPage, 'readme.txt').waitFor({ timeout: 20_000 })
  await tableRow(p2pPage, 'readme.txt').locator('.dragon-file-name').dblclick()
  await p2pPage.waitForFunction(
    (text) => document.querySelector('.dragon-text-viewer')?.textContent?.includes(text),
    readmeText,
    { timeout: 20_000 },
  )
  await p2pPage.keyboard.press('Escape')
  await openP2PSettings(p2pPage)
  await p2pPage.getByText('P2P 直连', { exact: true }).first().waitFor({ timeout: 10_000 })
  console.log(`✓ WebRTC P2P 直连（访问端 ${p2pDevice.id}）`)

  // 7. 远程下载队列：浏览器经中继分块读取，队列面板显示保存结果
  await accessorPage.evaluate((hash) => {
    window.location.hash = hash
  }, `#/_remote/${peers.desktop.id}/${accessId}/docs`)
  await tableRow(accessorPage, 'readme.txt').waitFor({ timeout: 15_000 })
  const downloadPromise = accessorPage.waitForEvent('download', { timeout: 30_000 })
  await tableRow(accessorPage, 'readme.txt').getByRole('button', { name: '更多操作' }).click()
  await menuItem(accessorPage, '下载').click()
  const download = await downloadPromise
  if (download.suggestedFilename() !== 'readme.txt') {
    throw new Error(`下载文件名错误: ${download.suggestedFilename()}`)
  }
  await accessorPage.getByText('下载队列', { exact: false }).first().waitFor({ timeout: 10_000 })
  await accessorPage
    .getByText('已保存到 浏览器下载目录', { exact: false })
    .first()
    .waitFor({ timeout: 15_000 })
  console.log('✓ 远程下载队列（进度/完成状态）')
  // 7.1 下载队列跨页面/刷新持久化：新开同源页面仍能看到已完成的下载记录
  const persistPage = await contextAccessor.newPage()
  persistPage.on('pageerror', (error) => pageErrors.push(`persist: ${error}`))
  await persistPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await persistPage.waitForSelector('.dragon-list', { timeout: 20_000 })
  await persistPage.getByText('下载队列', { exact: false }).first().waitFor({ timeout: 10_000 })
  await persistPage.getByText('readme.txt', { exact: false }).first().waitFor({ timeout: 10_000 })
  await persistPage.close()
  console.log('✓ 下载队列持久化')

  // 7.2 云盘文件下载也进入统一下载队列（浏览器 fetch 流式读取）
  const cloudDownloadName = `cloud-dl-${suffix}.txt`
  const cloudDownloadContent = `cloud download ${suffix}`
  const cloudDlPut = await fetch(`${base}/WEBDAV/${encodeURIComponent(cloudDownloadName)}`, {
    method: 'PUT',
    headers: { ...authHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
    body: cloudDownloadContent,
  })
  if (!cloudDlPut.ok) throw new Error(`创建云盘下载测试文件失败：HTTP ${cloudDlPut.status}`)
  const cloudPage = await contextAccessor.newPage()
  cloudPage.on('pageerror', (error) => pageErrors.push(`cloud-dl: ${error}`))
  await cloudPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await cloudPage.waitForSelector('.dragon-list', { timeout: 20_000 })
  await tableRow(cloudPage, cloudDownloadName).waitFor({ timeout: 15_000 })
  const cloudDownloadPromise = cloudPage.waitForEvent('download', { timeout: 30_000 })
  await tableRow(cloudPage, cloudDownloadName).getByRole('button', { name: '更多操作' }).click()
  await menuItem(cloudPage, '下载').click()
  const cloudDownload = await cloudDownloadPromise
  if (cloudDownload.suggestedFilename() !== cloudDownloadName) {
    throw new Error(`云盘下载文件名错误: ${cloudDownload.suggestedFilename()}`)
  }
  const cloudFilePath = await cloudDownload.path()
  if (readFileSync(cloudFilePath, 'utf8') !== cloudDownloadContent) {
    throw new Error('云盘下载内容不一致')
  }
  await cloudPage
    .locator('.upload-item', { hasText: cloudDownloadName })
    .getByText('已保存到 浏览器下载目录', { exact: false })
    .waitFor({ timeout: 15_000 })
  await cloudPage.close()
  await fetch(`${base}/WEBDAV/${encodeURIComponent(cloudDownloadName)}`, {
    method: 'DELETE',
    headers: authHeaders,
  }).catch(() => {})
  console.log('✓ 云盘文件下载统一队列')

  // 8. 上传同名文件：弹出冲突选择，选择覆盖后目标内容被替换
  await accessorPage.evaluate((hash) => {
    window.location.hash = hash
  }, `#/_remote/${peers.desktop.id}/${accessId}/upload`)
  await tableRow(accessorPage, folderName).waitFor({ timeout: 15_000 })
  const overwriteContent = `overwritten ${suffix}`
  const overwritePath = join(tmp, copyName)
  writeFileSync(overwritePath, overwriteContent, 'utf8')
  await accessorPage.locator('input[type=file]').nth(0).setInputFiles(overwritePath)
  await accessorPage
    .locator('.ant-modal-confirm-btns:visible')
    .getByRole('button', { name: /覆盖同名文件/ })
    .waitFor({ timeout: 10_000 })
  await accessorPage
    .locator('.ant-modal-confirm-btns:visible')
    .getByRole('button', { name: /覆盖同名文件/ })
    .click()
  await waitFor(
    async () => {
      const filesInMock = await providerPage.evaluate(() => window.__mockFs.listFiles())
      const file = filesInMock.find((item) => item.path === `C:\\Shared\\upload\\${copyName}`)
      return file && file.content === overwriteContent
    },
    15_000,
    '上传覆盖同名文件',
  )
  console.log('✓ 上传冲突提示与覆盖')

  // 9. 跨共享目录复制：把 upload 下的文件复制到另一个共享目录 C:\Other
  const providerIdentity = await readIdentity(providerPage)
  const deviceHeaders = {
    'Content-Type': 'application/json',
    'X-P2P-Device': providerIdentity.deviceId,
    'X-P2P-Token': providerIdentity.token,
  }
  const meResponse = await fetch(`${base}/api/p2p/me`, { headers: deviceHeaders })
  const meData = await meResponse.json()
  const shares = Array.isArray(meData.shares) ? meData.shares.slice() : []
  shares.push({ path: 'C:\\Other', label: 'Other', access: 'readwrite' })
  const sharesResponse = await fetch(`${base}/api/p2p/me/shares`, {
    method: 'PUT',
    headers: deviceHeaders,
    body: JSON.stringify({ shares }),
  })
  if (!sharesResponse.ok) throw new Error(`设置第二个共享目录失败：HTTP ${sharesResponse.status}`)
  const targetWithTwo = await waitFor(
    async () => {
      const peerData = await api('/api/p2p/peers')
      const target = (peerData.devices || []).find((item) => item.id === providerDeviceId)
      return target && (target.access || []).length >= 2 ? target : null
    },
    15_000,
    '第二个共享目录生效',
  )
  const otherAccess = targetWithTwo.access.find((item) => item.id !== accessId)
  // 等前端 peers 缓存（2 秒）过期，模拟刷新后看到新增共享目录。
  await accessorPage.waitForTimeout(2600)
  await tableRow(accessorPage, copyName).waitFor({ timeout: 15_000 })
  await tableRow(accessorPage, copyName).getByRole('button', { name: '更多操作' }).click()
  await menuItem(accessorPage, '复制').click()
  await accessorPage.evaluate((hash) => {
    window.location.hash = hash
  }, `#/_remote/${providerDeviceId}/${otherAccess.id}`)
  await tableRow(accessorPage, 'other.txt').waitFor({ timeout: 15_000 })
  await accessorPage.keyboard.press('Control+v')
  await tableRow(accessorPage, copyName).waitFor({ timeout: 25_000 })
  await waitFor(
    async () => {
      const filesInMock = await providerPage.evaluate(() => window.__mockFs.listFiles())
      const file = filesInMock.find((item) => item.path === `C:\\Other\\${copyName}`)
      return file && file.content === overwriteContent
    },
    15_000,
    '跨共享目录复制写入',
  )
  console.log('✓ 跨共享目录复制')

  const leftoverParts = await providerPage.evaluate(() =>
    window.__mockFs.listFiles().filter((item) => item.path.includes('.dragon-part-')),
  )
  if (leftoverParts.length) {
    throw new Error(`临时文件未清理：${leftoverParts.map((item) => item.path).join(', ')}`)
  }

  // 10. 上传队列持久化 + 云盘分段上传限速：上传中刷新页面后从 IndexedDB 恢复并完成
  const contextUpload = await browser.newContext({ viewport: { width: 1360, height: 900 } })
  const uploadPage = await contextUpload.newPage()
  uploadPage.on('pageerror', (error) => pageErrors.push(`upload-persist: ${error}`))
  await uploadPage.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await uploadPage.waitForSelector('.dragon-list', { timeout: 20_000 })
  const uploadDeviceId = await waitFor(
    async () => {
      const me = await readIdentity(uploadPage)
      return me?.deviceId || null
    },
    8000,
    '上传页注册设备',
  )
  createdDeviceIds.push(uploadDeviceId)
  await uploadPage.evaluate(() => localStorage.setItem('dragon.p2p.rateLimitKB', '1024'))
  const persistUploadName = `cloud-upload-${suffix}.bin`
  const persistUploadSize = 2 * 1024 * 1024 + 128 * 1024
  const persistUploadBuffer = Buffer.alloc(persistUploadSize)
  for (let index = 0; index < persistUploadSize; index += 1) {
    persistUploadBuffer[index] = index % 251
  }
  const persistUploadPath = join(tmp, persistUploadName)
  writeFileSync(persistUploadPath, persistUploadBuffer)
  await uploadPage.locator('input[type=file]').nth(0).setInputFiles(persistUploadPath)
  await uploadPage.locator('.upload-item', { hasText: persistUploadName }).waitFor({ timeout: 10_000 })
  await uploadPage.waitForTimeout(500)
  await uploadPage.reload({ waitUntil: 'domcontentloaded' })
  await uploadPage.waitForSelector('.dragon-list', { timeout: 20_000 })
  await uploadPage
    .locator('.upload-item', { hasText: persistUploadName })
    .waitFor({ timeout: 15_000 })
  await waitFor(
    async () => {
      const response = await fetch(`${base}/WEBDAV/${encodeURIComponent(persistUploadName)}`, {
        headers: authHeaders,
      }).catch(() => null)
      if (!response || !response.ok) return false
      const data = Buffer.from(await response.arrayBuffer())
      return data.length === persistUploadBuffer.length && data.equals(persistUploadBuffer)
    },
    45_000,
    '上传队列刷新后恢复并完成',
  )
  await uploadPage
    .locator('.upload-item.done', { hasText: persistUploadName })
    .waitFor({ timeout: 15_000 })
  await fetch(`${base}/WEBDAV/${encodeURIComponent(persistUploadName)}`, {
    method: 'DELETE',
    headers: authHeaders,
  }).catch(() => {})
  await contextUpload.close()
  console.log('✓ 上传队列持久化与云盘分段上传')

  if (pageErrors.length) {
    throw new Error(`页面运行时错误：\n${pageErrors.join('\n')}`)
  }
  console.log('P2P 冒烟测试全部通过')
} finally {
  await contextProvider?.close().catch(() => {})
  await contextAccessor?.close().catch(() => {})
  await contextP2P?.close().catch(() => {})
  await browser.close().catch(() => {})
  for (const deviceId of createdDeviceIds) {
    await fetch(`${base}/api/p2p/devices/${deviceId}`, { method: 'DELETE', headers: authHeaders }).catch(() => {})
  }
  rmSync(tmp, { recursive: true, force: true })
}
