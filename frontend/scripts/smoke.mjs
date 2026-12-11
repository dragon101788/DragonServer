import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const username = process.env.TEST_USER || 'guest'
const password = process.env.TEST_PASS || 'guest'
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const suffix = Date.now()
const folderName = `ui-smoke-${suffix}`
const renamed = `${folderName}-2`
const uploadName = `ui-upload-${suffix}.txt`
const bigName = `ui-big-${suffix}.bin`
const bigSize = 9 * 1024 * 1024
const moveSrc = `mv-src-${suffix}`
const moveDst = `mv-dst-${suffix}`
const batchA = `batch-a-${suffix}`
const batchB = `batch-b-${suffix}`

const loginResponse = await fetch(`${base}/api/verify`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username, password }),
})
if (!loginResponse.ok) {
  throw new Error(`登录失败：HTTP ${loginResponse.status}`)
}
const { access_token: token } = await loginResponse.json()

const browser = await chromium.launch({
  headless: true,
  executablePath: chromePath,
})
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } })
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

const tableRow = (text) => page.locator('.ant-table-row', { hasText: text }).first()

try {
  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.waitForSelector('.dragon-panel', { timeout: 20_000 })
  await page.waitForSelector('.ant-table-row', { timeout: 20_000 })

  const createFolder = async (name) => {
    await page.getByRole('button', { name: '新建文件夹' }).click()
    await page.getByPlaceholder('文件夹名称').fill(name)
    await page.locator('.ant-modal-footer').getByRole('button', { name: /创\s*建/ }).click()
    await tableRow(name).waitFor({ timeout: 15_000 })
  }

  // 新建文件夹
  await createFolder(folderName)
  console.log('✓ 新建文件夹')

  // 上传文件
  const dir = mkdtempSync(join(tmpdir(), 'dragon-ui-'))
  const uploadPath = join(dir, uploadName)
  writeFileSync(uploadPath, 'hello from dragon ui smoke\n', 'utf8')
  await page.locator('input[type=file]').nth(0).setInputFiles(uploadPath)
  await page.waitForSelector('.dragon-upload-panel', { timeout: 10_000 })
  await tableRow(uploadName).waitFor({ timeout: 30_000 })
  console.log('✓ 上传文件')

  // 大文件走 Content-Range 分块上传
  const bigPath = join(dir, bigName)
  writeFileSync(bigPath, Buffer.alloc(bigSize, 7))
  await page.locator('input[type=file]').nth(0).setInputFiles(bigPath)
  await tableRow(bigName).waitFor({ timeout: 60_000 })
  const propResponse = await fetch(`${base}/WEBDAV/${encodeURIComponent(bigName)}`, {
    method: 'PROPFIND',
    headers: {
      Authorization: `Bearer ${token}`,
      Depth: '0',
      'Content-Type': 'application/xml',
    },
    body: '<?xml version="1.0"?><D:propfind xmlns:D="DAV:"><D:prop><D:getcontentlength/></D:prop></D:propfind>',
  })
  const propXml = await propResponse.text()
  const sizeMatch = propXml.match(/getcontentlength>(\d+)</)
  if (!sizeMatch || Number(sizeMatch[1]) !== bigSize) {
    throw new Error(`分块上传大小不正确：${sizeMatch?.[1] ?? 'missing'} != ${bigSize}`)
  }
  console.log('✓ 分块上传')

  // 重命名
  await tableRow(folderName).getByRole('button', { name: '更多操作' }).click()
  await page.getByText('重命名', { exact: true }).click()
  await page.getByPlaceholder('新名称').fill(renamed)
  await page.locator('.ant-modal-footer').getByRole('button', { name: /保\s*存/ }).click()
  await tableRow(renamed).waitFor({ timeout: 15_000 })
  console.log('✓ 重命名')

  // 删除文件夹
  const folderRow = tableRow(renamed)
  await folderRow.getByRole('button', { name: '更多操作' }).click()
  await page.getByText('删除', { exact: true }).click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await folderRow.waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 删除文件夹')

  // 删除上传的文件（上传面板仍会显示任务名，所以只检查表格行）
  const uploadRow = tableRow(uploadName)
  await uploadRow.getByRole('button', { name: '更多操作' }).click()
  await page.getByText('删除', { exact: true }).click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await uploadRow.waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 删除文件')

  // 删除大文件
  const bigRow = tableRow(bigName)
  await bigRow.getByRole('button', { name: '更多操作' }).click()
  await page.getByText('删除', { exact: true }).click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await bigRow.waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 删除大文件')

  // 移动 / 复制
  await createFolder(moveSrc)
  await createFolder(moveDst)

  await tableRow(moveSrc).getByRole('button', { name: '更多操作' }).click()
  await page.getByText('移动到…', { exact: true }).click()
  const moveModal = page.getByRole('dialog', { name: /移动「/ })
  await moveModal.getByText(moveDst, { exact: true }).click()
  await page.getByRole('button', { name: '移动到这里' }).click()
  await tableRow(moveSrc).waitFor({ state: 'detached', timeout: 15_000 })

  await tableRow(moveDst).locator('.dragon-file-name').click()
  await tableRow(moveSrc).waitFor({ timeout: 15_000 })

  await tableRow(moveSrc).getByRole('button', { name: '更多操作' }).click()
  await page.getByText('复制到…', { exact: true }).click()
  const copyModal = page.getByRole('dialog', { name: /复制「/ })
  await copyModal.getByText('我的文件', { exact: true }).click()
  await page.getByRole('button', { name: '复制到这里' }).click()
  await page.locator('.dragon-breadcrumb').getByText('我的文件').click()
  await tableRow(moveSrc).waitFor({ timeout: 15_000 })
  console.log('✓ 移动/复制')

  // 多选批量删除
  await createFolder(batchA)
  await createFolder(batchB)
  await tableRow(batchA).getByRole('checkbox').check()
  await tableRow(batchB).getByRole('checkbox').check()
  await page.locator('.dragon-toolbar').getByRole('button', { name: /删\s*除/ }).click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await tableRow(batchA).waitFor({ state: 'detached', timeout: 15_000 })
  await tableRow(batchB).waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 批量删除')

  if (pageErrors.length) {
    throw new Error(`页面异常：${pageErrors.join(' | ')}`)
  }

  console.log('SMOKE OK')
} finally {
  for (const name of [moveSrc, moveDst, batchA, batchB]) {
    await fetch(`${base}/WEBDAV/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {})
  }
  await browser.close()
}
