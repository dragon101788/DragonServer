import { writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const username = process.env.TEST_USER || 'guest'
const password = process.env.TEST_PASS || 'guest'
// 分享功能只允许普通账号（guest 被后端拒绝），分享用例单独用另一个普通账号。
const shareUsername = process.env.SHARE_TEST_USER || 'phoebe'
const sharePassword = process.env.SHARE_TEST_PASS || 'phoebe'
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const suffix = Date.now()
const folderName = `ui-smoke-${suffix}`
const renamed = `${folderName}-2`
const uploadName = `ui-upload-${suffix}.txt`
const previewName = `ui-preview-${suffix}.txt`
const previewText = `dragon preview ${suffix}`
const shareName = `ui-share-${suffix}.txt`
const imageName = `ui-image-${suffix}.png`
const htmlName = `ui-html-${suffix}.html`
const htmlMarkup = `<!doctype html><html><body><div id="ok">html-ok</div><script>try{parent.document.body.dataset.pwned='1'}catch(e){};document.title='html-ok'</script></body></html>`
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
const page = await browser.newPage({ viewport: { width: 1280, height: 2200 } })
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(String(error)))

const tableRow = (text) => page.locator('.dragon-list-row', { hasText: text }).first()
const openMore = async () => {
  await page.getByRole('button', { name: '更多', exact: true }).click()
  await page.waitForSelector('.ant-dropdown:visible')
}
const menuItem = (text) =>
  page.locator('.ant-dropdown:visible').getByText(text, { exact: true }).last()

try {
  await page.goto(`${base}/files/?token=${encodeURIComponent(token)}`, {
    waitUntil: 'domcontentloaded',
  })
  await page.waitForSelector('.dragon-list', { timeout: 20_000 })
  await page.waitForSelector('.dragon-list-row', { timeout: 20_000 })

  // 虚拟列表只渲染可视区域；按修改时间倒序，保证新上传的文件在顶部可见
  const modifiedSort = page.locator('.dragon-list-col-modified .dragon-list-sort')
  await modifiedSort.click()
  await modifiedSort.click()

  const createFolder = async (name) => {
    await openMore()
    await page
      .locator('.ant-dropdown:visible')
      .getByText('新建文件夹', { exact: true })
      .click()
    await page.getByPlaceholder('文件夹名称').fill(name)
    await page.locator('.ant-modal-footer').getByRole('button', { name: /创\s*建/ }).click()
    await page
      .locator('.ant-modal-wrap')
      .waitFor({ state: 'hidden', timeout: 8_000 })
      .catch(() => {})
    await tableRow(name).waitFor({ timeout: 15_000 })
    await page.waitForTimeout(250)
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

  // 文本预览
  const previewPath = join(dir, previewName)
  writeFileSync(previewPath, previewText, 'utf8')
  await page.locator('input[type=file]').nth(0).setInputFiles(previewPath)
  await tableRow(previewName).waitFor({ timeout: 30_000 })
  await tableRow(previewName).locator('.dragon-file-name').click()
  const previewDialog = page.getByRole('dialog', { name: previewName })
  await previewDialog.waitFor({ timeout: 15_000 })
  await page.waitForFunction(
    (text) => document.querySelector('.dragon-text-viewer')?.textContent?.includes(text),
    previewText,
    { timeout: 15_000 },
  )
  await previewDialog
    .locator('.dragon-doc-actions button[aria-label="关闭"]')
    .click()
  console.log('✓ 文本预览')

  // 图片预览
  const imagePath = join(dir, imageName)
  writeFileSync(
    imagePath,
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
      'base64',
    ),
  )
  await page.locator('input[type=file]').nth(0).setInputFiles(imagePath)
  await tableRow(imageName).waitFor({ timeout: 30_000 })
  await tableRow(imageName).locator('.dragon-file-name').click()
  await page.waitForSelector('.yarl__root', { timeout: 15_000 })
  await page.waitForSelector('.yarl__slide_image', { timeout: 15_000 })
  await page.keyboard.press('Escape')
  await page.waitForSelector('.yarl__root', { state: 'detached', timeout: 15_000 })
  console.log('✓ 图片预览')

  // HTML 沙箱预览
  const htmlPath = join(dir, htmlName)
  writeFileSync(htmlPath, htmlMarkup, 'utf8')
  await page.locator('input[type=file]').nth(0).setInputFiles(htmlPath)
  await tableRow(htmlName).waitFor({ timeout: 30_000 })
  await tableRow(htmlName).locator('.dragon-file-name').click()
  const htmlDialog = page.getByRole('dialog', { name: htmlName })
  await htmlDialog.waitFor({ timeout: 15_000 })
  const htmlFrame = page.frameLocator('iframe.dragon-preview-html')
  await htmlFrame.getByText('html-ok').waitFor({ timeout: 15_000 })
  const pwned = await page.evaluate(() => document.body.dataset.pwned)
  if (pwned) {
    throw new Error('HTML 预览没有隔离父页面')
  }
  await htmlDialog
    .locator('.dragon-doc-actions button[aria-label="关闭"]')
    .click()
  console.log('✓ HTML 沙箱预览')

  // 搜索
  await page.getByRole('button', { name: '搜索' }).click()
  const searchInput = page.getByPlaceholder('在当前目录搜索…')
  await searchInput.fill(previewName)
  await searchInput.press('Enter')
  await page.waitForFunction(
    (name) => document.body.innerText.includes('搜索') && document.body.innerText.includes(name),
    previewName,
    { timeout: 30_000 },
  )
  console.log('✓ 搜索')
  await page.keyboard.press('Control+f')
  await searchInput.fill('')
  await searchInput.press('Enter')

  // 分享（guest 不能创建分享，使用独立普通账号、独立页面测试）
  const shareAuth = await fetch(`${base}/api/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: shareUsername, password: sharePassword }),
  })
  if (!shareAuth.ok) {
    throw new Error(`分享测试账号登录失败：HTTP ${shareAuth.status}`)
  }
  const { access_token: shareToken } = await shareAuth.json()
  const shareFileResponse = await fetch(`${base}/WEBDAV/${encodeURIComponent(shareName)}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${shareToken}`,
      'Content-Type': 'text/plain; charset=utf-8',
    },
    body: previewText,
  })
  if (!shareFileResponse.ok) {
    throw new Error(`准备分享文件失败：HTTP ${shareFileResponse.status}`)
  }
  const sharePage = await browser.newPage({ viewport: { width: 1280, height: 2200 } })
  const shareErrors = []
  sharePage.on('pageerror', (error) => shareErrors.push(String(error)))
  try {
    await sharePage.goto(`${base}/files/?token=${encodeURIComponent(shareToken)}`, {
      waitUntil: 'domcontentloaded',
    })
    await sharePage.waitForSelector('.dragon-list-row', { timeout: 20_000 })
    const shareRow = sharePage.locator('.dragon-list-row', { hasText: shareName }).first()
    await shareRow.waitFor({ timeout: 20_000 })
    await shareRow.getByRole('button', { name: '更多操作' }).click()
    await sharePage
      .locator('.ant-dropdown:visible')
      .getByText('分享', { exact: true })
      .last()
      .click()
    const shareDialog = sharePage.getByRole('dialog', { name: /分享「/ })
    await shareDialog.waitFor({ timeout: 15_000 })
    // 当前分享弹窗先展示有效期/权限表单，点击「创建分享」后才生成链接。
    await shareDialog.getByRole('button', { name: /创建分享/ }).click()
    const shareInput = shareDialog.locator('input.ant-input').first()
    await shareInput.waitFor({ state: 'visible', timeout: 20_000 })
    let shareLink = ''
    for (let index = 0; index < 20; index += 1) {
      shareLink = await shareInput.inputValue()
      if (shareLink) break
      await sharePage.waitForTimeout(250)
    }
    if (!shareLink.includes('/s/')) {
      const errorText = await shareDialog
        .locator('.ant-alert-error')
        .innerText()
        .catch(() => '')
      throw new Error(`分享链接格式不正确：${shareLink} ${errorText}`)
    }
    await shareDialog
      .locator('.ant-modal-footer')
      .getByRole('button', { name: /关\s*闭/ })
      .click()
    if (shareErrors.length) throw new Error(`分享页面异常：${shareErrors.join(' | ')}`)
    console.log('✓ 分享')

    // 分享链接是独立的分享域名页面；本地测试把分享域名解析到本机并使用自签证书。
    const shareUrl = new URL(shareLink)
    const shareBrowser = await chromium.launch({
      headless: true,
      executablePath: chromePath,
      args: [`--host-resolver-rules=MAP ${shareUrl.hostname} 127.0.0.1`],
    })
    try {
      const sharedContext = await shareBrowser.newContext({ ignoreHTTPSErrors: true })
      const sharedPage = await sharedContext.newPage()
      await sharedPage.goto(shareLink, { waitUntil: 'domcontentloaded' })
      await sharedPage.waitForSelector('.single-page', { timeout: 20_000 })
      await sharedPage.waitForFunction(
        (text) => document.body.innerText.includes(text),
        previewText,
        { timeout: 15_000 },
      )
      await sharedContext.close()
    } finally {
      await shareBrowser.close()
    }
    console.log('✓ 分享链接打开')
  } finally {
    await sharePage.close()
    // 清理本次创建的分享记录和测试文件，避免残留。
    try {
      const listResponse = await fetch(`${base}/api/shares`, {
        headers: { Authorization: `Bearer ${shareToken}` },
      })
      if (listResponse.ok) {
        const { shares = [] } = await listResponse.json()
        for (const item of shares) {
          if (item.path === `/${shareName}`) {
            await fetch(`${base}/api/shares/${encodeURIComponent(item.id)}`, {
              method: 'DELETE',
              headers: { Authorization: `Bearer ${shareToken}` },
            })
          }
        }
      }
    } catch {
      /* 清理失败不影响主流程 */
    }
    await fetch(`${base}/WEBDAV/${encodeURIComponent(shareName)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${shareToken}` },
    }).catch(() => {})
  }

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
  await menuItem('重命名').click()
  await page.getByPlaceholder('新名称').fill(renamed)
  await page.locator('.ant-modal-footer').getByRole('button', { name: /保\s*存/ }).click()
  await tableRow(renamed).waitFor({ timeout: 15_000 })
  console.log('✓ 重命名')

  // 删除文件夹
  const folderRow = tableRow(renamed)
  await folderRow.getByRole('button', { name: '更多操作' }).click()
  await menuItem('删除').click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await folderRow.waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 删除文件夹')

  // 删除上传的文件（上传面板仍会显示任务名，所以只检查表格行）
  // 删除预览测试文件
  const previewRow = tableRow(previewName)
  await previewRow.getByRole('button', { name: '更多操作' }).click()
  await menuItem('删除').click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await previewRow.waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 删除预览文件')

  const uploadRow = tableRow(uploadName)
  await uploadRow.getByRole('button', { name: '更多操作' }).click()
  await menuItem('删除').click()
  await page
    .locator('.ant-modal-confirm-btns')
    .getByRole('button', { name: /删\s*除/ })
    .click()
  await uploadRow.waitFor({ state: 'detached', timeout: 15_000 })
  console.log('✓ 删除文件')

  // 删除大文件
  const bigRow = tableRow(bigName)
  await bigRow.getByRole('button', { name: '更多操作' }).click()
  await menuItem('删除').click()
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
  await menuItem('移动到…').click()
  const moveModal = page.getByRole('dialog', { name: /移动「/ })
  await moveModal.getByText(moveDst, { exact: true }).click()
  await page.getByRole('button', { name: '移动到这里' }).click()
  await tableRow(moveSrc).waitFor({ state: 'detached', timeout: 15_000 })

  await tableRow(moveDst).locator('.dragon-file-name').click()
  await tableRow(moveSrc).waitFor({ timeout: 15_000 })

  await tableRow(moveSrc).getByRole('button', { name: '更多操作' }).click()
  await menuItem('复制到…').click()
  const copyModal = page.getByRole('dialog', { name: /复制「/ })
  await copyModal.getByText('我的文件', { exact: true }).click()
  await page.getByRole('button', { name: '复制到这里' }).click()
  // 首页按钮现在进入「位置」首页；测试需要回到云盘根目录。
  await page.evaluate(() => { location.hash = '#/' })
  await tableRow(moveSrc).waitFor({ timeout: 15_000 })
  console.log('✓ 移动/复制')

  // 多选批量删除
  await createFolder(batchA)
  await createFolder(batchB)
  await page.locator('.dragon-pathbar').getByRole('button', { name: '多选', exact: true }).click()
  await tableRow(batchA).getByRole('checkbox').check({ force: true })
  await tableRow(batchB).getByRole('checkbox').check({ force: true })
  await page.locator('.dragon-selection-bar').getByRole('button', { name: /删\s*除/ }).click()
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
  for (const name of [
    folderName,
    renamed,
    uploadName,
    bigName,
    previewName,
    imageName,
    htmlName,
    moveSrc,
    moveDst,
    batchA,
    batchB,
  ]) {
    await fetch(`${base}/WEBDAV/${encodeURIComponent(name)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }).catch(() => {})
  }
  await browser.close()
}
