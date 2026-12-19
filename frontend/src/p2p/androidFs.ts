import i18n from '../i18n'
/**
 * Android 被访问端文件适配器。
 *
 * 复用 MainActivity 里的本机文件服务（127.0.0.1 + 随机 token），提供与桌面端
 * window.dragonDesktop.localFs 相同的文件操作子集，供 P2P provider 读写手机共享目录。
 * 所有路径仍然由原生 LocalFs.resolve 限制在共享存储卷内，并拒绝 Android/data、Android/obb。
 */

export interface ProviderFsEntry {
  name: string
  path?: string
  dir: boolean
  size: number
  mtime: number
  mime: string
  restricted?: boolean
}

export interface ProviderFs {
  list: (nativePath: string) => Promise<{ entries: ProviderFsEntry[] }>
  stat: (nativePath: string) => Promise<ProviderFsEntry>
  read: (nativePath: string, offset: number, length: number) => Promise<Uint8Array>
  write: (nativePath: string, offset: number, data: Uint8Array) => Promise<void>
  mkdir: (nativePath: string) => Promise<void>
  remove: (nativePath: string, permanent?: boolean) => Promise<{ permanent?: boolean } | void>
  thumb?: (
    nativePath: string,
    size: number,
  ) => Promise<{ data: Uint8Array; mime: string }>
  search?: (
    nativePath: string,
    query: string,
  ) => Promise<{ entries: ProviderFsEntry[] }>
  rename?: (nativePath: string, newName: string) => Promise<unknown>
  move?: (nativePath: string, target: string) => Promise<unknown>
  copy?: (nativePath: string, target: string) => Promise<unknown>
  /** 原子替换：把 source 文件移动到 target 并覆盖已有文件（同一目录/卷内）。 */
  replace?: (nativePath: string, target: string) => Promise<unknown>
}

/** 本机文件服务地址（http://127.0.0.1:<port>/t/<token>），不可用时返回空字符串。 */
export function androidLocalServerUrl(): string {
  if (typeof window === 'undefined') return ''
  const bridge = window.DragonAndroid
  if (typeof bridge?.getLocalServerUrl !== 'function') return ''
  try {
    return bridge.getLocalServerUrl() || ''
  } catch {
    return ''
  }
}

export function hasAndroidLocalFs(): boolean {
  return Boolean(androidLocalServerUrl())
}

/** 与 api/device.ts 的 encodeNative 保持一致：逐段 URL 编码后接在 /raw/ 后面。 */
function encodeNative(path: string): string {
  return path
    .split('/')
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join('/')
}

async function request(
  base: string,
  pathAndQuery: string,
  init: RequestInit = {},
): Promise<Response> {
  if (!base) throw new Error(i18n.t('本机存储服务不可用'))
  const response = await fetch(`${base}${pathAndQuery}`, { ...init, cache: 'no-store' })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new Error(text || i18n.t('本机操作失败（HTTP {{status}}）', { status: response.status }))
  }
  return response
}

export function createAndroidFs(): ProviderFs | null {
  const base = () => androidLocalServerUrl()
  const jsonHeaders = { 'Content-Type': 'application/json' }
  return {
    async list(nativePath) {
      const response = await request(base(), `/list?path=${encodeURIComponent(nativePath)}`)
      const data = (await response.json()) as { entries?: ProviderFsEntry[] }
      return { entries: Array.isArray(data.entries) ? data.entries : [] }
    },
    async stat(nativePath) {
      const response = await request(base(), `/stat?path=${encodeURIComponent(nativePath)}`)
      return (await response.json()) as ProviderFsEntry
    },
    async read(nativePath, offset, length) {
      if (length <= 0) return new Uint8Array(0)
      const server = base()
      if (!server) throw new Error(i18n.t('本机存储服务不可用'))
      const start = Math.max(0, Math.floor(offset))
      const end = start + Math.max(1, Math.floor(length)) - 1
      const response = await fetch(`${server}/raw/${encodeNative(nativePath)}`, {
        headers: { Range: `bytes=${start}-${end}` },
        cache: 'no-store',
      })
      // 读取位置已到文件末尾：返回空块，由调用方结束循环。
      if (response.status === 416) return new Uint8Array(0)
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(text || i18n.t('读取文件失败（HTTP {{status}}）', { status: response.status }))
      }
      return new Uint8Array(await response.arrayBuffer())
    },
    async write(nativePath, offset, data) {
      const copy = new Uint8Array(data.length)
      copy.set(data)
      await request(
        base(),
        `/upload?path=${encodeURIComponent(nativePath)}&offset=${Math.max(0, Math.floor(offset))}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: copy.buffer,
        },
      )
    },
    async mkdir(nativePath) {
      await request(base(), '/mkdir', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path: nativePath }),
      })
    },
    async remove(nativePath) {
      await request(base(), '/delete', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path: nativePath }),
      })
      return { permanent: true }
    },
    async thumb(nativePath, size) {
      const server = base()
      if (!server) throw new Error(i18n.t('本机存储服务不可用'))
      const requested = Math.max(64, Math.min(1024, Math.round(size) || 256))
      const response = await fetch(
        `${server}/thumb?path=${encodeURIComponent(nativePath)}&size=${requested}`,
        { cache: 'no-store' },
      )
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        throw new Error(text || i18n.t('生成缩略图失败（HTTP {{status}}）', { status: response.status }))
      }
      const data = new Uint8Array(await response.arrayBuffer())
      const mime = response.headers.get('content-type') || 'image/jpeg'
      return { data, mime }
    },
    async search(nativePath, query) {
      const response = await request(
        base(),
        `/search?path=${encodeURIComponent(nativePath)}&q=${encodeURIComponent(query)}`,
      )
      const data = (await response.json()) as { entries?: ProviderFsEntry[] }
      return { entries: Array.isArray(data.entries) ? data.entries : [] }
    },
    async rename(nativePath, newName) {
      const index = Math.max(nativePath.lastIndexOf('/'), nativePath.lastIndexOf(String.fromCharCode(92)))
      const target = `${nativePath.slice(0, index + 1)}${newName}`
      await request(base(), '/move', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path: nativePath, target }),
      })
    },
    async move(nativePath, target) {
      await request(base(), '/move', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path: nativePath, target }),
      })
    },
    async copy(nativePath, target) {
      await request(base(), '/copy', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path: nativePath, target }),
      })
    },
    async replace(nativePath, target) {
      await request(base(), '/replace', {
        method: 'POST',
        headers: jsonHeaders,
        body: JSON.stringify({ path: nativePath, target }),
      })
    },
  }
}
