/**
 * 远程设备流式预览 Service Worker。
 *
 * media / pdf.js 等发出的 Range 请求由这里拦截，通过页面里的 P2P 隧道按需读取
 * 远程文件片段并流式返回（206 Partial Content），避免把整个文件读进内存。
 * 缩略图请求也经这里转发给页面端的远程 thumb RPC，复用现有 CachedImage 缓存。
 */

const STREAM_PATH = '/__dragon_remote_stream__'
const THUMB_PATH = '/__dragon_remote_thumb__'
const READ_TIMEOUT = 120000

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim())
})

function rpc(client, payload) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timer = setTimeout(() => reject(new Error('远程读取超时')), READ_TIMEOUT)
    channel.port1.onmessage = (event) => {
      clearTimeout(timer)
      const data = event.data || {}
      if (data.ok) resolve(data)
      else reject(new Error(data.error || '远程读取失败'))
    }
    try {
      client.postMessage(
        { __dragonRemoteStream: true, ...payload, port: channel.port2 },
        [channel.port2],
      )
    } catch (error) {
      clearTimeout(timer)
      reject(error)
    }
  })
}

async function findClient(event) {
  if (event.clientId) {
    const client = await self.clients.get(event.clientId)
    if (client) return client
  }
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  return all[0] || null
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim())
  if (!match) return null
  if (match[1] === '' && match[2] === '') return null
  let start
  let end
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(size - 1, Number(match[2]))
  }
  if (
    !Number.isFinite(start)
    || !Number.isFinite(end)
    || start < 0
    || start >= size
    || start > end
  ) {
    return { invalid: true }
  }
  return { start, end }
}

async function handleStream(event, url, client) {
  const path = url.searchParams.get('path') || ''
  if (!path) return new Response('missing path', { status: 400 })
  let meta
  try {
    meta = await rpc(client, { action: 'meta', path })
  } catch (error) {
    return new Response(String((error && error.message) || error), { status: 502 })
  }
  const size = Math.max(0, Number(meta.size) || 0)
  const mime = meta.mime || 'application/octet-stream'
  const headers = new Headers({
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  })
  const rangeHeader = event.request.headers.get('range')
  let status = 200
  let start = 0
  let end = size > 0 ? size - 1 : -1
  if (rangeHeader) {
    if (size === 0) {
      return new Response(null, {
        status: 416,
        headers: { 'Content-Range': 'bytes */0' },
      })
    }
    const range = parseRange(rangeHeader, size)
    if (!range || range.invalid) {
      headers.set('Content-Range', `bytes */${size}`)
      return new Response(null, { status: 416, headers })
    }
    start = range.start
    end = range.end
    status = 206
    headers.set('Content-Range', `bytes ${start}-${end}/${size}`)
    headers.set('Content-Length', String(end - start + 1))
  } else if (size > 0) {
    headers.set('Content-Length', String(size))
  }
  if (event.request.method === 'HEAD') {
    return new Response(null, { status, headers })
  }
  if (size === 0) {
    return new Response(new Uint8Array(0), { status, headers })
  }
  const CHUNK = 1024 * 1024
  let offset = start
  const stream = new ReadableStream({
    async pull(controller) {
      if (offset > end) {
        controller.close()
        return
      }
      const length = Math.min(CHUNK, end - offset + 1)
      try {
        const result = await rpc(client, { action: 'read', path, offset, length })
        const buffer = result.data
        if (!buffer || !buffer.byteLength) {
          offset = end + 1
          controller.close()
          return
        }
        const bytes = new Uint8Array(buffer)
        controller.enqueue(bytes)
        offset += bytes.byteLength
        if (offset > end) controller.close()
      } catch (error) {
        controller.error(error instanceof Error ? error : new Error(String(error)))
      }
    },
    cancel() {
      offset = end + 1
    },
  })
  return new Response(stream, { status, headers })
}

async function handleThumb(event, url, client) {
  const path = url.searchParams.get('path') || ''
  const size = Math.round(Number(url.searchParams.get('size')) || 256)
  if (!path) return new Response('missing path', { status: 400 })
  try {
    const result = await rpc(client, { action: 'thumb', path, size })
    const buffer = result.data
    if (!buffer || !buffer.byteLength) return new Response('empty', { status: 404 })
    return new Response(buffer, {
      status: 200,
      headers: {
        'Content-Type': result.mime || 'image/jpeg',
        'Cache-Control': 'private, max-age=300',
      },
    })
  } catch (error) {
    return new Response(String((error && error.message) || error), { status: 502 })
  }
}

self.addEventListener('fetch', (event) => {
  let url
  try {
    url = new URL(event.request.url)
  } catch {
    return
  }
  const isStream = url.pathname.endsWith(STREAM_PATH)
  const isThumb = url.pathname.endsWith(THUMB_PATH)
  if (!isStream && !isThumb) return
  event.respondWith(
    (async () => {
      const client = await findClient(event)
      if (!client) return new Response('no client', { status: 503 })
      return isStream ? handleStream(event, url, client) : handleThumb(event, url, client)
    })(),
  )
})
