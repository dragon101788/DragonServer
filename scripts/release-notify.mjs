import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

// 发布后通知客户端：
// 由各打包 / 发布脚本在产物落盘后调用，请求 8805 的 /api/client_update/notify，
// 向所有用户的「客户端更新」会话发布通知（WebSocket 实时推送给在线客户端）。
// - update_kind=ui：界面热更新，客户端自动热更新；
// - update_kind=desktop/android：客户端本体大更新，客户端弹窗让用户选择是否立即更新。
// 通知失败只打印警告，不影响发布产物本身。

function findPython(root) {
  const candidates = [
    process.env.DRAGON_PYTHON,
    join(root, '.venv', 'Scripts', 'python.exe'),
    join(root, '.venv', 'bin', 'python'),
    join(root, 'venv', 'Scripts', 'python.exe'),
    join(root, 'venv', 'bin', 'python'),
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return process.platform === 'win32' ? 'python' : 'python3'
}

function createToken(root) {
  const python = findPython(root)
  const admin = process.env.DRAGON_ADMIN_USER || 'dragon'
  const code = [
    'import os, sys',
    'sys.path.insert(0, os.getcwd())',
    'from src.account import create_access_token',
    "print(create_access_token({'username': sys.argv[1]}, expires_delta=5))",
  ].join('; ')
  return execFileSync(python, ['-c', code, admin], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  }).trim()
}

export async function notifyClientRelease({ root, kind, version, notes, builtAt } = {}) {
  if (process.env.DRAGON_SKIP_RELEASE_NOTIFY === '1') {
    console.log('[release-notify] 已通过 DRAGON_SKIP_RELEASE_NOTIFY=1 跳过客户端通知')
    return null
  }
  const repo = resolve(root || process.cwd())
  const port = Number(process.env.DRAGON_AGENT_PORT || 8805)
  const url = process.env.DRAGON_RELEASE_NOTIFY_URL || `http://127.0.0.1:${port}/api/client_update/notify`
  try {
    const token = createToken(repo)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 12000)
    let response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          update_kind: kind,
          version,
          notes: Array.isArray(notes) ? notes : [],
          built_at: builtAt || Date.now(),
        }),
        signal: controller.signal,
      })
    } finally {
      clearTimeout(timer)
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '')
      console.warn(`[release-notify] 通知失败 HTTP ${response.status}: ${text.slice(0, 200)}`)
      return null
    }
    const result = await response.json().catch(() => ({}))
    console.log(
      `[release-notify] 已通知 ${result.notified ?? 0} 个用户（${kind} ${version}）`,
    )
    return result
  } catch (error) {
    console.warn(
      `[release-notify] 通知客户端失败（不影响发布）: ${error instanceof Error ? error.message : error}`,
    )
    return null
  }
}
