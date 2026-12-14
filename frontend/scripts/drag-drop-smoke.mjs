// 网格拖拽冒烟测试：
// 1. 把文件拖到文件夹上（移动）；
// 2. 按住 Ctrl 拖拽 = 复制，并显示「复制到这里」高亮；
// 3. 从系统拖入文件到文件夹卡片，上传到该文件夹而不是当前目录。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const base = process.env.APP_BASE || 'http://127.0.0.1:8800'
const root = resolve(process.cwd(), '..')
const python = resolve(root, '.venv', 'Scripts', 'python.exe')
const stamp = Date.now()
const testName = `drag-drop-smoke-${stamp}`
const testDir = resolve(root, 'workspace', testName)
const targetDir = resolve(testDir, 'target')
const webDir = `/DragonServer服务目录/workspace/${testName}`
const movedName = 'source.txt'
const copiedName = 'copy.txt'
const droppedName = 'dropped.txt'
const treeMovedName = 'tree.txt'
const treeCopiedName = 'tree-copy.txt'
const movedText = `move ${stamp}\n`
const copiedText = `copy ${stamp}\n`
const droppedText = `drop ${stamp}\n`
const treeMovedText = `tree move ${stamp}\n`
const treeCopiedText = `tree copy ${stamp}\n`

function makeToken() {
  return execFileSync(
    python,
    ['-c', 'from src.account import create_access_token; print(create_access_token({"username":"dragon"}))'],
    { cwd: root, encoding: 'utf8' },
  ).trim()
}

const checks = []
function check(name, ok, detail = '') {
  checks.push({ name, ok })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`)
}

async function waitForFile(file, timeout = 30_000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (existsSync(file)) return true
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
  }
  return false
}

const token = makeToken()
mkdirSync(targetDir, { recursive: true })
writeFileSync(resolve(testDir, movedName), movedText, 'utf8')
writeFileSync(resolve(testDir, copiedName), copiedText, 'utf8')
writeFileSync(resolve(testDir, treeMovedName), treeMovedText, 'utf8')
writeFileSync(resolve(testDir, treeCopiedName), treeCopiedText, 'utf8')

const browser = await chromium.launch({
  headless: true,
  executablePath:
    process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
})
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
await context.addCookies([{ name: 'token', value: token, url: base }])
await context.addInitScript((value) => {
  localStorage.setItem('dragon.token', value)
}, token)
const page = await context.newPage()
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(`pageerror: ${error.message}`))
page.on('console', (msg) => {
  if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`)
})

const card = (name) => page.locator(`.dragon-file-card[data-path$="/${name}"]`)

/** 用真实鼠标拖拽：Playwright 会派发完整的 HTML5 drag 事件序列。 */
async function dragByMouse(sourceName, targetName) {
  await card(sourceName).dragTo(card(targetName))
}

/** 把网格卡片拖到左侧目录树的目标文件夹（合成事件，可控制 Ctrl）。 */
async function dragSyntheticToTree({ sourceName, targetLabel, ctrl = false }) {
  return page.evaluate(
    ({ sourceName, targetLabel, ctrl }) => {
      const source = document.querySelector(`.dragon-file-card[data-path$="/${sourceName}"]`)
      const target = Array.from(document.querySelectorAll('.dragon-tree-row')).find(
        (row) => row.querySelector('.dragon-tree-label')?.textContent === targetLabel,
      )
      if (!source || !target) return { ok: false, reason: 'card or tree row missing' }
      const data = new DataTransfer()
      source.dispatchEvent(
        new DragEvent('dragstart', {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      )
      target.dispatchEvent(
        new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
          ctrlKey: ctrl,
        }),
      )
      const highlighted = target.classList.contains('drop-target')
      const hint = target.getAttribute('data-drop-hint')
      target.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
          ctrlKey: ctrl,
        }),
      )
      source.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: data }))
      return { ok: true, highlighted, hint }
    },
    { sourceName, targetLabel, ctrl },
  )
}

/** 合成 Ctrl 拖拽 / 系统文件拖入：精确控制 dataTransfer 与修饰键。 */
async function dragSynthetic({ sourceName, targetName, ctrl = false, file = null }) {
  return page.evaluate(
    ({ sourceName, targetName, ctrl, file }) => {
      const source = document.querySelector(`.dragon-file-card[data-path$="/${sourceName}"]`)
      const target = document.querySelector(`.dragon-file-card[data-path$="/${targetName}"]`)
      if (!source || !target) return { ok: false, reason: 'card missing' }
      const data = new DataTransfer()
      if (file) {
        data.items.add(new File([file.text], file.name, { type: 'text/plain' }))
      } else {
        source.dispatchEvent(
          new DragEvent('dragstart', {
            bubbles: true,
            cancelable: true,
            dataTransfer: data,
          }),
        )
      }
      const over = new DragEvent('dragover', {
        bubbles: true,
        cancelable: true,
        dataTransfer: data,
        ctrlKey: ctrl,
      })
      target.dispatchEvent(over)
      const highlighted = target.classList.contains('drop-target')
      const hint = target.getAttribute('data-drop-hint')
      target.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
          ctrlKey: ctrl,
        }),
      )
      if (!file) {
        source.dispatchEvent(
          new DragEvent('dragend', { bubbles: true, dataTransfer: data }),
        )
      }
      return { ok: true, highlighted, hint }
    },
    { sourceName, targetName, ctrl, file },
  )
}

try {
  await page.goto(`${base}/files/#${webDir}?view=grid`, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.dragon-file-card', { timeout: 30_000 })
  await page.waitForFunction(
    (names) =>
      names.every((name) =>
        Array.from(document.querySelectorAll('.dragon-file-card .dragon-card-name')).some(
          (node) => node.textContent === name,
        ),
      ),
    [movedName, copiedName, treeMovedName, treeCopiedName, 'target'],
    { timeout: 30_000 },
  )
  check('网格视图加载测试文件', true)

  // ---------- 0. 空白处框选 + 单击清除 ----------
  const gridBox = await page.locator('.dragon-file-grid-virtual').boundingBox()
  const firstCardBox = await page.locator('.dragon-file-card').first().boundingBox()
  if (!gridBox || !firstCardBox) throw new Error('无法获取网格位置')
  // 从顶部 10px 内边距（空白）拉到第一张卡片内部，只框住第一张卡。
  const marqueeStart = { x: firstCardBox.x + 40, y: gridBox.y + 3 }
  const marqueeEnd = {
    x: firstCardBox.x + 10,
    y: firstCardBox.y + firstCardBox.height - 10,
  }
  await page.mouse.move(marqueeStart.x, marqueeStart.y)
  await page.mouse.down()
  await page.mouse.move(marqueeEnd.x, marqueeEnd.y, { steps: 8 })
  await page.mouse.up()
  await page.waitForFunction(
    () => document.querySelectorAll('.dragon-file-card.selected').length === 1,
    null,
    { timeout: 10_000 },
  )
  check('空白处拖拽框选卡片', true)
  const secondCardBox = await page.locator('.dragon-file-card').nth(1).boundingBox()
  if (!secondCardBox) throw new Error('无法获取第二张卡片位置')
  await page.keyboard.down('Control')
  await page.mouse.move(secondCardBox.x + 40, gridBox.y + 3)
  await page.mouse.down()
  await page.mouse.move(
    secondCardBox.x + 10,
    secondCardBox.y + secondCardBox.height - 10,
    { steps: 8 },
  )
  await page.mouse.up()
  await page.keyboard.up('Control')
  await page.waitForFunction(
    () => document.querySelectorAll('.dragon-file-card.selected').length === 2,
    null,
    { timeout: 10_000 },
  )
  check('Ctrl 框选追加选择', true)
  await page.mouse.click(marqueeStart.x, marqueeStart.y)
  await page.waitForFunction(
    () => document.querySelectorAll('.dragon-file-card.selected').length === 0,
    null,
    { timeout: 10_000 },
  )
  check('空白处单击清除选择', true)

  // ---------- 1. 鼠标拖拽移动 ----------
  await dragByMouse(movedName, 'target')
  const moved = await waitForFile(resolve(targetDir, movedName))
  check('拖到文件夹后文件被移动', moved && !existsSync(resolve(testDir, movedName)))
  await page.waitForFunction(
    (name) =>
      !Array.from(document.querySelectorAll('.dragon-file-card .dragon-card-name')).some(
        (node) => node.textContent === name,
      ),
    movedName,
    { timeout: 15_000 },
  )
  check('移动后源文件从当前目录消失', true)

  // ---------- 2. Ctrl 拖拽复制 ----------
  const copyResult = await dragSynthetic({
    sourceName: copiedName,
    targetName: 'target',
    ctrl: true,
  })
  check('Ctrl 拖拽显示复制高亮', copyResult.highlighted && copyResult.hint === '复制到这里', String(copyResult.hint))
  const copied = await waitForFile(resolve(targetDir, copiedName))
  check('Ctrl 拖拽复制文件且保留源文件', copied && existsSync(resolve(testDir, copiedName)))

  // ---------- 3. 系统文件拖入文件夹 ----------
  const dropResult = await dragSynthetic({
    sourceName: copiedName,
    targetName: 'target',
    file: { name: droppedName, text: droppedText },
  })
  check('系统文件拖入显示上传高亮', dropResult.highlighted && dropResult.hint === '上传到这里', String(dropResult.hint))
  const uploaded = await waitForFile(resolve(targetDir, droppedName), 40_000)
  check(
    '系统文件上传到文件夹卡片',
    uploaded && existsSync(resolve(targetDir, droppedName)),
  )
  check('拖拽后不残留高亮', (await page.locator('.dragon-file-card.drop-target').count()) === 0)

  // ---------- 4. 拖到左侧目录树 ----------
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll('.dragon-tree-label')).some(
        (node) => node.textContent === 'target',
      ),
    null,
    { timeout: 20_000 },
  )
  const treeRow = page
    .locator('.dragon-tree-row')
    .filter({ has: page.locator('.dragon-tree-label', { hasText: /^target$/ }) })
    .first()
  check('目录树显示目标文件夹', (await treeRow.count()) > 0)

  await card(treeMovedName).dragTo(treeRow)
  const treeMoved = await waitForFile(resolve(targetDir, treeMovedName))
  check(
    '拖到目录树后文件被移动',
    treeMoved && !existsSync(resolve(testDir, treeMovedName)),
  )

  const treeCopy = await dragSyntheticToTree({
    sourceName: treeCopiedName,
    targetLabel: 'target',
    ctrl: true,
  })
  check(
    '目录树 Ctrl 拖拽显示复制高亮',
    treeCopy.highlighted && treeCopy.hint === '复制到这里',
    String(treeCopy.hint),
  )
  const treeCopied = await waitForFile(resolve(targetDir, treeCopiedName))
  check(
    '目录树 Ctrl 拖拽复制文件且保留源文件',
    treeCopied && existsSync(resolve(testDir, treeCopiedName)),
  )
  check('目录树拖拽后不残留高亮', (await page.locator('.dragon-tree-row.drop-target').count()) === 0)

  // ---------- 5. 系统文件拖到目录树 ----------
  const treeDrop = await page.evaluate(
    ({ targetLabel, file }) => {
      const target = Array.from(document.querySelectorAll('.dragon-tree-row')).find(
        (row) => row.querySelector('.dragon-tree-label')?.textContent === targetLabel,
      )
      if (!target) return { ok: false, reason: 'tree row missing' }
      const data = new DataTransfer()
      data.items.add(new File([file.text], file.name, { type: 'text/plain' }))
      target.dispatchEvent(
        new DragEvent('dragover', {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      )
      const highlighted = target.classList.contains('drop-target')
      const hint = target.getAttribute('data-drop-hint')
      target.dispatchEvent(
        new DragEvent('drop', {
          bubbles: true,
          cancelable: true,
          dataTransfer: data,
        }),
      )
      return { ok: true, highlighted, hint }
    },
    { targetLabel: 'target', file: { name: 'tree-dropped.txt', text: 'tree upload\n' } },
  )
  check(
    '目录树接收系统文件显示上传高亮',
    treeDrop.highlighted && treeDrop.hint === '上传到这里',
    String(treeDrop.hint),
  )
  const treeUploaded = await waitForFile(resolve(targetDir, 'tree-dropped.txt'), 40_000)
  check('系统文件上传到目录树文件夹', treeUploaded)
} catch (error) {
  check('测试流程', false, error.message)
} finally {
  const benign = pageErrors.filter(
    (item) =>
      !item.includes('favicon')
      && !item.includes('Failed to load resource')
      && !item.includes('net::ERR_ABORTED'),
  )
  check('无页面异常', benign.length === 0, benign.slice(0, 3).join(' | '))
  await browser.close()
  rmSync(testDir, { recursive: true, force: true })
}

if (checks.some((item) => !item.ok)) process.exit(1)
console.log('DRAG DROP SMOKE OK')
