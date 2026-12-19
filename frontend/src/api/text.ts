import {
  desktopLocalStat,
  desktopLocalWriteFile,
  deviceRawUrl,
  isDesktopLocalDevice,
  isDevicePath,
} from './device'
import { ApiError, apiJson } from './http'
import i18n from '../i18n'

export interface TextFileContent {
  path: string
  text: string
  encoding: string
  size: number
  mtime: number
}

export interface TextWriteResult {
  path: string
  size: number
  encoding: string
  mtime: number
}

const MAX_LOCAL_TEXT_BYTES = 2 * 1024 * 1024

function startsWithBytes(bytes: Uint8Array, prefix: number[]): boolean {
  return prefix.every((value, index) => bytes[index] === value)
}

/** 与后端 /api/text/read 保持一致的本地文件解码顺序。 */
function decodeLocalText(buffer: ArrayBuffer): { text: string; encoding: string } {
  const bytes = new Uint8Array(buffer)
  if (startsWithBytes(bytes, [0xef, 0xbb, 0xbf])) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'utf-8-sig' }
  }
  if (startsWithBytes(bytes, [0xff, 0xfe])) {
    return {
      text: new TextDecoder('utf-16le').decode(bytes.subarray(2)),
      encoding: 'utf-16le-bom',
    }
  }
  if (startsWithBytes(bytes, [0xfe, 0xff])) {
    return {
      text: new TextDecoder('utf-16be').decode(bytes.subarray(2)),
      encoding: 'utf-16be-bom',
    }
  }
  if (bytes.subarray(0, 8192).includes(0)) {
    throw new ApiError(415, i18n.t('二进制文件不支持编辑'))
  }
  try {
    return {
      text: new TextDecoder('utf-8', { fatal: true }).decode(bytes),
      encoding: 'utf-8',
    }
  } catch {
    return { text: new TextDecoder('gb18030').decode(bytes), encoding: 'gb18030' }
  }
}

function encodeUtf16(text: string, bigEndian: boolean, bom: boolean): Uint8Array {
  const offset = bom ? 2 : 0
  const out = new Uint8Array(offset + text.length * 2)
  if (bom) {
    if (bigEndian) {
      out[0] = 0xfe
      out[1] = 0xff
    } else {
      out[0] = 0xff
      out[1] = 0xfe
    }
  }
  const view = new DataView(out.buffer)
  for (let index = 0; index < text.length; index += 1) {
    view.setUint16(offset + index * 2, text.charCodeAt(index), !bigEndian)
  }
  return out
}

type LegacyEncoding = 'gb18030' | 'big5'

const legacyEncodeMaps = new Map<LegacyEncoding, Map<number, number>>()

/**
 * 用浏览器内置 TextDecoder 反推双字节编码表（charCode → 两个字节）。
 * 不依赖 Node Buffer，浏览器/Electron 渲染进程都能直接运行；首次编码时构建并缓存。
 */
function legacyEncodeMap(encoding: LegacyEncoding): Map<number, number> {
  const cached = legacyEncodeMaps.get(encoding)
  if (cached) return cached
  const map = new Map<number, number>()
  const decoder = new TextDecoder(encoding)
  const trails: number[] = []
  if (encoding === 'gb18030') {
    for (let trail = 0x40; trail <= 0xfe; trail += 1) {
      if (trail !== 0x7f) trails.push(trail)
    }
  } else {
    for (let trail = 0x40; trail <= 0x7e; trail += 1) trails.push(trail)
    for (let trail = 0xa1; trail <= 0xfe; trail += 1) trails.push(trail)
  }
  for (let lead = 0x81; lead <= 0xfe; lead += 1) {
    const bytes = new Uint8Array(trails.length * 2)
    for (let index = 0; index < trails.length; index += 1) {
      bytes[index * 2] = lead
      bytes[index * 2 + 1] = trails[index]
    }
    const decoded = decoder.decode(bytes)
    if (decoded.length === trails.length) {
      for (let index = 0; index < trails.length; index += 1) {
        const code = decoded.charCodeAt(index)
        if (code !== 0xfffd && !map.has(code)) {
          map.set(code, (lead << 8) | trails[index])
        }
      }
      continue
    }
    // 某些环境下无效字节序列长度不稳定，退回逐对解码。
    for (const trail of trails) {
      const pair = decoder.decode(new Uint8Array([lead, trail]))
      if (pair.length !== 1) continue
      const code = pair.charCodeAt(0)
      if (code !== 0xfffd && !map.has(code)) map.set(code, (lead << 8) | trail)
    }
  }
  legacyEncodeMaps.set(encoding, map)
  return map
}

function encodeLegacyText(
  text: string,
  encoding: LegacyEncoding,
  originalEncoding: string,
): Uint8Array {
  const map = legacyEncodeMap(encoding)
  const out: number[] = []
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x80) {
      out.push(code)
      continue
    }
    const packed = map.get(code)
    if (packed === undefined) {
      throw new ApiError(400, i18n.t('当前编码（{{encoding}}）无法保存这些字符', { encoding: originalEncoding.toUpperCase() }))
    }
    out.push(packed >> 8, packed & 0xff)
  }
  return Uint8Array.from(out)
}

/** 按指定编码保存桌面本机文本；UTF-8/UTF-16 原生编码，GB18030/Big5 用内置编码表。 */
function encodeLocalText(text: string, encoding: string): Uint8Array {
  const normalized = encoding.trim().toLowerCase().replace(/_/g, '-')
  if (normalized === 'utf-8' || normalized === 'utf8') {
    return new TextEncoder().encode(text)
  }
  if (
    normalized === 'utf-8-sig' ||
    normalized === 'utf-8-bom' ||
    normalized === 'utf8sig'
  ) {
    const body = new TextEncoder().encode(text)
    const out = new Uint8Array(body.length + 3)
    out.set([0xef, 0xbb, 0xbf])
    out.set(body, 3)
    return out
  }
  if (normalized === 'utf-16le') return encodeUtf16(text, false, false)
  if (normalized === 'utf-16le-bom') return encodeUtf16(text, false, true)
  if (normalized === 'utf-16be') return encodeUtf16(text, true, false)
  if (normalized === 'utf-16be-bom') return encodeUtf16(text, true, true)
  if (
    normalized === 'gb18030' ||
    normalized === 'gbk' ||
    normalized === 'gb2312' ||
    normalized === 'gb-2312' ||
    normalized === 'cp936'
  ) {
    return encodeLegacyText(text, 'gb18030', encoding)
  }
  if (normalized === 'big5') return encodeLegacyText(text, 'big5', encoding)
  throw new ApiError(400, i18n.t('不支持的编码：{{encoding}}', { encoding }))
}

async function readLocalTextFile(path: string): Promise<TextFileContent> {
  if (!isDesktopLocalDevice()) {
    throw new ApiError(400, i18n.t('当前设备不支持在线编辑本机文件'))
  }
  const response = await fetch(deviceRawUrl(path))
  if (!response.ok) {
    throw new Error(i18n.t('读取文件失败（HTTP {{status}}）', { status: response.status }))
  }
  const length = Number(response.headers.get('content-length') || 0)
  if (length > MAX_LOCAL_TEXT_BYTES) {
    throw new ApiError(413, i18n.t('文件超过 2MB，无法在线编辑'))
  }
  const buffer = await response.arrayBuffer()
  if (buffer.byteLength > MAX_LOCAL_TEXT_BYTES) {
    throw new ApiError(413, i18n.t('文件超过 2MB，无法在线编辑'))
  }
  const decoded = decodeLocalText(buffer)
  const stat = await desktopLocalStat(path)
  return {
    path,
    text: decoded.text,
    encoding: decoded.encoding,
    size: buffer.byteLength,
    mtime: stat.mtime,
  }
}

async function writeLocalTextFile(
  path: string,
  text: string,
  encoding: string,
  expectedMtime?: number,
  force = false,
): Promise<TextWriteResult> {
  if (!isDesktopLocalDevice()) {
    throw new ApiError(400, i18n.t('当前设备不支持在线编辑本机文件'))
  }
  const stat = await desktopLocalStat(path).catch(() => null)
  if (expectedMtime != null && !force && stat) {
    if (Math.abs(stat.mtime - expectedMtime) > 1000) {
      throw new ApiError(409, i18n.t('文件已被其他程序修改'))
    }
  }
  const bytes = encodeLocalText(text, encoding)
  if (bytes.byteLength > MAX_LOCAL_TEXT_BYTES) {
    throw new ApiError(413, i18n.t('内容超过 2MB，无法保存'))
  }
  await desktopLocalWriteFile(path, bytes)
  const next = await desktopLocalStat(path)
  return {
    path,
    size: bytes.byteLength,
    encoding,
    mtime: next.mtime,
  }
}

export function readTextFile(path: string): Promise<TextFileContent> {
  if (isDevicePath(path)) return readLocalTextFile(path)
  const params = new URLSearchParams({ path })
  return apiJson<TextFileContent>(`/api/text/read?${params.toString()}`, {}, { timeoutMs: 30_000 })
}

/**
 * 按指定编码保存文本。expectedMtime 用于发现「文件已被其他程序改过」；
 * force 为用户确认后的覆盖。桌面端本机文件直接写本地磁盘，其余走 /api/text。
 */
export function writeTextFile(
  path: string,
  text: string,
  encoding: string,
  expectedMtime?: number,
  force = false,
): Promise<TextWriteResult> {
  if (isDevicePath(path)) {
    return writeLocalTextFile(path, text, encoding, expectedMtime, force)
  }
  return apiJson<TextWriteResult>(
    '/api/text/write',
    {
      method: 'POST',
      body: JSON.stringify({
        path,
        text,
        encoding,
        expected_mtime: expectedMtime ?? null,
        force,
      }),
    },
    { timeoutMs: 60_000 },
  )
}
