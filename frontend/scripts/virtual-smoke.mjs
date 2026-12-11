import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const dirName = `virtual-test-${Date.now()}`
const count = 300

const login = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'guest', password: 'guest' }),
})
const { access_token: token } = await login.json()
const auth = { Authorization: `Bearer ${token}` }

async function put(path, body) {
  const response = await fetch(`${base}/WEBDAV/${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'text/plain' },
    body,
  })
  if (!response.ok) throw new Error(`PUT ${path} -> ${response.status}`)
}

try {
  const mkdir = await fetch(`${base}/WEBDAV/${dirName}`, { method: 'MKCOL', headers: auth })
  if (!mkdir.ok) throw new Error(`MKCOL -> ${mkdir.status}`)

  for (let start = 0; start < count; start += 20) {
    await Promise.all(
      Array.from({ length: Math.min(20, count - start) }, (_, index) => {
        const number = String(start + index).padStart(3, '0')
        return put(`${dirName}/file-${number}.txt`, `virtual scroll ${number}`)
      }),
    )
  }

  const browser = await chromium.launch({
    headless: true,
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}#/${encodeURIComponent(dirName)}`)
  await page.waitForSelector('.ant-table-row', { timeout: 20_000 })

  const renderedRows = await page.locator('.ant-table-row').count()
  if (renderedRows >= count) {
    throw new Error(`列表没有虚拟化：渲染了 ${renderedRows}/${count} 行`)
  }
  console.log(`✓ 列表虚拟滚动：渲染 ${renderedRows}/${count} 行`)

  const scrollInfo = await page.evaluate(() => {
    const root = document.querySelector('.ant-table')
    if (!root) return null
    const candidates = Array.from(root.querySelectorAll('*')).filter(
      (element) => element.scrollHeight > element.clientHeight + 10,
    )
    const scroller = candidates.sort((a, b) => b.scrollHeight - a.scrollHeight)[0]
    if (!scroller) return null
    scroller.scrollTop = scroller.scrollHeight
    scroller.dispatchEvent(new Event('scroll', { bubbles: true }))
    return { className: scroller.className, scrollHeight: scroller.scrollHeight }
  })
  if (!scrollInfo) throw new Error('没有找到虚拟列表的滚动容器')
  await page.waitForTimeout(800)
  const lastFileVisible = await page.getByText('file-299.txt', { exact: true }).count()
  if (!lastFileVisible) {
    throw new Error('滚动到底部后没有渲染最后一个文件')
  }
  console.log('✓ 列表滚动到底部')

  await page.locator('.ant-segmented-item').nth(1).click()
  await page.waitForSelector('.dragon-file-grid-virtual', { timeout: 10_000 })
  await page.waitForTimeout(300)
  const renderedCards = await page.locator('.dragon-file-card').count()
  if (renderedCards >= count) {
    throw new Error(`网格没有虚拟化：渲染了 ${renderedCards}/${count} 张卡片`)
  }
  console.log(`✓ 网格虚拟滚动：渲染 ${renderedCards}/${count} 张卡片`)

  await browser.close()
  console.log('VIRTUAL SMOKE OK')
} finally {
  await fetch(`${base}/WEBDAV/${dirName}`, { method: 'DELETE', headers: auth }).catch(() => {})
}
