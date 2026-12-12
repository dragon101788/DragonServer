import { createRequire } from 'node:module'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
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
