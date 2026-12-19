import i18n from '../i18n'
/**
 * 被访问端：桌面端通过 preload 暴露的 localFs 读写本机共享目录；
 * Android 复用本机 LocalFsServer（androidFs.ts），接口与 localFs 一致。
 */

import type { P2PDevice } from '../api/p2p'
import {
  bytesFromUnknown,
  base64ToBytes,
  isInsideRoot,
  joinRel,
  nativeJoin,
  sanitizeRel,
  type AccessEntry,
  type RpcRequest,
} from './protocol'
import { CHUNK_BYTES } from './protocol'
import { createAndroidFs, hasAndroidLocalFs, type ProviderFs } from './androidFs'

export interface ProviderContext {
  baseUrl(): string
  deviceHeaders(): Record<string, string>
  getMe(): P2PDevice | null
  /** 本机共享目录在其他标签页/终端修改后刷新缓存。 */
  refreshMe?: () => Promise<P2PDevice | null>
}

interface AccessCacheEntry {
  at: number
  access: AccessEntry[]
}

const ACCESS_TTL = 1500
const accessCache = new Map<string, AccessCacheEntry>()
/** 同一文件/上传临时文件的写入串行化，避免并发写乱序或提交/中止竞争。 */
const writeQueues = new Map<string, Promise<unknown>>()

function serializeWrite<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(key) ?? Promise.resolve()
  const run = previous.catch(() => undefined).then(task)
  const tail = run.catch(() => undefined)
  writeQueues.set(key, tail)
  void tail.then(() => {
    if (writeQueues.get(key) === tail) writeQueues.delete(key)
  })
  return run
}

function writeQueueKey(nativePath: string): string {
  return nativePath.replace(/\\/g, '/').toLowerCase()
}

export function clearProviderAccessCache(): void {
  accessCache.clear()
}

function localFs(): ProviderFs | undefined {
  if (typeof window === 'undefined') return undefined
  const desktopFs = window.dragonDesktop?.localFs
  if (desktopFs) return desktopFs as unknown as ProviderFs
  if (hasAndroidLocalFs()) return createAndroidFs() || undefined
  return undefined
}

/** 当前平台是否可以作为被访问方共享本机目录。 */
export function providerPlatform(): 'desktop' | 'android' | '' {
  if (typeof window === 'undefined') return ''
  if (window.dragonDesktop?.localFs) return 'desktop'
  if (hasAndroidLocalFs()) return 'android'
  return ''
}

function friendlyError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? i18n.t('操作失败'))
  return raw.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '')
}

interface ProviderEntry {
  name: string
  rel: string
  dir: boolean
  size: number
  mtime: number
  mime: string
  restricted?: boolean
}

function listEtag(entries: ProviderEntry[]): string {
  const parts = entries
    .map((entry) => `${entry.rel}|${entry.dir ? 1 : 0}|${entry.size}|${entry.mtime}`)
    .sort()
  let hash = 2166136261
  const text = parts.join(';')
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(36)
}

function relativeFromNative(root: string, native: string): string {
  const normalize = (value: string) =>
    value.replaceAll(String.fromCharCode(92), '/').replace(/\/+$/, '')
  const rootNorm = normalize(root)
  const nativeNorm = normalize(native)
  if (nativeNorm === rootNorm) return ''
  if (nativeNorm.startsWith(`${rootNorm}/`)) return nativeNorm.slice(rootNorm.length + 1)
  const lowerRoot = `${rootNorm.toLowerCase()}/`
  if (nativeNorm.toLowerCase().startsWith(lowerRoot)) return nativeNorm.slice(lowerRoot.length)
  return ''
}

function mapEntry(rel: string, entry: {
  name: string
  dir: boolean
  size: number
  mtime: number
  mime: string
  restricted?: boolean
}): ProviderEntry {
  return {
    name: entry.name,
    rel: joinRel(rel, entry.name),
    dir: Boolean(entry.dir),
    size: Number(entry.size) || 0,
    mtime: Number(entry.mtime) || 0,
    mime: entry.mime || (entry.dir ? 'httpd/unix-directory' : 'application/octet-stream'),
    restricted: Boolean(entry.restricted),
  }
}

async function fetchAccess(ctx: ProviderContext, peerId: string): Promise<AccessEntry[]> {
  const cached = accessCache.get(peerId)
  if (cached && Date.now() - cached.at < ACCESS_TTL) return cached.access
  const response = await fetch(
    `${ctx.baseUrl()}/api/p2p/peer-access?peer=${encodeURIComponent(peerId)}`,
    { headers: ctx.deviceHeaders(), cache: 'no-store' },
  )
  if (!response.ok) throw new Error(i18n.t('无法校验访问权限'))
  const data = (await response.json()) as { access?: AccessEntry[] }
  const access = Array.isArray(data.access) ? data.access : []
  accessCache.set(peerId, { at: Date.now(), access })
  return access
}

function reportAudit(
  ctx: ProviderContext,
  peerId: string,
  method: string,
  shareId: string,
  rel: string,
  result = 'ok',
): void {
  try {
    void fetch(`${ctx.baseUrl()}/api/p2p/audit`, {
      method: 'POST',
      headers: { ...ctx.deviceHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        peer_device: peerId,
        action: `remote.${method}`,
        share_id: shareId,
        path: rel,
        result,
      }),
    }).catch(() => {
      /* 审计上报失败不影响文件访问 */
    })
  } catch {
    /* 忽略 */
  }
}

function requireField(params: Record<string, unknown>, key: string): string {
  const value = String(params[key] ?? '').trim()
  if (!value) throw new Error(i18n.t('缺少参数 {{key}}', { key }))
  return value
}

/** 上传临时文件后缀：目录列表/搜索中隐藏，全部写完后再原子替换目标文件。 */
const UPLOAD_TEMP_MARK = '.dragon-part-'

function isUploadTempName(name: string): boolean {
  return String(name || '').toLowerCase().includes(UPLOAD_TEMP_MARK)
}

function sanitizeUploadId(value: unknown): string {
  const raw = String(value ?? '').trim()
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(raw)) throw new Error(i18n.t('上传标识无效'))
  return raw
}

function baseName(native: string): string {
  const index = Math.max(native.lastIndexOf('/'), native.lastIndexOf('\\'))
  return index >= 0 ? native.slice(index + 1) : native
}

function parentOf(native: string): string {
  const index = Math.max(native.lastIndexOf('/'), native.lastIndexOf('\\'))
  if (index <= 0) return native
  const parent = native.slice(0, index)
  if (/^[A-Za-z]:$/.test(parent)) return `${parent}\\`
  return parent || native.slice(0, 1)
}

function uploadTempTarget(target: string, accessRoot: string, uploadId: string): string {
  const temp = `${target}${UPLOAD_TEMP_MARK}${uploadId}`
  if (!isInsideRoot(accessRoot, temp)) throw new Error(i18n.t('路径超出共享目录范围'))
  return temp
}

/** 逐级检查路径组件，拒绝通过符号链接/受限目录跳出共享根目录。 */
async function assertNoSymlink(
  fs: ProviderFs,
  accessRoot: string,
  rel: string,
): Promise<void> {
  let current = accessRoot
  for (const part of rel ? rel.split('/') : []) {
    current = nativeJoin(current, part)
    try {
      const info = await fs.stat(current)
      if (info?.restricted) throw new Error(i18n.t('SECURITY:不能访问链接或受限目录'))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message.startsWith('SECURITY:')) {
        throw new Error(message.slice('SECURITY:'.length))
      }
      // 目标或尚未创建的路径不存在：后续操作会自行报错或创建。
      break
    }
  }
}

const AI_CLIENT_TOOLS = new Set([
  'client_system_info',
  'client_disk_usage',
  'client_list_dir',
  'client_search_files',
  'client_large_files',
  'client_cleanup_scan',
  'client_read_file',
  'client_write_file',
  'client_edit_file',
  'client_move_path',
  'client_copy_path',
  'client_delete_path',
  'client_reveal_path',
  'client_run_command',
  'client_run_script',
  'client_registry_read',
  'client_registry_write',
  'client_registry_delete',
  'client_run_elevated',
])

/**
 * 客户端 AI（P2P）：让同账号其他设备上的 AI 在本机执行工具调用。
 * 与文件共享是两套权限：同账号 + 账号开启 p2p_ai 才允许，执行在主进程 ai-tools.js。
 */
async function handleAiToolRequest(
  ctx: ProviderContext,
  peerId: string,
  params: Record<string, unknown>,
): Promise<unknown> {
  const response = await fetch(
    `${ctx.baseUrl()}/api/p2p/ai-permission?peer=${encodeURIComponent(peerId)}`,
    { headers: ctx.deviceHeaders(), cache: 'no-store' },
  )
  if (!response.ok) throw new Error(i18n.t('无法校验 AI 控制权限'))
  const permission = (await response.json()) as { allowed?: boolean }
  if (!permission.allowed) {
    throw new Error(i18n.t('未开启客户端 AI（P2P）或无权让 AI 控制此设备'))
  }
  const tool = String(params.tool || '')
  if (!AI_CLIENT_TOOLS.has(tool)) throw new Error(i18n.t('不支持的本机工具：{{tool}}', { tool }))
  const args = params.args && typeof params.args === 'object' && !Array.isArray(params.args)
    ? (params.args as Record<string, unknown>)
    : {}
  const bridge = typeof window !== 'undefined' ? window.dragonDesktop : undefined
  if (!bridge || typeof bridge.aiTool !== 'function') {
    throw new Error(i18n.t('当前客户端版本不支持本机 AI 工具，请更新桌面客户端'))
  }
  const result = await bridge.aiTool(tool, args)
  if (!result || typeof result !== 'object') throw new Error(i18n.t('本机工具返回异常'))
  if (!result.ok) throw new Error(result.error || i18n.t('本机工具执行失败'))
  return { ok: true, result: result.result }
}

export async function handleProviderRequest(
  ctx: ProviderContext,
  peerId: string,
  request: RpcRequest,
  binary?: Uint8Array,
): Promise<unknown> {
  const method = String(request.method || '')
  const params = (request.params || {}) as Record<string, unknown>
  if (method === 'ping') {
    return { deviceId: ctx.getMe()?.id || '', ts: Date.now(), caps: ['binary', 'ai'] }
  }
  if (method === 'ai.tool') {
    return handleAiToolRequest(ctx, peerId, params)
  }
  const accessId = requireField(params, 'accessId')
  const access = (await fetchAccess(ctx, peerId)).find((item) => item.id === accessId)
  if (!access) throw new Error(i18n.t('无权访问该目录或授权已撤销'))
  let me = ctx.getMe()
  let share = (me?.shares || []).find((item) => item.id === access.share_id)
  if (!share && ctx.refreshMe) {
    const fresh = await ctx.refreshMe().catch(() => null)
    if (fresh) {
      me = fresh
      share = (fresh.shares || []).find((item) => item.id === access.share_id)
    }
  }
  if (!share) throw new Error(i18n.t('共享目录不存在'))
  const fs = localFs()
  if (!fs) throw new Error(i18n.t('当前设备不支持被远程访问'))

  const rel = sanitizeRel(params.rel)
  const accessRoot = nativeJoin(share.path, access.prefix || '')
  const target = nativeJoin(accessRoot, rel)
  if (!isInsideRoot(accessRoot, target)) throw new Error(i18n.t('路径超出共享目录范围'))
  await assertNoSymlink(fs, accessRoot, rel)

  const canWrite = access.access === 'readwrite'
  const needWrite =
    method === 'write'
    || method === 'uploadBegin'
    || method === 'uploadCommit'
    || method === 'uploadAbort'
    || method === 'mkdir'
    || method === 'delete'
    || method === 'rename'
    || method === 'move'
    || method === 'copy'
  if (needWrite && !canWrite) {
    reportAudit(ctx, peerId, method, access.share_id, rel, 'denied')
    throw new Error(i18n.t('当前授权为只读，不能修改文件'))
  }
  if (method === 'delete' && !rel) {
    reportAudit(ctx, peerId, method, access.share_id, rel, 'denied')
    throw new Error(i18n.t('不能删除共享目录本身'))
  }
  if (
    (method === 'rename' || method === 'move' || method === 'uploadBegin' || method === 'uploadCommit' || method === 'uploadAbort')
    && !rel
  ) {
    reportAudit(ctx, peerId, method, access.share_id, rel, 'denied')
    throw new Error(i18n.t('不能修改共享目录本身'))
  }

  switch (method) {
    case 'list': {
      const result = await fs.list(target)
      const entries = (result?.entries || [])
        .filter((item) => !isUploadTempName(item.name))
        .map((item) => mapEntry(rel, item))
      const etag = listEtag(entries)
      if (params.ifNoneMatch && String(params.ifNoneMatch) === etag) {
        return { notModified: true, etag }
      }
      return { entries, etag }
    }
    case 'stat': {
      const item = await fs.stat(target)
      return {
        name: item.name,
        rel,
        dir: Boolean(item.dir),
        size: Number(item.size) || 0,
        mtime: Number(item.mtime) || 0,
        mime: item.mime || (item.dir ? 'httpd/unix-directory' : 'application/octet-stream'),
        restricted: Boolean(item.restricted),
      }
    }
    case 'read': {
      const offset = Number(params.offset ?? 0)
      const length = Math.max(0, Math.min(Number(params.length ?? CHUNK_BYTES), CHUNK_BYTES))
      if (!Number.isFinite(offset) || offset < 0 || !Number.isFinite(length)) {
        throw new Error(i18n.t('读取范围无效'))
      }
      const raw = await fs.read(target, offset, length)
      const bytes = bytesFromUnknown(raw)
      if (offset === 0) reportAudit(ctx, peerId, 'read', share.id, rel)
      return { binaryData: bytes, length: bytes.length }
    }
    case 'write': {
      const offset = Number(params.offset ?? 0)
      if (!Number.isFinite(offset) || offset < 0) throw new Error(i18n.t('写入位置无效'))
      const data = binary ?? base64ToBytes(String(params.data ?? ''))
      if (data.length > 2 * 1024 * 1024) throw new Error(i18n.t('写入分块过大'))
      const uploadId = params.uploadId ? sanitizeUploadId(params.uploadId) : ''
      const writeTarget = uploadId ? uploadTempTarget(target, accessRoot, uploadId) : target
      await serializeWrite(writeQueueKey(writeTarget), () =>
        fs.write(writeTarget, offset, data),
      )
      if (!uploadId && offset === 0) reportAudit(ctx, peerId, 'write', share.id, rel)
      return { written: data.length }
    }
    case 'uploadBegin': {
      const uploadId = sanitizeUploadId(params.uploadId)
      const temp = uploadTempTarget(target, accessRoot, uploadId)
      const tempName = baseName(temp)
      const parentNative = parentOf(temp)
      const listing = await fs.list(parentNative)
      const found = (listing?.entries || []).find(
        (item) => item.name.toLowerCase() === tempName.toLowerCase(),
      )
      if (found?.restricted) throw new Error(i18n.t('不能访问受限路径'))
      if (found?.dir) throw new Error(i18n.t('上传临时路径冲突'))
      return {
        uploadId,
        offset: found ? Math.max(0, Number(found.size) || 0) : 0,
        pipeline: true,
      }
    }
    case 'uploadCommit': {
      const uploadId = sanitizeUploadId(params.uploadId)
      const temp = uploadTempTarget(target, accessRoot, uploadId)
      const result = await serializeWrite(writeQueueKey(temp), async () => {
        const info = await fs.stat(temp)
        if (!info || info.dir) throw new Error(i18n.t('上传临时文件不存在'))
        if (info.restricted) throw new Error(i18n.t('不能访问受限路径'))
        if (fs.replace) {
          await fs.replace(temp, target)
        } else {
          let exists = false
          try {
            const current = await fs.stat(target)
            exists = Boolean(current)
          } catch {
            exists = false
          }
          if (exists) await fs.remove(target, true)
          if (fs.move) await fs.move(temp, target)
          else if (fs.rename) await fs.rename(temp, baseName(target))
          else throw new Error(i18n.t('当前设备不支持原子替换'))
        }
        return { ok: true, size: Math.max(0, Number(info.size) || 0) }
      })
      reportAudit(ctx, peerId, 'write', share.id, rel)
      return result
    }
    case 'uploadAbort': {
      const uploadId = sanitizeUploadId(params.uploadId)
      const temp = uploadTempTarget(target, accessRoot, uploadId)
      await serializeWrite(writeQueueKey(temp), async () => {
        try {
          const info = await fs.stat(temp)
          if (info && !info.dir) await fs.remove(temp, true)
        } catch {
          /* 临时文件不存在时忽略 */
        }
      })
      return { ok: true }
    }
    case 'mkdir': {
      await fs.mkdir(target)
      reportAudit(ctx, peerId, 'mkdir', share.id, rel)
      return { ok: true }
    }
    case 'delete': {
      const result = await fs.remove(target, Boolean(params.permanent))
      reportAudit(ctx, peerId, 'delete', share.id, rel)
      return { ok: true, permanent: Boolean(result?.permanent) }
    }
    case 'thumb': {
      if (!fs.thumb) throw new Error(i18n.t('当前设备不支持缩略图'))
      const size = Math.max(64, Math.min(1024, Math.round(Number(params.size) || 256)))
      const raw = await fs.thumb(target, size)
      const data =
        typeof raw?.data === 'string' ? base64ToBytes(raw.data) : bytesFromUnknown(raw?.data)
      if (!data.length) throw new Error(i18n.t('生成缩略图失败'))
      if (data.length > 2 * 1024 * 1024) throw new Error(i18n.t('缩略图过大'))
      return { binaryData: data, mime: raw?.mime || 'image/jpeg' }
    }
    case 'search': {
      if (!fs.search) throw new Error(i18n.t('当前设备不支持搜索'))
      const query = String(params.query ?? '').trim()
      if (!query) return { entries: [] }
      const result = await fs.search(target, query)
      const entries: ProviderEntry[] = []
      for (const item of result?.entries || []) {
        if (item.restricted || !item.path || isUploadTempName(item.name)) continue
        const itemRel = relativeFromNative(accessRoot, item.path)
        if (!itemRel) continue
        if (!isInsideRoot(accessRoot, nativeJoin(accessRoot, itemRel))) continue
        entries.push({
          name: item.name,
          rel: itemRel,
          dir: Boolean(item.dir),
          size: Number(item.size) || 0,
          mtime: Number(item.mtime) || 0,
          mime: item.mime || (item.dir ? 'httpd/unix-directory' : 'application/octet-stream'),
          restricted: false,
        })
        if (entries.length >= 500) break
      }
      reportAudit(ctx, peerId, 'search', share.id, rel)
      return { entries }
    }
    case 'rename': {
      if (!fs.rename) throw new Error(i18n.t('当前设备不支持重命名'))
      const name = sanitizeRel(params.name)
      if (!name || name.includes('/')) throw new Error(i18n.t('文件名无效'))
      const parentRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : ''
      const targetRel = joinRel(parentRel, name)
      if (targetRel === rel) return { ok: true, rel: targetRel }
      const targetNative = nativeJoin(accessRoot, targetRel)
      if (!isInsideRoot(accessRoot, targetNative)) throw new Error(i18n.t('路径超出共享目录范围'))
      await assertNoSymlink(fs, accessRoot, targetRel)
      await fs.rename(target, name)
      reportAudit(ctx, peerId, 'rename', share.id, rel)
      return { ok: true, rel: targetRel }
    }
    case 'move':
    case 'copy': {
      const targetRel = sanitizeRel(params.targetRel)
      if (!targetRel) throw new Error(i18n.t('目标路径无效'))
      if (targetRel === rel) return { ok: true }
      if (targetRel.startsWith(`${rel}/`)) throw new Error(i18n.t('不能移动到自身的子目录'))
      const targetNative = nativeJoin(accessRoot, targetRel)
      if (!isInsideRoot(accessRoot, targetNative)) throw new Error(i18n.t('路径超出共享目录范围'))
      await assertNoSymlink(fs, accessRoot, targetRel)
      if (method === 'move') {
        if (!fs.move) throw new Error(i18n.t('当前设备不支持移动'))
        await fs.move(target, targetNative)
      } else {
        if (!fs.copy) throw new Error(i18n.t('当前设备不支持复制'))
        await fs.copy(target, targetNative)
      }
      reportAudit(ctx, peerId, method, share.id, rel)
      return { ok: true }
    }
    default:
      throw new Error(i18n.t('不支持的操作：{{method}}', { method }))
  }
}

export function providerErrorMessage(error: unknown): string {
  return friendlyError(error)
}
