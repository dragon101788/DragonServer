import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const client = require('../clipboard.js')

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const demo = `client-smoke-${Date.now()}`
const enc = encodeURIComponent

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
if (!login.ok) throw new Error(`登录失败: ${login.status}`)
const { access_token: token } = await login.json()

async function mkcol(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    method: 'MKCOL',
    headers: { Authorization: `Bearer ${token}` },
  })
  if (!response.ok && response.status !== 405) throw new Error(`MKCOL ${path} -> ${response.status}`)
}

async function exists(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    method: 'HEAD',
    headers: { Authorization: `Bearer ${token}` },
  })
  return response.ok
}

async function text(path) {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  return response.ok ? response.text() : ''
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const localRoot = mkdtempSync(join(tmpdir(), 'dragon-client-smoke-'))
const localFile = join(localRoot, 'a.txt')
const localFolder = join(localRoot, 'sub')
writeFileSync(localFile, 'hello-client')
mkdirSync(localFolder)
writeFileSync(join(localFolder, 'b.txt'), 'nested-client')

let tempRoot = ''
try {
  await mkcol(enc(demo))

  const first = await client.pastePaths({
    base,
    token,
    target: `/${demo}`,
    sources: [localFile, localFolder],
  })
  check('上传文件+文件夹', first.imported.length === 2 && first.failed.length === 0, JSON.stringify(first))
  check('上传文件内容', (await text(`${enc(demo)}/a.txt`)) === 'hello-client')
  check('上传嵌套文件', (await text(`${enc(demo)}/${enc('sub')}/b.txt`)) === 'nested-client')

  const second = await client.pastePaths({
    base,
    token,
    target: `/${demo}`,
    sources: [localFile, localFolder],
  })
  check('同名自动改名', second.imported.includes('a (1).txt') && second.imported.includes('sub (1)'), JSON.stringify(second))
  check('改名后文件存在', await exists(`${enc(demo)}/a (1).txt`))

  tempRoot = client.newTempRoot()
  const copied = await client.copyEntriesToTemp({
    base,
    token,
    entries: [{ path: `/${demo}/a.txt` }, { path: `/${demo}/sub` }],
    tempRoot,
  })
  check('下载两个顶层项', copied.paths.length === 2 && copied.failed.length === 0, JSON.stringify(copied))
  const localA = copied.paths.find((item) => item.endsWith('a.txt'))
  const localSub = copied.paths.find((item) => item.endsWith('sub'))
  check('下载文件内容', Boolean(localA) && readFileSync(localA, 'utf8') === 'hello-client')
  check(
    '下载文件夹内容',
    Boolean(localSub) && existsSync(join(localSub, 'b.txt')) && readFileSync(join(localSub, 'b.txt'), 'utf8') === 'nested-client',
  )

  const rejected = await client.pastePaths({
    base,
    token,
    target: '/',
    sources: [join(localRoot, 'missing.txt')],
  })
  check('不存在的源被拒绝', rejected.failed.length === 1 && rejected.imported.length === 0)

  // ---------- 进度与取消 ----------
  const bigRemoteName = 'big-download.bin'
  const bigRemoteSize = 4 * 1024 * 1024
  const bigPut = await fetch(`${base}/WEBDAV/${enc(demo)}/${enc(bigRemoteName)}`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
    body: Buffer.alloc(bigRemoteSize, 7),
  })
  check('创建下载进度测试文件', bigPut.ok)

  const progressEvents = []
  const progressRoot = client.newTempRoot()
  try {
    const downloaded = await client.copyEntriesToTemp({
      base,
      token,
      entries: [{ path: `/${demo}/${bigRemoteName}` }],
      tempRoot: progressRoot,
      onProgress: (info) => progressEvents.push(info),
    })
    const localBig = downloaded.paths[0]
    check(
      '下载进度事件',
      progressEvents.some((info) => info.phase === 'scan')
        && progressEvents.some((info) => info.phase === 'transfer')
        && progressEvents.at(-1)?.percent === 100,
      JSON.stringify(progressEvents.slice(0, 3)),
    )
    check(
      '下载大文件成功',
      downloaded.paths.length === 1
        && Boolean(localBig)
        && statSync(localBig).size === bigRemoteSize,
    )
  } finally {
    rmSync(progressRoot, { recursive: true, force: true })
  }

  const cancelRoot = client.newTempRoot()
  const downloadController = new AbortController()
  let cancelEvents = 0
  let downloadCanceled = false
  try {
    await client.copyEntriesToTemp({
      base,
      token,
      entries: [{ path: `/${demo}/${bigRemoteName}` }],
      tempRoot: cancelRoot,
      signal: downloadController.signal,
      onProgress: (info) => {
        cancelEvents += 1;
        if (info.phase === 'transfer' && !downloadController.signal.aborted) {
          downloadController.abort();
        }
      },
    })
  } catch (error) {
    downloadCanceled =
      error?.code === 'ABORTED'
      || error?.name === 'AbortError'
      || String(error?.message || '') === '已取消'
  } finally {
    rmSync(cancelRoot, { recursive: true, force: true })
  }
  check('下载取消抛出取消错误', downloadCanceled)
  check('下载取消前触发进度', cancelEvents > 0, `${cancelEvents} 次`)

  const uploadFile = join(localRoot, 'upload-progress.bin')
  writeFileSync(uploadFile, Buffer.alloc(512 * 1024, 3))
  const uploadEvents = []
  const uploaded = await client.pastePaths({
    base,
    token,
    target: `/${demo}`,
    sources: [uploadFile],
    onProgress: (info) => uploadEvents.push(info),
  })
  check(
    '上传进度事件',
    uploadEvents.some((info) => info.phase === 'scan')
      && uploadEvents.some((info) => info.phase === 'transfer')
      && uploadEvents.at(-1)?.percent === 100,
    JSON.stringify(uploadEvents.slice(0, 3)),
  )
  check('上传大文件成功', uploaded.imported.includes('upload-progress.bin'))

  const uploadCancelFile = join(localRoot, 'upload-cancel.bin')
  writeFileSync(uploadCancelFile, Buffer.alloc(24 * 1024 * 1024, 4))
  const uploadController = new AbortController()
  let uploadCancelTicks = 0
  let uploadTransferTicks = 0
  let uploadCancelSawTransfer = false
  const uploadCanceled = await client.pastePaths({
    base,
    token,
    target: `/${demo}`,
    sources: [uploadCancelFile],
    signal: uploadController.signal,
    onProgress: (info) => {
      uploadCancelTicks += 1;
      if (info.phase === 'transfer') {
        uploadTransferTicks += 1;
        uploadCancelSawTransfer = true;
        // 第 1 次是开始上传，第 2 次是首个数据块进度：此时中断上传。
        if (uploadTransferTicks >= 2 && !uploadController.signal.aborted) {
          uploadController.abort();
        }
      }
    },
  })
  check(
    '上传取消返回 canceled',
    uploadCanceled.canceled === true && uploadCanceled.imported.length === 0,
    JSON.stringify(uploadCanceled),
  )
  check('上传取消前进入传输阶段', uploadCancelSawTransfer, `${uploadCancelTicks} 次进度`)
  check('上传取消清理远端半截文件', !(await exists(`${enc(demo)}/upload-cancel.bin`)))
} finally {
  await fetch(`${base}/WEBDAV/${enc(demo)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => {})
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  rmSync(localRoot, { recursive: true, force: true })
}

const failed = checks.filter((item) => !item.ok)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过`)
if (failed.length) process.exitCode = 1
