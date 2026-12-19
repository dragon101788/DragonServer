import i18n from '../i18n'
/** 客户端互联隧道协议：纯函数工具（路径安全、分块编码、访问项解析）。 */

export const CHUNK_BYTES = 512 * 1024
export const MAX_RELAY_FRAME = 8 * 1024 * 1024

/** 二进制隧道帧：用于 read/write/thumb 等携带大块数据的 RPC，避免 JSON + base64 的体积膨胀。 */
export const BINARY_MAGIC = 0xd5
export const BINARY_VERSION = 1
export const BINARY_FRAME_REQUEST = 1
export const BINARY_FRAME_RESPONSE = 2
export const BINARY_FRAME_FRAGMENT = 3
export const BINARY_FLAG_LAST = 1
/** 单条 DataChannel 二进制消息分片大小（SCTP 常限制在 64KB 以内）。 */
export const BINARY_FRAGMENT_BYTES = 32 * 1024
/** 对端能力位：支持二进制帧。 */
export const CAP_BINARY = 1

export interface BinaryEnvelope {
  type: number
  meta: Record<string, unknown>
  payload: Uint8Array
}

export function isBinaryPayload(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 8 &&
    bytes[0] === BINARY_MAGIC &&
    bytes[1] === BINARY_VERSION
  )
}

/** 编码为完整的二进制帧：[magic, ver, type, flags, metaLen(u32), meta, payload]。 */
export function encodeBinaryFrame(
  type: number,
  meta: Record<string, unknown>,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const metaBytes = new TextEncoder().encode(JSON.stringify(meta))
  const out = new Uint8Array(8 + metaBytes.length + payload.length)
  out[0] = BINARY_MAGIC
  out[1] = BINARY_VERSION
  out[2] = type
  out[3] = 0
  new DataView(out.buffer).setUint32(4, metaBytes.length, false)
  out.set(metaBytes, 8)
  out.set(payload, 8 + metaBytes.length)
  return out
}

export function encodeBinaryFragment(chunk: Uint8Array, last: boolean): Uint8Array {
  const out = new Uint8Array(8 + chunk.length)
  out[0] = BINARY_MAGIC
  out[1] = BINARY_VERSION
  out[2] = BINARY_FRAME_FRAGMENT
  out[3] = last ? BINARY_FLAG_LAST : 0
  out.set(chunk, 8)
  return out
}

export function decodeBinaryFrame(bytes: Uint8Array): BinaryEnvelope | null {
  if (!isBinaryPayload(bytes)) return null
  const type = bytes[2]
  if (type === BINARY_FRAME_FRAGMENT) return null
  const metaLen = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, false)
  if (metaLen > bytes.length - 8) return null
  let meta: Record<string, unknown>
  try {
    const text = new TextDecoder().decode(bytes.subarray(8, 8 + metaLen))
    const parsed = JSON.parse(text) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    meta = parsed as Record<string, unknown>
  } catch {
    return null
  }
  return {
    type,
    meta,
    payload: bytes.subarray(8 + metaLen),
  }
}

export interface AccessEntry {
  /** 访问入口标识：同账号设备为自己的 share_id，跨用户为 grant id。 */
  id: string
  share_id: string
  label: string
  prefix: string
  access: 'readonly' | 'readwrite'
  same_account?: boolean
  /** 同账号自有设备共享根目录在目标设备上的真实路径。 */
  root_path?: string
}

export interface RpcRequest {
  kind: 'req'
  id: string
  method: string
  params: Record<string, unknown>
  /** 能力位：告知对端本端支持二进制帧。 */
  cap?: number
}

export interface RpcResponse {
  kind: 'res'
  id: string
  ok: boolean
  result?: unknown
  error?: string
  cap?: number
}

export type TunnelMessage = RpcRequest | RpcResponse

/** 规范化相对路径：禁止 ..、盘符/冒号、绝对路径与空字节。 */
export function sanitizeRel(value: unknown): string {
  const raw = String(value ?? '').replace(/\\/g, '/').trim()
  if (raw.includes('\0')) throw new Error(i18n.t('路径包含非法字符'))
  const parts: string[] = []
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') throw new Error(i18n.t('路径不能包含 ..'))
    if (part.includes(':')) throw new Error(i18n.t('路径包含非法字符'))
    if (part.length > 255) throw new Error(i18n.t('文件名过长'))
    parts.push(part)
  }
  const result = parts.join('/')
  if (result.length > 1024) throw new Error(i18n.t('路径过长'))
  return result
}

export function joinRel(base: string, name: string): string {
  const cleanBase = sanitizeRel(base)
  const cleanName = sanitizeRel(name)
  if (!cleanName) return cleanBase
  if (cleanName.includes('/')) throw new Error(i18n.t('非法文件名'))
  return cleanBase ? `${cleanBase}/${cleanName}` : cleanName
}

/** 本机绝对路径拼接（Windows 风格）；rel 必须是已净化的相对路径。 */
export function nativeJoin(root: string, rel: string): string {
  const cleanRel = sanitizeRel(rel)
  const separator = root.includes('\\') || /^[A-Za-z]:/.test(root) ? '\\' : '/'
  let base = root
  while (base.length > 1 && (base.endsWith('\\') || base.endsWith('/'))) {
    if (/^[A-Za-z]:[\\/]$/.test(base) || base === '/') break
    base = base.slice(0, -1)
  }
  if (!cleanRel) return base
  const tail = cleanRel.replace(/\//g, separator)
  if (base.endsWith('\\') || base.endsWith('/')) return `${base}${tail}`
  return `${base}${separator}${tail}`
}

/** 目标路径是否仍在共享根目录内（Windows 大小写不敏感）。 */
export function isInsideRoot(root: string, target: string): boolean {
  const normalize = (value: string) => {
    const fixed = value.replace(/\//g, '\\').replace(/\\+/g, '\\')
    const trimmed = fixed.replace(/\\+$/, '')
    return (trimmed || fixed).toLowerCase()
  }
  const rootNorm = normalize(root)
  const targetNorm = normalize(target)
  if (targetNorm === rootNorm) return true
  return targetNorm.startsWith(`${rootNorm}\\`)
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x8000
  for (let index = 0; index < bytes.length; index += step) {
    const slice = bytes.subarray(index, index + step)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

export function base64ToBytes(text: string): Uint8Array {
  const binary = atob(String(text || ''))
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index)
  return out
}

/** 兼容 Electron IPC 可能返回的 Buffer / Uint8Array / ArrayBuffer / 普通数组。 */
export function bytesFromUnknown(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
  }
  if (Array.isArray(value)) {
    if (
      value.length === 2 &&
      typeof value[0] === 'string' &&
      (value as unknown[])[0] === 'Buffer' &&
      Array.isArray((value as unknown[])[1])
    ) {
      return Uint8Array.from((value as unknown[])[1] as number[])
    }
    return Uint8Array.from(value as number[])
  }
  if (value && typeof value === 'object') {
    const record = value as { type?: string; data?: unknown }
    if (record.type === 'Buffer' && Array.isArray(record.data)) {
      return Uint8Array.from(record.data as number[])
    }
  }
  throw new Error(i18n.t('无法识别的二进制数据'))
}

export function findAccess(list: AccessEntry[], accessId: string): AccessEntry | null {
  return list.find((item) => item.id === accessId) || null
}
