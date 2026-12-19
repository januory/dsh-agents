import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { basename } from 'node:path'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { solidPng } from './png.mjs'

const require = createRequire('/Volumes/Data/Projects/GitHub/deepseek-harness/package.json')
const { chromium } = require(process.env.PLAYWRIGHT_PATH ?? '/Volumes/Data/Projects/GitHub/deepseek-harness/node_modules/.pnpm/playwright@1.61.1/node_modules/playwright')
const root = join(import.meta.dirname, '..')
const out = join(root, 'tmp')
mkdirSync(out, { recursive: true })
const log = readFileSync(join(out, 'web.log'), 'utf8')
const url = log.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/)?.[0]
if (url === undefined) throw new Error('no startup URL in tmp/web.log')
const executablePath = process.env.PROBE_CHROME_PATH ?? join(homedir(), 'Library/Caches/ms-playwright/chromium-1248/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')
const skipTurns = process.env.SKIP_TURNS === '1'
// Boot the test server with SSH_CONNECTION set: the directory picker then stays
// in-browser instead of opening an OS chooser on the operator's desktop.

const browser = await chromium.launch({ headless: true, executablePath })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
// A view persisted before the launch options existed must still hydrate.
const probeModel = process.env.PROBE_MODEL ?? ''
// Codex probe turns are paid for by the account; keep them on the cheap default.
const probeCodexModel = process.env.PROBE_CODEX_MODEL ?? 'gpt-6-luna'
await page.addInitScript(([model, codexModel]) => {
  // The blank new-session view is keyed by the empty session id.
  const blank = { ...(model === '' ? {} : { claude: { '': { model } } }), ...(codexModel === '' ? {} : { codex: { '': { model: codexModel } } }) }
  if (localStorage.getItem('dsh.agents.view.v1') === null) localStorage.setItem('dsh.agents.view.v1', JSON.stringify({ source: 'dsh', selected: {}, query: '', expanded: {}, showArchived: false, groupBy: 'project', launch: blank }))
}, [probeModel, probeCodexModel])
const errors = []
let expectUploadFailure = false
page.on('console', msg => {
  if (msg.type() !== 'error' && msg.type() !== 'warning') return
  if (expectUploadFailure && /agent-cli\.upload|Failed to load resource/.test(`${msg.text()} ${msg.location()?.url ?? ''}`)) return
  errors.push(`[console.${msg.type()}] ${msg.text()}`)
})
page.on('pageerror', error => errors.push(`[pageerror] ${error.message}`))
const shot = name => page.screenshot({ path: join(out, `${name}.png`), fullPage: false })
const only = process.env.ONLY === undefined ? null : new Set(process.env.ONLY.split(','))
const step = async (name, fn) => {
  if (only !== null && !only.has(name)) return
  try {
    await fn()
    console.log('ok', name)
  } catch (error) {
    await shot(`fail-${name}`)
    console.log('FAIL', name, error.message.split('\n')[0])
    if (errors.length > 0) console.log(errors.slice(0, 8).join('\n'))
    throw error
  }
}
const cardBox = selector => page.evaluate(sel => {
  const el = document.querySelector(sel)
  if (el === null) return null
  const r = el.getBoundingClientRect()
  const s = getComputedStyle(el)
  return { w: Math.round(r.width), h: Math.round(r.height), radius: s.borderRadius, padTop: s.paddingTop }
}, selector)
let dshCard = null
const switcher = () => page.locator('button[aria-label="切换工作区"], button[aria-label="Switch workspace"]').first()
const pickWorkspace = async label => {
  for (let i = 0; i < 3; i++) {
    if (await page.locator('[role="dialog"]').count() === 0) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  await switcher().click()
  await page.getByText(new RegExp(`^(${label})$`)).first().click()
  await page.waitForTimeout(600)
}
// The floating panel dismisses on outside presses like dsh's, so reopen it after clicking elsewhere.
const ensurePanel = async () => {
  if (await page.locator('[data-session-panel]').count() > 0) return
  const toggle = page.locator('[data-session-panel-toggle]')
  await toggle.waitFor({ timeout: 15_000 })
  await toggle.click()
  await page.locator('[data-session-panel]').waitFor({ timeout: 5000 })
}

let productTitle = ''
let foreignTitle = ''

await step('load', async () => {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await switcher().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(1500)
  // dsh owns the tab title until a foreign session opens; keep its product half.
  productTitle = (await page.evaluate(() => document.title)).split(' — ').at(-1)
  const notice = page.getByRole('button', { name: /^(继续|Continue)$/ })
  if (await notice.count() > 0) {
    await notice.first().click()
    await page.waitForTimeout(600)
  }
  for (let i = 0; i < 3; i++) {
    if (await page.locator('[role="dialog"]').count() === 0) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(500)
  }
  const state = await page.evaluate(() => {
    const header = document.querySelector('[data-slot="sidebar.workspaces"] [class*="_sectionHeader"]')
    const label = header?.querySelector('[class*="_sectionLabel"]')
    return { headerText: header?.textContent ?? '', labelDisplay: label ? getComputedStyle(label).display : 'missing', firstChildOwned: header?.firstElementChild?.hasAttribute('data-dsh-agents-source') ?? false }
  })
  console.log('  header:', JSON.stringify(state))
  if (!/DSH/.test(state.headerText) || state.labelDisplay !== 'none' || !state.firstChildOwned) throw new Error('dropdown not placed in the shipped section header')
  dshCard = await cardBox('[data-slot="conversation.composer.bar"] [class*="card"]')
  await shot('ui-01-dsh')
})

await step('switch-claude', async () => {
  await pickWorkspace('Claude 工作区|Claude workspace')
  await page.locator('[data-row-key^="agent:claude:"]').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)
  await shot('ui-02-claude-list')
  console.log('  claude rows visible:', await page.locator('[data-row-key^="agent:claude:"]').count())
})

await step('open-transcript', async () => {
  await page.locator('[data-row-key^="agent:claude:"]').nth(1).click()
  await page.locator('[class*="dag-transcript"]').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(1200)
  const dy = await page.evaluate(() => {
    const row = document.querySelector('[data-disclosure-row]')
    if (row === null) return 0
    const lead = row.querySelector('[class*="leading"]').getBoundingClientRect()
    const title = row.querySelector('[class*="title"]').getBoundingClientRect()
    return Math.abs((lead.top + lead.bottom) / 2 - (title.top + title.bottom) / 2)
  })
  if (dy > 1) throw new Error(`disclosure icon/title misaligned by ${dy}px`)
  await shot('ui-03-claude-transcript')
  console.log('  transcript items rendered:', await page.locator('[class*="dag-transcript"] > *').count())
})

await step('tab-title', async () => {
  const title = await page.evaluate(() => document.title)
  if (!title.endsWith(` — ${productTitle}`)) throw new Error(`tab title "${title}" lost the product title "${productTitle}"`)
  if (title === productTitle) throw new Error('an open session did not lead the tab title')
  foreignTitle = title
  console.log('  tab title:', title)
})

await step('turn-fold', async () => {
  await page.locator('[data-dag-flow="turnprocess"] button').first().waitFor({ timeout: 10_000 })
  const control = page.locator('[data-dag-flow="turnprocess"] button:not([disabled])').first()
  if (await control.count() === 0) {
    await shot('ui-03c-turn-fold')
    return
  }
  const initial = await control.getAttribute('aria-expanded')
  const rowsBefore = await page.locator('[data-process-activity], [class*="dag-disclosure"]').count()
  await control.click()
  await page.waitForTimeout(400)
  const toggled = await control.getAttribute('aria-expanded')
  if (toggled === initial) throw new Error('turn process header did not toggle')
  if (toggled !== 'true') {
    await control.click()
    await page.waitForTimeout(400)
  }
  const rowsAfter = await page.locator('[data-process-activity], [class*="dag-disclosure"]').count()
  if (initial !== 'true' && rowsAfter <= rowsBefore) throw new Error('expanding a folded turn revealed no process content')
  const group = page.locator('[data-process-activity]').first()
  if (await group.count() > 0) {
    await group.click()
    await page.waitForTimeout(400)
    if (await page.locator('[class*="dag-disclosure"]').count() === 0) throw new Error('opening a process group revealed no process rows')
  }
  await shot('ui-03c-turn-fold')
  if (await group.count() > 0 && await group.getAttribute('aria-expanded') === 'true') await group.click()
  await control.click()
  await page.waitForTimeout(300)
})

await step('expand-tool', async () => {
  const tool = page.locator('[class*="dag-toolRow"]').first()
  if (await tool.count() > 0) {
    await tool.click()
    await page.waitForTimeout(600)
    await shot('ui-03b-tool-open')
  }
})

await step('to-bottom-button', async () => {
  await page.locator('[data-row-key^="agent:claude:"]').first().click()
  await page.locator('[class*="dag-transcript"]').waitFor({ timeout: 30_000 })
  const body = page.locator('[class*="dag-body-"]').first()
  await body.evaluate(el => { el.scrollTop = Math.max(0, el.scrollHeight / 2) })
  const button = page.locator('[class*="dag-toBottom"]')
  await button.waitFor({ timeout: 10_000 })
  const geo = await button.evaluate(el => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })
  if (geo.w !== 34 || geo.h !== 34) throw new Error(`scroll-to-bottom control is not the 34px circle: ${JSON.stringify(geo)}`)
  await shot('ui-03d-to-bottom')
  await button.click()
  await page.waitForFunction(() => document.querySelector('[class*="dag-toBottom"]') === null, null, { timeout: 5000 })
})

await step('goal-bar', async () => {
  const key = 'agent:claude:84dbe929-a36b-452f-94ee-94bfc342cd0a'
  const group = page.locator('[class*="dag-projectRow"]').filter({ hasText: 'dsh-agents' }).first()
  if (await group.count() > 0 && await group.getAttribute('aria-expanded') !== 'true') {
    await group.click()
    await page.waitForTimeout(300)
  }
  const row = page.locator(`[data-row-key="${key}"]`)
  if (await row.count() === 0) {
    console.log('skip goal-bar: fixture session is not listed')
    return
  }
  await row.scrollIntoViewIfNeeded()
  await page.evaluate(k => { document.querySelector(`[data-row-key="${k}"]`).click() }, key)
  await page.locator('[data-composer-card]').waitFor({ timeout: 15_000 })
  await page.waitForTimeout(1500)
  const bar = page.locator('[data-goal-bar]')
  if (await bar.count() === 0) {
    console.log('skip goal-bar: fixture session has no active goal')
    return
  }
  const info = await bar.evaluate(el => {
    const card = document.querySelector('[data-composer-card]')
    return {
      text: (el.textContent ?? '').slice(0, 80),
      objective: (el.querySelector('[class*="objective"]')?.textContent ?? '').trim(),
      aboveComposer: card !== null && el.getBoundingClientRect().bottom <= card.getBoundingClientRect().top,
      hasGlyph: el.querySelector('svg') !== null,
    }
  })
  if (!/进行中|Active/.test(info.text)) throw new Error(`goal bar missing the phase label: ${JSON.stringify(info)}`)
  if (info.objective === '') throw new Error(`goal bar shows no objective: ${JSON.stringify(info)}`)
  if (!info.aboveComposer) throw new Error(`goal bar is not docked above the composer: ${JSON.stringify(info)}`)
  if (!info.hasGlyph) throw new Error('goal bar missing the goal glyph')
  await shot('ui-03e-goal-bar')
})

await step('top-new-session', async () => {
  if (await page.locator('[class*="dag-blank"]').count() !== 0) throw new Error('the blank new-session row is still rendered')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  // The provider label arrives with the provider list; the hero falls back to the id until then.
  await page.waitForFunction(() => /新的 Claude 会话|New Claude session/.test(document.querySelector('[class*="dag-heroTitle"]')?.textContent ?? ''), null, { timeout: 15_000 }).catch(() => {})
  const hero = await page.locator('[class*="dag-heroTitle"]').first().textContent()
  if (!/新的 Claude 会话|New Claude session/.test(hero ?? '')) throw new Error(`top button did not open a Claude session: ${hero}`)
  if (await page.locator('[data-slot="main.conversation"] [class*="dag-page"]').count() !== 0) throw new Error('a dsh conversation was created instead')
  const ours = await cardBox('[class*="dag-box-Composer"]')
  if (dshCard !== null && ours !== null && (Math.abs(ours.w - dshCard.w) > 2 || Math.abs(ours.h - dshCard.h) > 4 || ours.radius !== dshCard.radius || ours.padTop !== dshCard.padTop)) {
    throw new Error(`composer card differs from dsh: ${JSON.stringify(ours)} vs ${JSON.stringify(dshCard)}`)
  }
  await shot('ui-03c-top-new')
})

await step('model-menu', async () => {
  const trigger = page.locator('button[aria-label="模型"], button[aria-label="Model"]')
  await trigger.click()
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
  const root = await page.locator('[role="menu"] [role="menuitem"]').allTextContents()
  if (root.length !== 2) throw new Error(`model root should list the model and effort rows: ${JSON.stringify(root)}`)
  await page.locator('[role="menu"] [role="menuitem"]').first().click()
  await page.waitForFunction(() => document.querySelectorAll('[role="menu"] [role="menuitem"]').length > 2, null, { timeout: 30_000 })
  await page.waitForTimeout(400)
  await shot('ui-04-models')
  const items = await page.locator('[role="menu"] [role="menuitem"]').allTextContents()
  console.log('  model items:', items.slice(0, 8).join(' | '))
  await page.keyboard.press('Escape')
  await page.waitForTimeout(200)
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
})

await step('mode-menu', async () => {
  await page.locator('button[aria-label="模式"], button[aria-label="Mode"]').click()
  await page.waitForTimeout(400)
  await shot('ui-04b-modes')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
})

await step('effort-menu', async () => {
  const trigger = page.locator('button[aria-label="模型"], button[aria-label="Model"]')
  const rows = page.locator('[role="menu"] [role="menuitem"]')
  await trigger.click()
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
  await rows.nth(1).click()
  await page.waitForTimeout(300)
  const items = await rows.allTextContents()
  if (!items.some(x => /^(低|Low)$/.test(x)) || !items.some(x => /^(高|High)$/.test(x))) throw new Error(`effort levels missing: ${JSON.stringify(items)}`)
  await rows.filter({ hasText: /^(高|High)$/ }).last().click()
  await page.waitForTimeout(300)
  const chip = await trigger.textContent()
  if (!/·\s*(高|High)/.test(chip)) throw new Error(`model trigger did not carry the effort: ${chip}`)
  await trigger.click()
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
  await rows.nth(1).click()
  await page.waitForTimeout(200)
  await rows.filter({ hasText: /^(默认强度|Default effort)$/ }).last().click()
  await page.waitForTimeout(300)
})

await step('session-model', async () => {
  const stateFile = join(out, 'home', 'agent-cli', 'state.json')
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8'))
  const record = key => state().settings?.sessions?.[key]
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const rowKeys = await page.locator('[data-row-key^="agent:claude:"]').evaluateAll(els => els.map(el => el.getAttribute('data-row-key')))
  if (rowKeys.length < 2) {
    console.log('skip session-model: need two Claude sessions')
    return
  }
  const [rowA, rowB] = rowKeys
  const keyA = rowA.replace(/^agent:/, '')
  const keyB = rowB.replace(/^agent:/, '')
  const openRow = async rowKey => {
    await page.locator(`[data-row-key="${rowKey}"]`).first().click()
    await page.waitForTimeout(1200)
  }
  const trigger = page.locator('button[aria-label="模型"], button[aria-label="Model"]').first()
  const chip = async () => ((await trigger.locator('[class*="chipLabel"]').textContent()) ?? '').split('·')[0].trim()
  const closeMenus = async () => {
    await page.keyboard.press('Escape')
    await page.waitForTimeout(200)
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  // The root menu holds the model and effort panes; the model pane then lists the
  // CLI default followed by every model the CLI offers.
  const openModels = async () => {
    await trigger.click()
    await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
    const items = page.locator('[role="menu"] [role="menuitem"]')
    await items.first().click()
    await page.waitForFunction(() => document.querySelectorAll('[role="menu"] [role="menuitem"]').length > 2, null, { timeout: 30_000 })
    await page.waitForTimeout(400)
    return items
  }
  const offered = async () => {
    const items = await openModels()
    const labels = (await items.allTextContents()).slice(2).map(text => text.trim())
    await closeMenus()
    return labels
  }
  const choose = async label => {
    const items = await openModels()
    const labels = (await items.allTextContents()).slice(2).map(text => text.trim())
    const index = labels.indexOf(label)
    if (index === -1) {
      await closeMenus()
      throw new Error(`model "${label}" is not offered: ${JSON.stringify(labels)}`)
    }
    await items.nth(index + 2).click()
    await page.waitForTimeout(600)
  }

  const beforeA = record(keyA)
  const beforeB = record(keyB)
  await openRow(rowA)
  const original = await chip()
  const labels = await offered()
  const other = labels.slice(1).find(label => label !== original)
  if (other === undefined) {
    console.log(`skip session-model: the CLI offers no second model (${JSON.stringify(labels)})`)
    return
  }

  await choose(other)
  if ((await chip()) !== other) throw new Error(`session A did not take the pick: ${await chip()}`)
  if (typeof record(keyA)?.model !== 'string' || record(keyA).model === '') throw new Error(`the pick did not reach the host store: ${JSON.stringify(record(keyA))}`)
  if (!same(record(keyB), beforeB)) throw new Error(`session B's stored choice moved: ${JSON.stringify(beforeB)} -> ${JSON.stringify(record(keyB))}`)

  await openRow(rowB)
  const bChip = await chip()
  if (bChip === other) throw new Error(`session B inherited session A's model: ${bChip}`)
  const keysBeforeBlank = Object.keys(state().settings?.sessions ?? {})
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(1500)
  if (Object.keys(state().settings?.sessions ?? {}).join() !== keysBeforeBlank.join()) throw new Error('the blank view persisted a choice it has no session for')
  if (beforeB === undefined && (await chip()) !== bChip) throw new Error(`the blank view did not start from the provider default: ${await chip()} vs ${bChip}`)

  await openRow(rowA)
  if ((await chip()) !== other) throw new Error(`session A lost its model across a switch: ${await chip()}`)
  await shot('ui-04j-session-model')

  // Put the test home's choice back and let the host re-seed the view from it.
  const now = state()
  now.settings ??= {}
  now.settings.sessions ??= {}
  if (beforeA === undefined) delete now.settings.sessions[keyA]
  else now.settings.sessions[keyA] = beforeA
  writeFileSync(stateFile, `${JSON.stringify(now, null, 2)}\n`)
  await openRow(rowA)
  if ((await chip()) !== original) throw new Error(`restoring session A did not bring its model back: ${await chip()} vs ${original}`)
  if (!same(record(keyA), beforeA)) throw new Error(`session A's stored choice was not restored: ${JSON.stringify(beforeA)} -> ${JSON.stringify(record(keyA))}`)
})

await step('workspace-new-session', async () => {
  const row = page.locator('[class*="dag-projectRow"]').filter({ has: page.locator('button[aria-label*="新建会话"], button[aria-label*="New session in"]') }).first()
  const label = (await row.locator('[class*="dag-title"]').textContent()).trim()
  await row.hover()
  await page.waitForTimeout(300)
  await shot('ui-04d-workspace-hover')
  await row.locator('button[aria-label*="新建会话"], button[aria-label*="New session in"]').click()
  await page.waitForTimeout(600)
  const chip = (await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').textContent()).trim()
  if (chip !== label) throw new Error(`workspace + did not preset the directory: ${chip} vs ${label}`)
  await shot('ui-04e-workspace-new')
})

await step('workspace-rename', async () => {
  const titles = () => page.locator('[data-slot="sidebar.workspaces"] [class*="dag-projectRow"] [class*="dag-title"]').allTextContents()
  const rows = page.locator('[data-slot="sidebar.workspaces"] [class*="dag-projectRow"]')
  const chip = page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]')
  const original = (await chip.textContent()).trim()
  const stateFile = join(out, 'home', 'agent-cli', 'state.json')
  const renamed = `Renamed ${original}`
  // Rename the workspace the new-session composer already selected, so the picker chip updates too.
  let row = rows.filter({ hasText: original }).first()
  await row.hover()
  await page.waitForTimeout(200)
  await row.locator('button[aria-haspopup="menu"]').click()
  await page.getByText(/^(重命名|Rename)$/).first().click()
  const input = page.locator('input[aria-label="工作区名称"], input[aria-label="Workspace name"]')
  await input.waitFor({ timeout: 5000 })
  const confirm = page.getByRole('button', { name: /^(重命名|Rename)$/ }).last()
  if (!(await confirm.isDisabled())) throw new Error('workspace rename confirm should be disabled for the current name')
  const duplicate = (await titles()).map(text => text.trim()).find(text => text !== '' && text !== original)
  if (duplicate !== undefined) {
    await input.fill(duplicate)
    const alert = page.locator('[role="dialog"] [role="alert"]')
    await alert.waitFor({ timeout: 5000 })
    if (!/已存在|already exists/.test(await alert.textContent() ?? '')) throw new Error('duplicate workspace name did not show a conflict message')
    if (!(await confirm.isDisabled())) throw new Error('workspace rename confirm should be disabled for a duplicate name')
  }
  await input.fill(renamed)
  await confirm.click()
  await page.waitForFunction(name => [...document.querySelectorAll('[data-slot="sidebar.workspaces"] [class*="dag-projectRow"] [class*="dag-title"]')].some(el => el.textContent.trim() === name), renamed, { timeout: 5000 })
  const stored = JSON.parse(readFileSync(stateFile, 'utf8')).workspaceNames?.claude ?? {}
  const renamedPath = Object.entries(stored).find(([, name]) => name === renamed)?.[0]
  if (renamedPath === undefined) throw new Error(`workspace name did not reach the host store: ${JSON.stringify(stored)}`)
  await page.waitForFunction(name => document.querySelector('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]')?.textContent.trim() === name, renamed, { timeout: 5000 })
  await shot('ui-04e-workspace-renamed')
  // Put the directory's previous title back so later probes see the original labels.
  row = rows.filter({ hasText: renamed }).first()
  await row.hover()
  await page.waitForTimeout(200)
  await row.locator('button[aria-haspopup="menu"]').click()
  await page.getByText(/^(重命名|Rename)$/).first().click()
  await input.waitFor({ timeout: 5000 })
  await input.fill(original)
  await confirm.click()
  await page.waitForFunction(name => [...document.querySelectorAll('[data-slot="sidebar.workspaces"] [class*="dag-projectRow"] [class*="dag-title"]')].some(el => el.textContent.trim() === name), original, { timeout: 5000 })
  const restored = JSON.parse(readFileSync(stateFile, 'utf8')).workspaceNames?.claude ?? {}
  if (restored[renamedPath] !== original) throw new Error(`renaming back did not persist: ${JSON.stringify(restored)}`)
})

await step('workspace-menu', async () => {
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
  await page.locator('[role="menu"] input, input[placeholder="搜索工作区"], input[placeholder="Search workspaces"]').first().waitFor({ timeout: 5000 })
  const text = await page.locator('[role="menu"]').textContent()
  if (!/添加工作区…|Add workspace…/.test(text ?? '')) throw new Error('the add-workspace entry is missing from the picker')
  await shot('ui-04g-workspace-menu')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
})

const ensureLoaded = async () => {
  if (page.url() !== 'about:blank') return
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await switcher().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(1500)
  for (let i = 0; i < 3; i++) {
    if (await page.locator('[role="dialog"]').count() === 0) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(400)
  }
}
const ensureConversation = async () => {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await switcher().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(1200)
  for (let i = 0; i < 3; i++) {
    if (await page.locator('[role="dialog"]').count() === 0) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  await pickWorkspace('Claude 工作区|Claude workspace')
  await page.locator('[data-row-key^="agent:claude:"]').first().waitFor({ timeout: 30_000 })
  await page.locator('[data-row-key^="agent:claude:"]').first().click()
  await page.locator('[class*="dag-transcript"]').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(800)
}
const ourSidebar = () => page.locator('[data-dag-sidebar-right]')
const sidebarOpen = () => page.locator('[data-dag-sidebar-right][data-sidebar-right-open]')
const expandSidebar = async () => {
  if (await sidebarOpen().count() === 0) {
    await page.locator('[data-dag-sidebar-expand]').click()
    await sidebarOpen().waitFor({ timeout: 5000 })
  }
  if (await page.locator('[data-dag-sidebar-right][data-sidebar-right-panel="fullscreen"]').count() > 0) {
    await ourSidebar().locator('[data-sidebar-right-mode]').click()
    await page.locator('[data-dag-sidebar-right][data-sidebar-right-panel="push"]').waitFor({ timeout: 5000 })
  }
  await page.waitForTimeout(350)
}
const collapseSidebar = async () => {
  if (await sidebarOpen().count() > 0) {
    await ourSidebar().locator('[data-sidebar-right-toggle]').click()
    await page.waitForFunction(() => document.querySelector('[data-dag-sidebar-right][data-sidebar-right-open]') === null, null, { timeout: 5000 })
  }
}
const sidebarGeo = () => page.evaluate(() => {
  const panel = document.querySelector('[data-dag-sidebar-right]')
  const frame = panel?.closest('[class*="dag-page"]')
  if (panel === null || frame == null) return null
  const conv = frame.querySelector('[class*="dag-conversation"]')
  const p = panel.getBoundingClientRect()
  const f = frame.getBoundingClientRect()
  const c = conv?.getBoundingClientRect()
  return { pw: Math.round(p.width), pr: Math.round(p.right), fr: Math.round(f.right), fw: Math.round(f.width), cw: c ? Math.round(c.width) : null, pt: Math.round(p.top), ph: Math.round(p.height), fh: Math.round(f.height), mode: panel.getAttribute('data-sidebar-right-panel') }
})

const palette = page.locator('[role="listbox"]')
const paletteRows = palette.locator('[role="option"]')
const openPalette = async () => {
  const area = page.locator('[class*="dag-textarea"]')
  await area.click()
  await area.fill('')
  await page.keyboard.type('/')
  await palette.waitFor({ timeout: 5000 })
}

await step('palette-open-slash', async () => {
  await openPalette()
  if (await paletteRows.count() < 4) throw new Error(`new-session palette is missing commands: ${await paletteRows.count()}`)
  const text = await palette.textContent()
  if (!/添加|Add/.test(text ?? '') || !/指令|Commands/.test(text ?? '')) throw new Error('new-session palette sections wrong')
  if (await paletteRows.first().getAttribute('aria-selected') !== 'true') throw new Error('first palette row not highlighted')
  const geo = await page.evaluate(() => {
    const list = document.querySelector('[role="listbox"]').closest('[data-trigger-menu]')
    const card = document.querySelector('[data-composer-card]')
    const l = list.getBoundingClientRect()
    const c = card.getBoundingClientRect()
    const s = getComputedStyle(list)
    const blur = [list, ...list.querySelectorAll('*')].map(el => getComputedStyle(el).backdropFilter).find(v => v !== 'none') ?? 'none'
    return { dl: Math.round(l.left - c.left), dr: Math.round(l.right - c.right), gap: Math.round(c.top - l.bottom), h: Math.round(l.height), radius: s.borderRadius, blur }
  })
  if (Math.abs(geo.dl) > 1 || Math.abs(geo.dr) > 1 || geo.gap !== 4 || geo.h > 400 || geo.radius !== '16px' || !/blur\(40px\)/.test(geo.blur)) throw new Error(`palette geometry wrong: ${JSON.stringify(geo)}`)
  await shot('ui-04i-palette')
})

await step('palette-filter', async () => {
  await page.keyboard.type('fil')
  if (await paletteRows.count() !== 1) throw new Error('filter fil should keep file')
  await page.keyboard.type('zzz')
  await page.waitForFunction(() => document.querySelector('[role="listbox"]') === null, null, { timeout: 5000 })
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await page.keyboard.press('Backspace')
  await palette.waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('[role="listbox"]') === null, null, { timeout: 5000 })
  await page.locator('[class*="dag-textarea"]').click()
  await page.waitForTimeout(300)
  if (await palette.count() !== 0) throw new Error('Escape dismissal did not stick on caret move')
  // dsh clears the dismissal once the draft carries no trigger, so a fresh '/' opens again.
  await page.locator('[class*="dag-textarea"]').fill('')
  await page.keyboard.type('/')
  await palette.waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('[role="listbox"]') === null, null, { timeout: 5000 })
  await page.keyboard.type('f')
  await palette.waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.locator('[class*="dag-textarea"]').fill('')
})

await step('palette-plus', async () => {
  const plus = page.locator('button[aria-label="添加文件或调用指令"], button[aria-label="Add files or run a command"]')
  await plus.click()
  await palette.waitFor({ timeout: 5000 })
  if (await plus.getAttribute('aria-expanded') !== 'true') throw new Error('launcher aria-expanded not set')
  await page.locator('[class*="dag-header"], header').first().click()
  await page.waitForFunction(() => document.querySelector('[role="listbox"]') === null, null, { timeout: 5000 })
  await plus.click()
  await palette.waitFor({ timeout: 5000 })
  await page.keyboard.type('/')
  await palette.waitFor({ timeout: 5000 })
  if (await paletteRows.count() < 4) throw new Error('typing a trigger into a launcher-opened palette closed it')
  await plus.click()
  await page.waitForFunction(() => document.querySelector('[role="listbox"]') === null, null, { timeout: 5000 })
  await page.locator('[class*="dag-textarea"]').fill('')
})

await step('palette-file', async () => {
  writeFileSync(join(out, 'probe-image.png'), solidPng(160, 120, [220, 40, 40]))
  const plus = page.locator('button[aria-label="添加文件或调用指令"], button[aria-label="Add files or run a command"]')
  await plus.click()
  await palette.waitFor({ timeout: 5000 })
  const chooser = page.waitForEvent('filechooser')
  await paletteRows.first().click()
  ;(await chooser).setFiles(join(out, 'probe-image.png'))
  await page.locator('[class*="dag-imageItem"][data-status="ready"]').waitFor({ timeout: 15000 })
  if (await page.evaluate(() => document.activeElement?.className.includes('dag-textarea')) !== true) throw new Error('focus did not return to the textarea after picking a file')
  await page.locator('[class*="dag-imageItem"] button[aria-label*="移除"], [class*="dag-imageItem"] button[aria-label*="Remove"]').click()
})

await step('rename-dialog', async () => {
  const row = page.locator('[data-row-key^="agent:claude:"]').first()
  await row.hover()
  await row.locator('button[aria-haspopup="menu"]').click()
  await page.getByText(/^(重命名|Rename)$/).first().click()
  const input = page.locator('input[aria-label="会话名称"], input[aria-label="Session name"]')
  await input.waitFor({ timeout: 5000 })
  await page.waitForTimeout(400)
  const fit = await page.evaluate(() => {
    const field = document.querySelector('input[aria-label="会话名称"], input[aria-label="Session name"]')
    const dialog = field.closest('[role="dialog"]') ?? field.closest('[class*="modal"], [class*="Modal"]') ?? field.parentElement.parentElement
    const a = field.getBoundingClientRect()
    const b = dialog.getBoundingClientRect()
    return { inside: a.left >= b.left && a.right <= b.right + 1, field: Math.round(a.width), dialog: Math.round(b.width) }
  })
  if (!fit.inside) throw new Error(`rename input overflows the dialog: ${JSON.stringify(fit)}`)
  const confirm = page.getByRole('button', { name: /^(重命名|Rename)$/ }).last()
  if (await confirm.isDisabled()) throw new Error('confirm should be enabled with the current title prefilled')
  await input.fill('')
  if (!(await confirm.isDisabled())) throw new Error('confirm should be disabled for an empty title')
  await shot('ui-04h-rename')
  await page.getByRole('button', { name: /^(取消|Cancel)$/ }).click()
  await page.waitForTimeout(300)
})

await step('workspace-pin', async () => {
  const dir = join(root, 'tmp', 'workspace-pin')
  mkdirSync(dir, { recursive: true })
  // The header + opens the OS folder chooser, which a headless run cannot
  // drive; seed the pin through the plugin store and let the list refresh
  // render it, then remove it through the row menu (host round-trip).
  const stateFile = join(out, 'home', 'agent-cli', 'state.json')
  mkdirSync(join(out, 'home', 'agent-cli'), { recursive: true })
  const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { settings: { providers: {} }, sessions: {}, workspaces: {} }
  state.workspaces ??= {}
  state.workspaces.claude = [...(state.workspaces.claude ?? []).filter(w => w.path !== dir), { path: dir, addedAt: Date.now() }]
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`)
  const pinned = page.locator('[class*="dag-projectRow"]').filter({ hasText: 'workspace-pin' })
  await pinned.waitFor({ timeout: 20_000 })
  await pinned.hover()
  await page.waitForTimeout(300)
  await shot('ui-04f-workspace-pinned')
  await pinned.locator('button[aria-haspopup="menu"]').click()
  await page.getByText(/^(移除工作区|Remove workspace)$/).first().click()
  await page.waitForTimeout(800)
  if (await page.locator('[class*="dag-projectRow"]').filter({ hasText: 'workspace-pin' }).count() !== 0) throw new Error('pinned workspace was not removed')
  const after = JSON.parse(readFileSync(stateFile, 'utf8'))
  if ((after.workspaces?.claude ?? []).some(w => w.path === dir)) throw new Error('remove did not reach the host store')
})

await step('workspace-reorder', async () => {
  const titles = () => page.locator('[data-slot="sidebar.workspaces"] [class*="dag-projectRow"] [class*="dag-title"]').allTextContents()
  const before = (await titles()).map(text => text.trim())
  if (before.length < 2) throw new Error(`need two workspaces to reorder, saw ${before.length}`)
  const stateFile = join(out, 'home', 'agent-cli', 'state.json')
  const rows = page.locator('[data-slot="sidebar.workspaces"] [class*="dag-projectRow"]')
  const source = await rows.nth(1).boundingBox()
  const target = await rows.nth(0).boundingBox()
  // The browser's own drag: press the second row, move onto the top half of
  // the first group, capture the insert marker, then release.
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + 3, { steps: 12 })
  await page.waitForTimeout(300)
  const marker = await page.locator('[data-slot="sidebar.workspaces"] [class*="dag-dropBefore"]').count()
  // A capture can end the browser's drag; the release then commits the last marker all the same.
  await shot('ui-04h-workspace-drag')
  await page.mouse.up()
  await page.waitForTimeout(800)
  const after = (await titles()).map(text => text.trim())
  if (after[0] !== before[1] || after[1] !== before[0]) throw new Error(`drag did not reorder: ${JSON.stringify(before)} -> ${JSON.stringify(after)}; marker=${marker}`)
  if (marker !== 1) throw new Error(`insert marker missing during the drag (${marker})`)
  const stored = JSON.parse(readFileSync(stateFile, 'utf8')).workspaceOrder?.claude ?? []
  if (stored.length !== before.length || basename(stored[0]) !== after[0]) throw new Error(`order did not reach the host store: ${JSON.stringify(stored)}`)
  // The list refreshes from the host on a timer; the dragged order must survive it.
  await page.waitForTimeout(5000)
  const refreshed = (await titles()).map(text => text.trim())
  if (refreshed.join('\n') !== after.join('\n')) throw new Error(`order changed on refresh: ${JSON.stringify(refreshed)}`)
  await shot('ui-04i-workspace-reordered')
  // Drag it back so the probe leaves the operator's test home as it found it.
  const back = await rows.nth(1).boundingBox()
  const home = await rows.nth(0).boundingBox()
  await page.mouse.move(back.x + back.width / 2, back.y + back.height / 2)
  await page.mouse.down()
  await page.mouse.move(home.x + home.width / 2, home.y + 3, { steps: 12 })
  await page.mouse.up()
  await page.waitForTimeout(800)
  const restored = (await titles()).map(text => text.trim())
  if (restored.join('\n') !== before.join('\n')) throw new Error(`drag back did not restore: ${JSON.stringify(restored)}`)
})

await step('workspace-pick-guard', async () => {
  const add = page.locator('[data-slot="sidebar.workspaces"] button[aria-label="新建工作区"], [data-slot="sidebar.workspaces"] button[aria-label="New workspace"]')
  await add.click()
  await page.locator('[role="dialog"]').waitFor({ timeout: 5000 })
  const busy = await add.getAttribute('aria-busy')
  const disabled = await add.isDisabled()
  if (busy !== 'true' || !disabled) throw new Error(`picker button not guarded while a pick is in flight (busy=${busy}, disabled=${disabled})`)
  await page.evaluate(() => { const b = document.querySelector('[data-slot="sidebar.workspaces"] button[aria-label="新建工作区"], [data-slot="sidebar.workspaces"] button[aria-label="New workspace"]'); b.click(); b.click() })
  await page.waitForTimeout(400)
  if (await page.locator('[role="dialog"]').count() !== 1) throw new Error('more than one picker dialog opened')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelectorAll('[role="dialog"]').length === 0, null, { timeout: 5000 })
  if (await add.getAttribute('aria-busy') !== 'false') throw new Error('picker button stayed busy after the flow was dismissed')
})

if (!skipTurns) await step('new-session-turn', async () => {
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await shot('ui-04c-new-session')
  await page.locator('[class*="dag-textarea"]').fill('Reply with exactly: OK')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 30_000 })
  const status = await page.evaluate(() => {
    const el = document.querySelector('[class*="dag-statusLive"]')
    const row = el.closest('[class*="statusRow"]')
    const line = getComputedStyle(row, '::before')
    const text = document.querySelector('[class*="dag-transcript"]').firstElementChild.getBoundingClientRect()
    const mine = el.getBoundingClientRect()
    return { color: getComputedStyle(el).color, divider: line.height, dividerLeft: Math.round(row.getBoundingClientRect().left + parseFloat(line.left)), textLeft: Math.round(text.left), statusLeft: Math.round(mine.left), height: Math.round(mine.height), text: el.textContent }
  })
  if (status.color !== 'rgb(217, 119, 87)' || status.divider === '0px' || !/用时|elapsed/.test(status.text)) throw new Error(`live status wrong: ${JSON.stringify(status)}`)
  if (Math.abs(status.dividerLeft - status.textLeft) > 1 || Math.abs(status.statusLeft - status.textLeft) > 1 || status.height !== 28) throw new Error(`status not on the transcript axis: ${JSON.stringify(status)}`)
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'OK' }).first().waitFor({ timeout: 90_000 })
  await page.locator('[data-usage]').filter({ hasText: /轮|turns/ }).waitFor({ timeout: 15_000 })
  if (await page.locator('[data-usage] svg').count() === 0) throw new Error('context meter ring missing from the composer footer')
  await page.waitForTimeout(1500)
  await shot('ui-05-turn-done')
})

if (!skipTurns) await step('resume-turn', async () => {
  await page.locator('[class*="dag-textarea"]').fill('What did you just reply? Answer in one word.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.waitForFunction(() => document.querySelectorAll('[class*="dag-assistantRow"]').length >= 2, null, { timeout: 90_000 })
  await page.waitForTimeout(2500)
  const axis = await page.evaluate(() => {
    const row = document.querySelector('[class*="dag-assistantRow"]').getBoundingClientRect()
    const card = document.querySelector('[class*="dag-box-Composer"]').getBoundingClientRect()
    return { row: Math.round(row.width), card: Math.round(card.width), dl: Math.round(card.left - row.left), dr: Math.round(row.right - card.right) }
  })
  if (Math.abs(axis.card - axis.row - 32) > 1 || Math.abs(axis.dl + 16) > 1 || Math.abs(axis.dr + 16) > 1) throw new Error(`composer not 32px wider than the transcript column: ${JSON.stringify(axis)}`)
  await shot('ui-06-resumed')
})

if (!skipTurns) await step('palette-commands-claude', async () => {
  // A fresh tiny session: compaction and goal verification are model calls, slow on a long context.
  await ensureLoaded()
  await pickWorkspace('Claude 工作区|Claude workspace')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await page.locator('[class*="dag-textarea"]').fill('Reply with exactly OK')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'OK' }).first().waitFor({ timeout: 90_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await openPalette()
  if (await paletteRows.count() < 4) throw new Error(`claude session palette is missing commands: ${await paletteRows.count()}`)
  if (!/指令|Commands/.test((await palette.textContent()) ?? '')) throw new Error('commands section missing with a session')
  await page.keyboard.type('comp')
  await paletteRows.first().click()
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 30_000 })
  await page.locator('[class*="dag-compactRow"]').waitFor({ timeout: 240_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await shot('ui-06p-claude-compact')
  await openPalette()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  const claim = await page.locator('[class*="dag-textarea"]').inputValue()
  if (claim !== '/目标 ' && claim !== '/goal ') throw new Error(`goal claim prefix wrong: ${JSON.stringify(claim)}`)
  await page.keyboard.type('Write a 120-word story about a lighthouse, then reply with exactly GOAL_OK')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-userRow"]').filter({ hasText: '/goal' }).first().waitFor({ timeout: 15_000 })
  const goalBar = page.locator('[data-goal-bar]')
  await goalBar.waitFor({ timeout: 60_000 })
  const goalText = (await goalBar.textContent()) ?? ''
  if (!/进行中的目标|Ongoing Goal/.test(goalText) || !goalText.includes('GOAL_OK')) throw new Error(`goal bar does not show the live goal: ${JSON.stringify(goalText.slice(0, 120))}`)
  await shot('ui-06q-goal-live')
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'GOAL_OK' }).first().waitFor({ timeout: 180_000 })
  // The goal loop verifies its stop condition after the reply; the result frame can lag the text.
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 180_000 })
  await page.locator('[class*="dag-textarea"]').fill('/目标 clear')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: /No goal set|Goal cleared/ }).first().waitFor({ timeout: 60_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 180_000 })
  await page.waitForFunction(() => document.querySelector('[data-goal-bar]') === null, null, { timeout: 15_000 })
  const claudeTitle = `claude-probe-${Date.now().toString(36)}`
  await page.locator('[class*="dag-textarea"]').fill(`/rename ${claudeTitle}`)
  await page.locator('button[aria-label="Send"]:not([disabled]), button[aria-label="发送"]:not([disabled])').first().waitFor({ timeout: 10_000 })
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: `Session renamed to: ${claudeTitle}` }).first().waitFor({ timeout: 60_000 })
  await page.waitForFunction(name => document.querySelector(`header [title="${name}"]`) !== null, claudeTitle, { timeout: 20_000 })
  await page.locator('[class*="dag-textarea"]').fill('/status')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: /isn't available|not available/ }).first().waitFor({ timeout: 60_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 30_000 })
  await shot('ui-06q-claude-goal')
})

if (!skipTurns) await step('draft-retention', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const rowKey = await page.locator('[data-row-key^="agent:claude:"][aria-selected="true"]').getAttribute('data-row-key')
  const draftKey = `claude:${rowKey.replace('agent:claude:', '')}`
  await area.fill('draft retention probe')
  const stored = await page.evaluate(k => localStorage.getItem(`dsh.agents.draft.v1.${k}`), draftKey)
  if (stored !== 'draft retention probe') throw new Error(`draft not persisted: ${stored}`)
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  if ((await area.inputValue()) !== '') throw new Error('new session should not inherit the other draft')
  await page.evaluate(k => { document.querySelector(`[data-row-key="${k}"]`).click() }, rowKey)
  await page.waitForTimeout(800)
  if ((await area.inputValue()) !== 'draft retention probe') throw new Error('draft not restored on return')
  await shot('ui-06b-draft-restored')
  await area.fill('')
})

if (!skipTurns) await step('steer-turn', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  await area.fill('Think carefully and write a 150-word story about a lighthouse. End your reply with exactly FIRST.')
  await send.click()
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 30_000 })
  await page.locator('button[aria-label="Stop"], button[aria-label="停止"]').waitFor({ timeout: 5000 })
  await page.waitForTimeout(2500)
  await area.fill('Now reply with exactly SECOND.')
  await send.waitFor({ timeout: 5000 })
  const usersBefore = await page.locator('[class*="dag-userRow"]').count()
  await area.press('Enter')
  await page.waitForFunction(n => document.querySelectorAll('[class*="dag-userRow"]').length > n, usersBefore, { timeout: 15_000 })
  if (await page.locator('[class*="dag-statusLive"]').count() === 0) throw new Error('steering ended the running turn')
  await shot('ui-05b-steering')
  // The story turn may tool-call (slash-command exploration); approve so the steer can land.
  const allow = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  const steerUntil = Date.now() + 180_000
  let steered = false
  while (Date.now() < steerUntil) {
    if (await allow.count().catch(() => 0)) await allow.last().click().catch(() => {})
    if (await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'SECOND' }).count()) { steered = true; break }
    await page.waitForTimeout(1000)
  }
  if (!steered) throw new Error('steered reply never arrived')
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await page.waitForTimeout(1000)
  await shot('ui-05c-steered')
})

if (!skipTurns) await step('approval-turn', async () => {
  await page.locator('button[aria-label="模式"], button[aria-label="Mode"]').click()
  await page.waitForTimeout(300)
  await page.getByText(/^(每次询问|Ask every time)$/).first().click()
  await page.waitForTimeout(300)
  await page.locator('[class*="dag-textarea"]').fill('Use the Bash tool to run `touch ui-probe.txt` in the current directory, then reply done.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-approval"]').first().waitFor({ timeout: 90_000 })
  await page.waitForTimeout(400)
  const allowStyle = await page.evaluate(() => {
    const card = document.querySelector('[class*="dag-approval"]')
    const button = [...card.querySelectorAll('button')].find(b => /^(允许|Allow)$/.test(b.textContent.trim()))
    const s = getComputedStyle(button)
    return { color: s.color, bg: s.backgroundColor }
  })
  if (allowStyle.color === allowStyle.bg) throw new Error(`allow button text equals its background: ${JSON.stringify(allowStyle)}`)
  await shot('ui-06b-approval')
  await page.getByRole('button', { name: /^(Allow|允许)$/ }).first().click()
  await page.locator('[class*="dag-toolRow"]').first().waitFor({ timeout: 90_000 })
  await page.waitForFunction(() => {
    const el = document.querySelector('[class*="dag-status"]')
    return document.querySelectorAll('[class*="dag-assistantRow"]').length >= 3 && (el === null || el.textContent.trim() === '')
  }, null, { timeout: 90_000 })
  await page.waitForTimeout(1500)
  await shot('ui-06c-tool-done')
})

if (!skipTurns) await step('question-dialog', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  await area.fill('Use the AskUserQuestion tool once to ask two questions: a single-select "Which color?" with options Red and Blue, and a multi-select "Which fruits?" with options Apple, Banana and Cherry. After I answer, reply with my choices.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  const card = page.locator('[class*="dag-question"][role="alertdialog"]').first()
  await card.waitFor({ timeout: 90_000 })
  const blocks = card.locator('[class*="questionBlock"]')
  const n = await blocks.count()
  if (n < 1) throw new Error('question card rendered no questions')
  for (let i = 0; i < n; i++) {
    const opts = blocks.nth(i).locator('[class*="questionOption"]')
    const multi = (await blocks.nth(i).locator('[class*="questionCheckbox"]').count()) > 0
    await opts.nth(0).click()
    if (multi && (await opts.count()) > 1) await opts.nth(1).click()
  }
  await shot('ui-06g-question')
  await card.getByRole('button', { name: /^(提交|Submit)$/ }).click()
  await page.waitForFunction(() => document.querySelector('[class*="dag-question"][role="alertdialog"]') === null, null, { timeout: 30_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await shot('ui-06h-question-answered')
})

if (!skipTurns) await step('tool-image-preview', async () => {
  writeFileSync(join(out, 'probe-image.png'), solidPng(160, 120, [220, 40, 40]))
  const area = page.locator('[class*="dag-textarea"]')
  await area.fill('Use the Read tool to read the image file at ../probe-image.png, then reply with its color in one word.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  const pending = page.locator('[class*="dag-approval"][role="alertdialog"]').first()
  await pending.waitFor({ timeout: 90_000 })
  for (let i = 0; i < 3 && (await page.locator('[class*="dag-approval"][role="alertdialog"]').count()) > 0; i++) {
    await page.locator('[class*="dag-approval"][role="alertdialog"]').last().getByRole('button', { name: /^(Allow|允许)$/ }).click()
    await page.waitForTimeout(800)
  }
  const thumb = page.locator('[class*="dag-disclosure"] button[aria-label="查看原图"], [class*="dag-disclosure"] button[aria-label="View original"]').first()
  await thumb.waitFor({ timeout: 90_000 })
  await page.waitForFunction(() => { const img = document.querySelector('[class*="dag-disclosure"] [class*="imageFrame"] img'); return img !== null && img.complete && img.naturalWidth > 0 }, null, { timeout: 30_000 })
  await shot('ui-06d-tool-image')
  await thumb.click()
  await page.locator('[role="dialog"][aria-label="原图预览"], [role="dialog"][aria-label="Original image preview"]').waitFor({ timeout: 5000 })
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
})

if (!skipTurns) await step('steer-mid-tool', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  await area.fill('Use the Bash tool to run `touch ui-probe-steer.txt && sleep 8 && echo first`, then reply with exactly FIRST.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  const pending = page.locator('[class*="dag-approval"][role="alertdialog"]').first()
  await pending.waitFor({ timeout: 90_000 })
  await pending.getByRole('button', { name: /^(Allow|允许)$/ }).click()
  await page.waitForTimeout(1500)
  await area.fill('After the command finishes, also reply with exactly SECOND.')
  await area.press('Enter')
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'SECOND' }).first().waitFor({ timeout: 120_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null && document.querySelector('[class*="dag-statusError"]') === null, null, { timeout: 60_000 })
  await page.waitForTimeout(1000)
  await shot('ui-06c-steer-tool')
})

if (!skipTurns) await step('offline-recovery', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  await area.fill('Think carefully and write a 150-word story about a lighthouse. End your reply with exactly OFFLINEOK.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 30_000 })
  await page.context().setOffline(true)
  await page.waitForTimeout(2500)
  await page.context().setOffline(false)
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'OFFLINEOK' }).first().waitFor({ timeout: 180_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  if (await page.locator('[class*="dag-statusError"]').count() !== 0) throw new Error('offline gap surfaced a turn error instead of recovering')
  await shot('ui-06e-offline-recovered')
})

if (!skipTurns) await step('image-paste', async () => {
  const png = solidPng(160, 120, [220, 40, 40]).toString('base64')
  writeFileSync(join(out, 'probe-image.png'), Buffer.from(png, 'base64'))
  const paste = (name, type, b64) => page.evaluate(({ name, type, b64 }) => {
    const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
    const transfer = new DataTransfer()
    transfer.items.add(new File([bytes], name, { type }))
    const area = document.querySelector('[class*="dag-textarea"]')
    area.focus()
    area.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
  }, { name, type, b64 })
  const items = page.locator('[class*="dag-imageItem"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  expectUploadFailure = true
  await page.route('**/api/agent-cli.upload**', route => route.abort())
  await paste('probe.png', 'image/png', png)
  await page.locator('[class*="dag-imageItem"][data-status="error"]').waitFor({ timeout: 15_000 })
  if (!(await send.isDisabled())) throw new Error('send stayed enabled while an upload had failed')
  await shot('ui-06d-image-upload-error')
  await page.unroute('**/api/agent-cli.upload**')
  // Rest the pointer off the sidebar so its hover card closes instead of covering the thumbnail rail.
  await page.mouse.move(720, 200)
  await page.waitForTimeout(400)
  await items.first().locator('button[aria-label="上传失败，点击重试"], button[aria-label="Upload failed; click to retry"]').click()
  await page.locator('[class*="dag-imageItem"][data-status="ready"]').waitFor({ timeout: 15_000 })
  expectUploadFailure = false
  await paste('notes.txt', 'text/plain', Buffer.from('hello').toString('base64'))
  await page.waitForTimeout(300)
  if (await items.count() !== 1) throw new Error('an unsupported paste entered the rail')
  const hint = await page.locator('[class*="dag-hintError"]').textContent()
  if (!/仅支持|Only PNG/.test(hint ?? '')) throw new Error(`no unsupported-type notice: ${hint}`)
  await paste('second.png', 'image/png', png)
  await page.waitForFunction(() => document.querySelectorAll('[class*="dag-imageItem"][data-status="ready"]').length === 2, null, { timeout: 15_000 })
  await items.nth(1).hover()
  await items.nth(1).locator('button[aria-label^="移除图片"], button[aria-label^="Remove image"]').click()
  await page.waitForTimeout(200)
  if (await items.count() !== 1) throw new Error('remove did not drop the thumbnail')
  await shot('ui-06e-image-pasted')
  await items.first().locator('button[aria-label="查看原图"], button[aria-label="View original"]').click()
  await page.locator('[role="dialog"][aria-label="原图预览"], [role="dialog"][aria-label="Original image preview"]').waitFor({ timeout: 5000 })
  await shot('ui-06f-image-lightbox')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  await page.locator('[class*="dag-textarea"]').fill('What color is this image? Answer with one word.')
  await send.click()
  await page.locator('[class*="dag-userImages"] img').first().waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => { const img = document.querySelector('[class*="dag-userImages"] img'); return img !== null && img.complete && img.naturalWidth > 0 }, null, { timeout: 15_000 })
  const fit = await page.evaluate(() => { const r = document.querySelector('[class*="dag-userImages"] button').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) } })
  if (fit.w > 240 || fit.h > 240 || fit.w < 100) throw new Error(`lone image not bounded to 240px: ${JSON.stringify(fit)}`)
  if (await items.count() !== 0) throw new Error('composer kept its thumbnails after a successful send')
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: /red/i }).first().waitFor({ timeout: 90_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await page.waitForTimeout(1500)
  await shot('ui-06g-image-turn')
  const current = await page.locator('[data-row-key^="agent:claude:"][aria-selected="true"]').getAttribute('data-row-key')
  await page.evaluate(key => { document.querySelector(`[data-row-key="${key}"]`).click() }, current)
  await page.waitForFunction(() => /1 张图片|1 images/.test(document.querySelector('[class*="dag-transcript"]')?.textContent ?? ''), null, { timeout: 30_000 })
  await shot('ui-06h-image-history')
})

if (!skipTurns) await step('background-dot', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const rowKey = await page.locator('[data-row-key^="agent:claude:"][aria-selected="true"]').getAttribute('data-row-key')
  await area.fill('Use the Bash tool to run `touch ui-probe-dot.txt`, then reply done.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-approval"][role="alertdialog"]').first().waitFor({ timeout: 90_000 })
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(2500)
  const row = page.locator(`[data-row-key="${rowKey}"]`)
  const label = await row.locator('[class*="time"]').first().textContent()
  if (!/等待批准|Approval/.test(label ?? '')) throw new Error(`backgrounded awaiting session lost its status: ${label}`)
  const dot = await row.evaluate(el => el.querySelector('[class*="slot"]').children.length)
  if (dot === 0) throw new Error('no status dot on the backgrounded session')
  await shot('ui-06f-background-dot')
  await page.evaluate(k => { document.querySelector(`[data-row-key="${k}"]`).click() }, rowKey)
  await page.locator('[class*="dag-approval"][role="alertdialog"]').first().waitFor({ timeout: 30_000 })
  await page.getByRole('button', { name: /^(Allow|允许)$/ }).first().click()
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
})

if (!skipTurns) await step('background-task', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  const panel = page.locator('[data-tasks-panel]')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await area.fill('Use the Bash tool with run_in_background: true to run `sleep 12; echo BG_DONE | tee ui-bg.txt` (description "ui bg probe"). Then reply exactly STARTED. Do not wait for the task.')
  await send.click()
  const allowButtons = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  await allowButtons.last().waitFor({ timeout: 90_000 })
  for (let i = 0; i < 12 && await allowButtons.count() > 0; i++) {
    await allowButtons.last().click().catch(() => {})
    await page.waitForTimeout(1200)
  }
  const rowKey = await page.locator('[data-row-key^="agent:claude:"][aria-selected="true"]').getAttribute('data-row-key')
  const openSettled = async () => {
    await ensurePanel()
    await panel.locator('[data-task-row]').first().waitFor({ timeout: 5000 })
  }
  await ensurePanel()
  await page.locator('[data-session-panel-toggle]').waitFor({ timeout: 5000 })
  await panel.locator('[data-task-row]').first().waitFor({ timeout: 15_000 })
  await shot('ui-06i-background-running')
  await page.waitForFunction(k => {
    const text = document.querySelector(`[data-row-key="${k}"] [class*="time"]`)?.textContent ?? ''
    return /空闲|Idle/.test(text) && !/运行中|Running/.test(text)
  }, rowKey, { timeout: 10_000 })
  await page.waitForFunction(() => document.querySelector('[data-tasks-panel] [data-task-row][data-activity-status="done"]') !== null, null, { timeout: 90_000 })
  await page.waitForFunction(() => /BG_DONE/.test(document.querySelector('[class*="dag-transcript"]')?.textContent ?? ''), null, { timeout: 15_000 })
  const replies = await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'STARTED' }).count()
  if (replies !== 1) throw new Error(`background refresh duplicated the assistant reply: ${replies} copies`)
  await openSettled()
  await panel.locator('[data-task-row] button').first().click()
  await panel.locator('[data-terminal]').waitFor({ timeout: 5000 })
  await page.waitForFunction(() => /BG_DONE/.test(document.querySelector('[data-tasks-panel]')?.textContent ?? ''), null, { timeout: 30_000 })
  if (!existsSync(join(root, 'tmp', 'smoke-claude', 'ui-bg.txt'))) throw new Error('background task did not survive the turn')
  await shot('ui-06j-background-done')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(800)
  await page.evaluate(k => { document.querySelector(`[data-row-key="${k}"]`).click() }, rowKey)
  await page.waitForFunction(() => /STARTED/.test(document.querySelector('[class*="dag-transcript"]')?.textContent ?? ''), null, { timeout: 10_000 })
  await ensurePanel()
  await panel.locator('[data-task-row][data-activity-status="done"]').first().waitFor({ timeout: 10_000 })
  await openSettled()
  await shot('ui-06k-background-history')
})

if (!skipTurns) await step('task-stop', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  const panel = page.locator('[data-tasks-panel]')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await area.fill('Use the Bash tool with run_in_background: true to run `sleep 30` (description "stop probe"). Then reply exactly STOP_STARTED. Do not wait for the task.')
  await send.click()
  const allowButtons = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  // A bare sleep may be auto-allowed, so grant approvals only if the CLI asks while waiting for the task row.
  const chip = page.locator('[data-session-panel-toggle]')
  const t0 = Date.now()
  while (Date.now() - t0 < 90_000 && await chip.count() === 0) {
    if (await allowButtons.count().catch(() => 0)) await allowButtons.last().click().catch(() => {})
    await page.waitForTimeout(1000)
  }
  await ensurePanel()
  const row = panel.locator('[data-task-row]').filter({ hasText: 'stop probe' })
  await row.first().waitFor({ timeout: 15_000 })
  await row.first().hover()
  const stop = row.first().locator('[data-stop-state]')
  await stop.waitFor({ timeout: 5000 })
  await stop.click()
  await row.first().locator('[data-stop-state="armed"]').waitFor({ timeout: 5000 })
  await shot('ui-06n-stop-armed')
  await stop.click()
  await page.waitForFunction(() => {
    const el = [...document.querySelectorAll('[data-tasks-panel] [data-task-row]')].find(r => r.textContent.includes('stop probe'))
    return el !== undefined && el.querySelector('[data-state]')?.getAttribute('data-state') !== 'ongoing'
  }, null, { timeout: 30_000 })
  await shot('ui-06o-stop-done')
})

if (!skipTurns) await step('subagent-chips', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  const chip = page.locator('[data-task-chips] [data-task-chip]')
  const agentPanel = page.locator('[class*="dag-agentPanel"]')
  const subagentRow = page.locator('[data-subagents-panel] [data-subagent-row]').filter({ hasText: /count probe files|sleep 20/ })
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  // The turn stays open on its own sleep so the subagent's Bash approval lands on a live turn instead of being denied.
  await area.fill("Use the Agent tool with subagent_type 'Explore', run_in_background: true, description 'count probe files', prompt 'Use the Bash tool to run `sleep 20`, then reply with the number of files in the current working directory.'. Then use the Bash tool yourself to run `sleep 30` (description 'keep turn open'). Then reply exactly AGENT_STARTED.")
  await send.click()
  const allowButtons = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  let sawChip = false
  const t0 = Date.now()
  while (Date.now() - t0 < 150_000) {
    if (await allowButtons.count().catch(() => 0)) await allowButtons.last().click().catch(() => {})
    if (await chip.count().catch(() => 0)) { sawChip = true; break }
    await page.waitForTimeout(1000)
  }
  if (!sawChip) throw new Error('subagent chip never shown while running')
  const chipText = await chip.first().textContent().catch(() => '')
  if (!/子代理|agents/.test(chipText)) throw new Error(`subagent chip not a compact subagent chip: ${chipText}`)
  let chipShot = false
  await chip.first().click().catch(() => {})
  if (await agentPanel.count().catch(() => 0)) {
    const detail = await agentPanel.textContent().catch(() => '')
    if (/Explore/.test(detail) && /tok|tokens|工具|tool/.test(detail)) { await shot('ui-06l-subagent-chip'); chipShot = true }
  }
  await page.keyboard.press('Escape').catch(() => {})
  if (!chipShot) throw new Error('expanded background-task panel never showed the Explore type and counters')

  await ensurePanel()
  await subagentRow.first().waitFor({ timeout: 20_000 })
  const liveStatus = await subagentRow.first().getAttribute('data-activity-status')
  if (liveStatus !== 'running') throw new Error(`subagent panel row not running while the chip is shown: ${liveStatus}`)
  await subagentRow.first().hover()
  const hover = page.locator('[data-subagent-details]').first()
  await hover.waitFor({ timeout: 5000 })
  const hoverText = await hover.textContent()
  if (!/一次性|one-shot/.test(hoverText ?? '')) throw new Error(`subagent hover card missing its mode: ${hoverText}`)
  await shot('ui-06l2-subagent-panel')
  await page.mouse.move(4, 4)

  const t1 = Date.now()
  let settled = false
  while (Date.now() - t1 < 120_000) {
    if (await allowButtons.count().catch(() => 0)) await allowButtons.last().click().catch(() => {})
    settled = await page.evaluate(() => {
      const panel = document.querySelector('[data-subagents-panel]')
      if (panel === null) return false
      return [...panel.querySelectorAll('[data-subagent-row]')].some(row => /count probe files|sleep 20/.test(row.textContent ?? '') && row.getAttribute('data-activity-status') === 'done')
    })
    if (settled) break
    await page.waitForTimeout(1000)
  }
  if (!settled) throw new Error('subagent panel row never settled as done')
  const agentTime = await subagentRow.first().locator('[data-activity-time]').textContent()
  if (agentTime === null || agentTime.trim() === '') throw new Error('settled subagent row lost its time')
  await shot('ui-06m-subagent-settled')

  await subagentRow.first().locator('button').first().click()
  await page.locator('[data-subagent-lineage-root]').waitFor({ timeout: 15_000 })
  await page.locator('[data-subagent-readonly]').waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => /sleep 20|number of files|count probe files/.test(document.querySelector('[class*="dag-transcript"]')?.textContent ?? ''), null, { timeout: 30_000 })
  const childReadOnly = await page.locator('[data-subagent-readonly]').first().textContent()
  if (!/一次性子智能体记录|One-shot subagent record/.test(childReadOnly ?? '')) throw new Error(`child composer read-only copy mismatch: ${childReadOnly}`)
  const trigger = page.locator('[data-subagent-lineage-root] [data-subagent-switcher]').first()
  await trigger.waitFor({ timeout: 5000 })
  await shot('ui-06m1-subagent-child')
  await trigger.click()
  const menu = page.locator('[data-subagent-panel]')
  await menu.waitFor({ timeout: 5000 })
  await page.locator('[data-subagent-tree-row]').first().waitFor({ timeout: 5000 })
  const currentTreeRow = page.locator('[data-subagent-tree-row][aria-current="true"]')
  await currentTreeRow.waitFor({ timeout: 5000 })
  if (await currentTreeRow.locator('[data-subagent-current]').count() !== 1) throw new Error('current subagent tree row missing its check')
  await page.keyboard.press('ArrowDown')
  if (await page.evaluate(() => document.activeElement?.getAttribute('role') !== 'treeitem')) throw new Error('ArrowDown did not focus a subagent tree row')
  await shot('ui-06m2-subagent-switcher')
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('[data-subagent-panel]') === null, null, { timeout: 5000 })
  if (!await page.evaluate(() => document.activeElement?.hasAttribute('data-subagent-switcher'))) throw new Error('Escape did not return focus to the switcher')

  await page.locator('[data-subagent-lineage-root] button').first().click()
  await page.locator('[class*="dag-textarea"]').first().waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => /AGENT_STARTED/.test(document.querySelector('[class*="dag-transcript"]')?.textContent ?? ''), null, { timeout: 30_000 })
  await ensurePanel()
  await subagentRow.first().waitFor({ timeout: 15_000 })
  await subagentRow.first().hover()
  await subagentRow.first().locator('[data-subagent-open-aside]').click()
  await page.locator('[data-dag-sidebar-right][data-sidebar-right-open]').waitFor({ timeout: 5000 })
  const chat = page.locator('[data-subagent-chat]')
  await chat.waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => /sleep 20|number of files|count probe files/.test(document.querySelector('[data-subagent-chat]')?.textContent ?? ''), null, { timeout: 30_000 })
  await chat.locator('[data-subagent-readonly]').waitFor({ timeout: 5000 })
  const tab = page.locator('[data-sidebar-right-tab]').filter({ hasText: /count probe files|sleep 20/ })
  if (await tab.count() !== 1) throw new Error('subagent sidebar tab title does not follow the child label')
  await shot('ui-06m3-subagent-sidebar')
  await page.locator('[data-sidebar-right-tab][aria-selected="true"] button').click()
  await page.locator('[data-sidebar-guide]').waitFor({ timeout: 5000 })
  await page.locator('[data-sidebar-right-toggle]').click()
  await page.waitForFunction(() => document.querySelector('[data-dag-sidebar-right][data-sidebar-right-open]') === null, null, { timeout: 5000 })
})

if (!skipTurns) await step('live-switch', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await area.fill('Run the Bash tool with the command `sleep 25; echo SWITCH_DONE` in the foreground (timeout: 60000, do NOT use run_in_background). After it finishes, reply exactly SWITCH_DONE.')
  await send.click()
  const allowButtons = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  for (let i = 0; i < 20; i++) {
    if (await page.locator('[class*="dag-statusLive"]').count() > 0) break
    if (await allowButtons.count() > 0) await allowButtons.last().click().catch(() => {})
    await page.waitForTimeout(1000)
  }
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 15_000 })
  const rowKey = await page.locator('[data-row-key^="agent:claude:"][aria-selected="true"]').getAttribute('data-row-key')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.evaluate(k => { document.querySelector(`[data-row-key="${k}"]`).click() }, rowKey)
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 10_000 })
  await page.waitForFunction(() => /SWITCH_DONE/.test(document.querySelector('[class*="dag-transcript"]')?.textContent ?? ''), null, { timeout: 90_000 })
  await shot('ui-06n-live-switch')
})

if (!skipTurns) await step('reply-order', async () => {
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await area.fill('First reply with exactly ORDER_ALPHA. Then use the Bash tool to run `echo order_mid`. After the tool returns, reply with exactly ORDER_OMEGA. Keep the two replies as separate messages before and after the tool call.')
  await send.click()
  const allowButtons = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  const assistantHas = word => page.locator('[class*="dag-assistantRow"]').filter({ hasText: word }).count()
  for (let i = 0; i < 60; i++) {
    if (await assistantHas('ORDER_OMEGA') > 0 && await page.locator('[class*="dag-statusLive"]').count() === 0) break
    if (await allowButtons.count() > 0) await allowButtons.last().click().catch(() => {})
    await page.waitForTimeout(1000)
  }
  await page.waitForFunction(() => [...document.querySelectorAll('[class*="dag-assistantRow"]')].some(n => /ORDER_OMEGA/.test(n.textContent)), null, { timeout: 60_000 })
  const order = await page.evaluate(() => {
    const nodes = [...document.querySelectorAll('[class*="dag-transcript"] [class*="dag-assistantRow"], [class*="dag-transcript"] [class*="dag-toolRow"]')]
    const alpha = nodes.findIndex(n => /ORDER_ALPHA/.test(n.textContent))
    const tool = nodes.findIndex(n => /order_mid/.test(n.textContent))
    const omega = nodes.findIndex(n => /ORDER_OMEGA/.test(n.textContent))
    return { alpha, tool, omega, count: nodes.length }
  })
  if (!(order.alpha >= 0 && order.tool > order.alpha && order.omega > order.tool)) throw new Error(`reply not interleaved with the tool in time order: ${JSON.stringify(order)}`)
  await shot('ui-06o-reply-order')
})

if (!skipTurns) await step('edit-diff', async () => {
  const dir = join(root, 'tmp', 'smoke-claude')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'ui-edit.txt'), 'alpha\nbeta\ngamma\n')
  const area = page.locator('[class*="dag-textarea"]')
  const send = page.locator('button[aria-label="Send"], button[aria-label="发送"]')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-claude' }).first().click()
  await page.waitForTimeout(400)
  await area.fill('Use the Edit tool to replace the word beta with BETA in ui-edit.txt. Then reply exactly EDIT_DONE.')
  await send.click()
  const allowButtons = page.locator('[class*="dag-approval"][role="alertdialog"]').getByRole('button', { name: /^(Allow|允许)$/ })
  for (let i = 0; i < 40; i++) {
    if (await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'EDIT_DONE' }).count() > 0 && await page.locator('[class*="dag-statusLive"]').count() === 0) break
    if (await allowButtons.count() > 0) await allowButtons.last().click().catch(() => {})
    await page.waitForTimeout(1000)
  }
  const rowKey = await page.locator('[data-row-key^="agent:claude:"][aria-selected="true"]').getAttribute('data-row-key')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.evaluate(k => { document.querySelector(`[data-row-key="${k}"]`).click() }, rowKey)
  await page.waitForFunction(() => [...document.querySelectorAll('[class*="dag-assistantRow"]')].some(n => /EDIT_DONE/.test(n.textContent)), null, { timeout: 30_000 })
  const editRows = page.locator('[class*="dag-disclosure"]').filter({ has: page.locator('[class*="title"]', { hasText: 'ui-edit.txt' }) })
  await editRows.first().waitFor({ timeout: 10_000 })
  const n = await editRows.count()
  for (let i = 0; i < n; i++) await editRows.nth(i).locator('[class*="title"]').first().click().catch(() => {})
  await page.waitForTimeout(500)
  const diff = await page.evaluate(() => [...document.querySelectorAll('[class*="dag-disclosure"]')]
    .filter(r => /ui-edit\.txt/.test(r.querySelector('[class*="title"]')?.textContent ?? ''))
    .some(r => /BETA/.test(r.textContent ?? '') && /beta/.test(r.textContent ?? '')))
  if (!diff) throw new Error('Edit lost its diff after reattach')
  await shot('ui-06p-edit-diff')
})

// 关闭进程 only belongs on a session whose CLI process dsh itself started: on a
// transcript-only or terminal-open row the click could never do anything.
const claudeRows = () => page.evaluate(() => [...document.querySelectorAll('[data-row-key^="agent:claude:"]')]
  .map(el => ({ key: el.dataset.rowKey, owned: el.hasAttribute('data-owned') })))
const openRowMenu = async key => {
  const row = page.locator(`[data-row-key="${key}"]`)
  await row.locator('button[aria-haspopup="menu"]').click()
  await page.getByRole('menuitem', { name: /^(重命名|Rename)$/ }).waitFor({ timeout: 5000 })
}
const closeMenu = async () => {
  await page.keyboard.press('Escape')
  await page.waitForFunction(() => document.querySelector('[role="menu"]') === null, null, { timeout: 5000 })
}
const closeItem = () => page.getByRole('menuitem', { name: /^(关闭进程|Close process)$/ })

await step('close-session-menu', async () => {
  await page.locator('[data-row-key^="agent:claude:"]').first().waitFor({ timeout: 15_000 })
  const rows = await claudeRows()
  const foreign = rows.find(row => !row.owned)
  if (foreign === undefined) throw new Error('every claude row is held by dsh; nothing transcript-only to check')
  await openRowMenu(foreign.key)
  if (await closeItem().count() !== 0) throw new Error('关闭进程 is offered on a session dsh holds no process for')
  await shot('ui-06q-close-menu')
  await closeMenu()
  const held = rows.find(row => row.owned)
  if (held === undefined) return
  await openRowMenu(held.key)
  await closeItem().waitFor({ timeout: 5000 })
  await closeMenu()
})

await step('session-menu-touch', async () => {
  const context = await browser.newContext({ viewport: { width: 375, height: 700 }, hasTouch: true })
  const touch = await context.newPage()
  await touch.addInitScript(() => {
    localStorage.setItem('dsh.agents.view.v1', JSON.stringify({ source: 'claude', selected: {}, query: '', expanded: {}, showArchived: false, groupBy: 'project' }))
  })
  try {
    await touch.goto(url, { waitUntil: 'domcontentloaded' })
    await touch.locator('[data-sidebar-opener]').waitFor({ timeout: 60_000 })
    await touch.waitForTimeout(1500)
    for (let i = 0; i < 3; i++) {
      if (await touch.locator('[role="dialog"][aria-modal="true"]').count() === 0) break
      await touch.keyboard.press('Escape')
      await touch.waitForTimeout(400)
    }
    if (!await touch.evaluate(() => matchMedia('(hover: none)').matches)) throw new Error('touch context did not report hover: none')
    const row = touch.locator('[data-row-key^="agent:claude:"]').first()
    for (let i = 0; i < 4; i++) {
      if (await row.isVisible().catch(() => false)) break
      await touch.locator('[data-sidebar-opener]').click().catch(() => {})
      await touch.waitForTimeout(700)
    }
    await row.waitFor({ state: 'visible', timeout: 15_000 })
    const menuButton = row.locator('button[aria-haspopup="menu"]')
    const state = await menuButton.evaluate(el => {
      const actions = el.closest('[class*="rowActions"]')
      return { opacity: getComputedStyle(actions).opacity, display: getComputedStyle(actions).display, box: el.getBoundingClientRect().width }
    })
    if (state.display === 'none' || state.opacity !== '1' || state.box === 0) throw new Error(`session row menu not tappable on touch: ${JSON.stringify(state)}`)
    await menuButton.tap()
    await touch.getByRole('menuitem', { name: /^(重命名|Rename)$/ }).waitFor({ timeout: 5000 })
    await touch.screenshot({ path: join(out, 'ui-10h-session-menu-touch.png') })
  } finally {
    await context.close()
  }
})

await step('switch-codex', async () => {
  await pickWorkspace('Codex 工作区|Codex workspace')
  await page.waitForTimeout(2500)
  await page.locator('[data-row-key^="agent:codex:"]').first().click()
  await page.locator('[class*="dag-transcript"]').waitFor({ timeout: 30_000 })
  await page.locator('[data-usage]').filter({ hasText: /轮|turns/ }).waitFor({ timeout: 15_000 })
  if (await page.locator('[data-usage] svg').count() === 0) throw new Error('codex context meter missing for a disk-read thread')
  await shot('ui-07-codex')
})

if (!skipTurns) await step('codex-steer', async () => {
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"]').waitFor({ timeout: 5000 })
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-codex' }).first().click()
  await page.waitForTimeout(400)
  const area = page.locator('[class*="dag-textarea"]')
  await area.waitFor({ timeout: 30_000 })
  await page.waitForFunction(() => /GPT-6-Luna/i.test(document.querySelector('button[aria-label="模型"], button[aria-label="Model"]')?.textContent ?? ''), null, { timeout: 20_000 })
  await area.fill('Think carefully and write a 150-word story about a lighthouse. End your reply with exactly FIRST.')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 60_000 })
  // Reopening a live thread replays the turn from its buffer; the user's own
  // message must merge by id instead of appearing a second time.
  const liveKey = await page.locator('[data-row-key^="agent:codex:"][aria-selected="true"]').getAttribute('data-row-key')
  await page.locator(`[data-row-key="${liveKey}"]`).click()
  await page.waitForFunction(() => [...document.querySelectorAll('[class*="dag-userRow"]')].filter(row => row.textContent?.includes('150-word story')).length === 1, null, { timeout: 30_000 })
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 60_000 })
  await page.waitForTimeout(3000)
  await area.fill('Now reply with exactly SECOND.')
  await area.press('Enter')
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'SECOND' }).first().waitFor({ timeout: 240_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await page.waitForTimeout(9000)
  if (await page.locator('[class*="dag-userRow"]').filter({ hasText: '150-word story' }).count() !== 1) throw new Error('a reopened live thread duplicated the user message')
  if (await page.locator('[class*="dag-blocked"]').count() !== 0) throw new Error('own Codex thread flagged as open elsewhere after the turn')
  await page.locator('[data-usage]').filter({ hasText: /轮|turns/ }).waitFor({ timeout: 15_000 })
  if (await page.locator('[data-usage] svg').count() === 0) throw new Error('codex context meter missing after a live turn')
  await shot('ui-07b-codex-steered')
})

if (!skipTurns) await step('palette-commands-codex', async () => {
  // Own thread: goal and compact mutate state, never touch the operator's real threads.
  await ensureLoaded()
  await pickWorkspace('Codex 工作区|Codex workspace')
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="新建会话"], [data-slot="sidebar.session.action"] button[aria-label="New session"]').first().click()
  await page.waitForTimeout(600)
  // With no workspaces yet loaded the chip opens the directory flow instead of the menu.
  await page.waitForFunction(() => !/选择工作区|Choose workspace/.test(document.querySelector('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]')?.textContent ?? '选择工作区'), null, { timeout: 15_000 })
  await page.locator('button[aria-label="选择工作区"], button[aria-label="Choose workspace"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'smoke-codex' }).first().click()
  await page.waitForTimeout(400)
  await page.waitForFunction(() => /GPT-6-Luna/i.test(document.querySelector('button[aria-label="模型"], button[aria-label="Model"]')?.textContent ?? ''), null, { timeout: 20_000 })
  // A thread-scoped command before the first message must explain the wait, not vanish.
  await page.locator('[class*="dag-textarea"]').fill('/compact')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /先发送一条消息|Send a message/ }).waitFor({ timeout: 5_000 })
  await page.locator('[class*="dag-textarea"]').fill('Reply with exactly OK')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'OK' }).first().waitFor({ timeout: 120_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await openPalette()
  await page.waitForFunction(() => document.querySelectorAll('[role="option"]').length > 7, null, { timeout: 15_000 })
  if (await paletteRows.count() !== 63) throw new Error(`codex session palette should list the full catalog: ${await paletteRows.count()}`)
  if (!/\/skills/.test((await palette.textContent()) ?? '')) throw new Error('codex palette is missing the native catalog')
  await page.keyboard.type('comp')
  await paletteRows.first().click()
  await page.locator('[class*="dag-statusLive"]').waitFor({ timeout: 30_000 })
  await page.locator('[class*="dag-compactRow"]').waitFor({ timeout: 240_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await shot('ui-07d-codex-compact')
  await openPalette()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  const claim = await page.locator('[class*="dag-textarea"]').inputValue()
  if (claim !== '/目标 ' && claim !== '/goal ') throw new Error(`goal claim prefix wrong: ${JSON.stringify(claim)}`)
  await page.keyboard.type('Reply with exactly GOAL_OK')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /目标已设定|Goal set/ }).waitFor({ timeout: 15_000 })
  await page.locator('[class*="dag-assistantRow"]').filter({ hasText: 'GOAL_OK' }).first().waitFor({ timeout: 180_000 })
  await page.waitForFunction(() => document.querySelector('[class*="dag-statusLive"]') === null, null, { timeout: 60_000 })
  await openPalette()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /目标（|Goal \(/ }).waitFor({ timeout: 15_000 })
  await page.locator('[class*="dag-textarea"]').fill('/目标 clear')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /目标已清除|Goal cleared/ }).waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => document.querySelector('[data-goal-bar]') === null, null, { timeout: 15_000 })
  await page.locator('[class*="dag-textarea"]').fill('/status')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /会话|Session/ }).waitFor({ timeout: 5_000 })
  await page.locator('[class*="dag-textarea"]').fill('/skills')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /技能|Skills/ }).waitFor({ timeout: 15_000 })
  await page.locator('[class*="dag-textarea"]').fill('/export')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /已导出|Exported/ }).waitFor({ timeout: 15_000 })
  await page.locator('[class*="dag-textarea"]').fill('/copy')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /已复制|Copied|没有可复制/ }).waitFor({ timeout: 5_000 })
  await page.locator('[class*="dag-textarea"]').fill('/ps')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /后台任务|Background tasks|没有正在运行/ }).waitFor({ timeout: 5_000 })
  await page.locator('[class*="dag-textarea"]').fill('/theme')
  await page.locator('button[aria-label="Send"], button[aria-label="发送"]').click()
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /外观|appearance|主题/ }).waitFor({ timeout: 5_000 })
  await page.locator('[class*="dag-textarea"]').fill('/rename codex-probe-name')
  await page.keyboard.press('Enter')
  await page.locator('[class*="dag-hint"]:not([class*="dag-hintError"])').filter({ hasText: /已重命名|Renamed to/ }).waitFor({ timeout: 15_000 })
  await page.waitForFunction(() => document.querySelector('header [title="codex-probe-name"]') !== null, null, { timeout: 15_000 })
  if (await page.locator('[class*="dag-statusLive"]').count() !== 0) throw new Error('the rename command started a model turn')
  await shot('ui-07e-codex-goal')
})

await step('switch-back-dsh', async () => {
  await pickWorkspace('DSH 工作区|DSH workspace')
  await page.waitForTimeout(1200)
  const shipped = await page.locator('[data-row-key^="session:"]').count()
  const foreign = await page.locator('[data-row-key^="agent:"]').count()
  const labelHidden = await page.evaluate(() => {
    const label = document.querySelector('[data-slot="sidebar.workspaces"] [class*="_sectionLabel"]')
    return label ? getComputedStyle(label).display === 'none' : false
  })
  console.log('  shipped rows:', shipped, 'foreign rows:', foreign, 'label hidden:', labelHidden)
  if (foreign !== 0 || !labelHidden) throw new Error('dsh region not restored cleanly')
  const handed = await page.evaluate(() => document.title)
  if (handed === foreignTitle) throw new Error(`the tab kept the foreign session title: ${handed}`)
  console.log('  tab title after handing back:', handed)
  await shot('ui-08-back-dsh')
})

await step('rail-fallback', async () => {
  const toggle = page.locator('button[aria-label="收起侧边栏"], button[aria-label="打开侧边栏"], button[aria-label="Collapse sidebar"], button[aria-label="Open sidebar"]').first()
  await toggle.click()
  await page.waitForTimeout(1200)
  await page.locator('[data-slot="sidebar.session.action"] button[aria-label="切换工作区"], [data-slot="sidebar.session.action"] button[aria-label="Switch workspace"]').first().waitFor({ timeout: 5000 })
  if (await page.locator('[data-dsh-agents-source]').count() !== 0) throw new Error('header dropdown still mounted in the rail')
  await shot('ui-08b-rail')
  await toggle.click()
  await page.waitForTimeout(1500)
  await page.locator('[data-dsh-agents-source] button[aria-label="切换工作区"], [data-dsh-agents-source] button[aria-label="Switch workspace"]').first().waitFor({ timeout: 5000 })
})

await step('settings', async () => {
  const candidates = page.getByText(/^(更多|More)$/)
  let lowest = null
  let lowestY = -1
  for (let i = 0; i < await candidates.count(); i++) {
    const box = await candidates.nth(i).boundingBox()
    if (box !== null && box.y > lowestY) { lowestY = box.y; lowest = candidates.nth(i) }
  }
  await lowest.click()
  await page.waitForTimeout(600)
  await page.getByText(/^(设置|Settings)$/).first().click()
  await page.waitForTimeout(1000)
  await page.getByText(/^(Agent CLI sessions|Agent CLI 会话)$/).first().click()
  await page.waitForTimeout(800)
  await shot('ui-09-settings')
})

await step('sidebar-expand', async () => {
  await ensureConversation()
  await collapseSidebar()
  await page.locator('[data-dag-sidebar-expand]').waitFor({ timeout: 5000 })
  await page.locator('[data-dag-sidebar-expand]').click()
  await sidebarOpen().waitFor({ timeout: 5000 })
  await page.waitForTimeout(400)
  const geo = await sidebarGeo()
  const expected = Math.max(300, Math.round(1440 * 0.45))
  if (geo === null || Math.abs(geo.pw - expected) > 2) throw new Error(`sidebar width not the 45% default: ${JSON.stringify(geo)} expected ${expected}`)
  if (Math.abs(geo.pr - geo.fr) > 2) throw new Error(`sidebar not anchored to the frame's right edge: ${JSON.stringify(geo)}`)
  if (geo.cw === null || Math.abs(geo.cw - (geo.fw - expected)) > 3) throw new Error(`conversation did not make room: ${JSON.stringify(geo)}`)
  if (geo.pt > 1 || Math.abs(geo.ph - geo.fh) > 2) throw new Error(`sidebar does not fill the frame top to bottom: ${JSON.stringify(geo)}`)
  await ourSidebar().locator('[data-sidebar-guide]').waitFor({ timeout: 5000 })
  if (await ourSidebar().locator('[data-sidebar-right-tab]').count() < 1) throw new Error('no guide tab in the strip')
  await ourSidebar().locator('[data-sidebar-right-toggle]').waitFor({ timeout: 5000 })
  await ourSidebar().locator('[data-sidebar-right-mode]').waitFor({ timeout: 5000 })
  await shot('ui-10-sidebar-expand')
})

await step('sidebar-collapse', async () => {
  await ensureConversation()
  await expandSidebar()
  await ourSidebar().locator('[data-sidebar-right-toggle]').click()
  await page.waitForFunction(() => document.querySelector('[data-dag-sidebar-right][data-sidebar-right-open]') === null, null, { timeout: 5000 })
  await page.locator('[data-dag-sidebar-expand]').waitFor({ timeout: 5000 })
  await shot('ui-10b-sidebar-collapsed')
  await page.keyboard.press('Control+Shift+B')
  await sidebarOpen().waitFor({ timeout: 5000 })
  await page.keyboard.press('Control+Shift+B')
  await page.waitForFunction(() => document.querySelector('[data-dag-sidebar-right][data-sidebar-right-open]') === null, null, { timeout: 5000 })
})

await step('sidebar-fullscreen', async () => {
  await ensureConversation()
  await expandSidebar()
  await ourSidebar().locator('[data-sidebar-right-mode]').click()
  await page.locator('[data-dag-sidebar-right][data-sidebar-right-panel="fullscreen"]').waitFor({ timeout: 5000 })
  await page.waitForTimeout(350)
  const geo = await sidebarGeo()
  if (geo === null || Math.abs(geo.pw - 1440) > 2) throw new Error(`fullscreen panel does not cover the viewport: ${JSON.stringify(geo)}`)
  await shot('ui-10c-sidebar-fullscreen')
  await ourSidebar().locator('[data-sidebar-right-mode]').click()
  await page.locator('[data-dag-sidebar-right][data-sidebar-right-panel="push"]').waitFor({ timeout: 5000 })
})

await step('sidebar-resize', async () => {
  await ensureConversation()
  await expandSidebar()
  const w0 = (await sidebarGeo()).pw
  const handle = ourSidebar().locator('[role="separator"]')
  const hb = await handle.boundingBox()
  await page.mouse.move(hb.x + hb.width / 2, hb.y + hb.height / 2)
  await page.mouse.down()
  await page.mouse.move(hb.x + hb.width / 2 - 120, hb.y + hb.height / 2, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(200)
  const w1 = (await sidebarGeo()).pw
  if (Math.abs((w1 - w0) - 120) > 6) throw new Error(`drag did not widen by 120: ${w0} -> ${w1}`)
  await handle.focus()
  const w2 = (await sidebarGeo()).pw
  await page.keyboard.press('ArrowLeft')
  await page.waitForTimeout(150)
  const w3 = (await sidebarGeo()).pw
  if (w3 - w2 !== 20) throw new Error(`ArrowLeft did not step 20: ${w2} -> ${w3}`)
  const max = Math.round(1440 * 0.7)
  if (w3 > max) throw new Error(`width exceeded the 70% cap: ${w3} > ${max}`)
  await shot('ui-10d-sidebar-resize')
})

await step('sidebar-persist', async () => {
  await ensureConversation()
  await expandSidebar()
  const handle = ourSidebar().locator('[role="separator"]')
  await handle.focus()
  await page.keyboard.press('ArrowLeft')
  await page.waitForTimeout(150)
  const w = (await sidebarGeo()).pw
  const stored = await page.evaluate(() => localStorage.getItem('dsh.agents.sidebar.v1'))
  if (stored === null || !stored.includes('"expanded":true')) throw new Error(`sidebar state not persisted: ${stored}`)
  await ensureConversation()
  await sidebarOpen().waitFor({ timeout: 5000 })
  await page.waitForTimeout(350)
  const w2 = (await sidebarGeo()).pw
  if (w2 !== w) throw new Error(`width not restored per session: ${w} -> ${w2}`)
  await shot('ui-10e-sidebar-persist')
})

const openMcpTab = async () => {
  await expandSidebar()
  if (await ourSidebar().locator('[data-mcp-view]').count() > 0) return
  const start = ourSidebar().locator('[data-sidebar-right-tab]').filter({ hasText: /开始|Start/ })
  if (await start.count() > 0) await start.first().click()
  else await ourSidebar().locator('[data-sidebar-right-tab] button').first().click()
  await ourSidebar().locator('[data-sidebar-guide-entry="mcp"]').waitFor({ timeout: 5000 })
  await ourSidebar().locator('[data-sidebar-guide-entry="mcp"]').click()
  await ourSidebar().locator('[data-mcp-view]').waitFor({ timeout: 15_000 })
}
const waitMcpList = () => page.waitForFunction(() => {
  const root = document.querySelector('[data-dag-sidebar-right] [data-mcp-view="list"]')
  return root !== null && (root.querySelector('[data-mcp-server]') !== null || root.querySelector('[data-mcp-empty]') !== null)
}, null, { timeout: 30_000 })

await step('header-mobile', async () => {
  await ensureConversation()
  await collapseSidebar()
  await page.setViewportSize({ width: 375, height: 700 })
  await page.waitForTimeout(500)
  const m = await page.evaluate(() => {
    const h = document.querySelector('[class*="dag-header-"]')
    const corner = h?.querySelector('[data-dag-sidebar-expand]')
    const heading = h?.querySelector('[class*="dag-heading-"]')
    const title = heading?.querySelector('[class*="dag-title-"]')
    const tag = heading?.querySelector('[data-tone]')
    const r = h?.getBoundingClientRect()
    const cr = corner?.getBoundingClientRect()
    const tr = title?.getBoundingClientRect()
    const gr = tag?.getBoundingClientRect()
    const opener = document.querySelector('[data-sidebar-opener]')
    const or = opener?.getBoundingClientRect()
    return {
      hh: r ? Math.round(r.height) : null, htop: r ? Math.round(r.top) : null, sw: h?.scrollWidth ?? 0, cw: h?.clientWidth ?? 0, right: cr ? Math.round(cr.right) : null, vw: window.innerWidth,
      headingH: heading ? Math.round(heading.getBoundingClientRect().height) : null,
      tagSameRow: tr && gr ? Math.abs((tr.top + tr.bottom) / 2 - (gr.top + gr.bottom) / 2) <= 2 : true,
      openerSameRow: tr && or ? Math.abs((tr.top + tr.bottom) / 2 - (or.top + or.bottom) / 2) <= 6 : true,
      seatW: (() => { const s = document.querySelector('[class*="dag-composerSeat"]'); return s ? Math.round(s.getBoundingClientRect().width) : null })(),
    }
  })
  await shot('ui-10g-header-mobile')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(300)
  if (m.hh === null || m.hh > 60) throw new Error(`header wrapped on mobile: ${JSON.stringify(m)}`)
  if (m.htop !== null && m.htop > 2) throw new Error(`header pushed below the shell opener row on mobile: ${JSON.stringify(m)}`)
  if (m.headingH !== null && m.headingH > 28) throw new Error(`header title spans two rows on mobile: ${JSON.stringify(m)}`)
  if (!m.tagSameRow) throw new Error(`header status tag not on the title row: ${JSON.stringify(m)}`)
  if (!m.openerSameRow) throw new Error(`sidebar opener not on the header row on mobile: ${JSON.stringify(m)}`)
  if (m.sw > m.cw + 1) throw new Error(`header overflows on mobile: ${JSON.stringify(m)}`)
  if (m.right !== null && m.right > m.vw) throw new Error(`header corner off-screen on mobile: ${JSON.stringify(m)}`)
  if (m.seatW !== null && m.seatW < m.vw - 16) throw new Error(`composer seat narrowed on mobile: ${JSON.stringify(m)}`)
})

await step('meter-mobile', async () => {
  await ensureConversation()
  await collapseSidebar()
  await page.setViewportSize({ width: 375, height: 700 })
  await page.waitForTimeout(400)
  const trigger = page.locator('[data-usage] button[aria-haspopup="dialog"]').last()
  await trigger.waitFor({ timeout: 10_000 })
  await trigger.click()
  const panel = page.locator('[class*="dag-panel-UsageMeter"]')
  await panel.waitFor({ timeout: 5000 })
  const m = await panel.evaluate(el => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), vw: window.innerWidth } })
  await shot('ui-10h-meter-mobile')
  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(300)
  if (m.left < 0 || m.right > m.vw) throw new Error(`context panel off-screen on mobile: ${JSON.stringify(m)}`)
})

await step('sidebar-codex', async () => {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await switcher().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(1000)
  for (let i = 0; i < 3; i++) {
    if (await page.locator('[role="dialog"]').count() === 0) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  await pickWorkspace('Codex 工作区|Codex workspace')
  await page.locator('[data-row-key^="agent:codex:"]').first().waitFor({ timeout: 30_000 })
  await page.locator('[data-row-key^="agent:codex:"]').first().click()
  await page.locator('[class*="dag-transcript"]').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)
  await expandSidebar()
  const geo = await sidebarGeo()
  console.log('  codex sidebar geo:', JSON.stringify(geo))
  await shot('ui-10i-sidebar-codex')
  if (geo === null || geo.pt > 1 || Math.abs(geo.ph - geo.fh) > 2) throw new Error(`codex sidebar does not fill the frame top to bottom: ${JSON.stringify(geo)}`)
  await page.setViewportSize({ width: 375, height: 700 })
  await page.waitForTimeout(500)
  const mobile = await sidebarGeo()
  console.log('  codex sidebar mobile geo:', JSON.stringify(mobile))
  await shot('ui-10j-sidebar-codex-mobile')
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.waitForTimeout(300)
  if (mobile === null || mobile.mode !== 'fullscreen' || mobile.pw < 373 || mobile.pr > 377) throw new Error(`narrow viewport should present the sidebar fullscreen: ${JSON.stringify(mobile)}`)
})

await step('sidebar-start-chip', async () => {
  await page.evaluate(() => localStorage.removeItem('dsh.agents.sidebar.v1'))
  await ensureConversation()
  await expandSidebar()
  await ourSidebar().locator('[data-sidebar-guide]').waitFor({ timeout: 5000 })
  const tabs = ourSidebar().locator('[data-sidebar-right-tab]')
  if (await tabs.count() !== 1) throw new Error(`expected a sole start tab, saw ${await tabs.count()}`)
  const title = await tabs.first().textContent()
  if (!/开始|Start/.test(title ?? '')) throw new Error(`start tab misnamed: ${title}`)
  if (await tabs.first().locator('button').count() !== 0) throw new Error('sole start tab must have no close button')
  await shot('ui-10f-start-chip')
  const entry = ourSidebar().locator('[data-sidebar-guide-entry="mcp"]')
  if (await entry.count() !== 1) throw new Error('start page missing the MCP door')
  await entry.click()
  await ourSidebar().locator('[data-mcp-view]').waitFor({ timeout: 15_000 })
  if (await ourSidebar().locator('[data-sidebar-guide]').count() !== 0) throw new Error('picking the MCP door should replace the start tab')
  const add = ourSidebar().locator('[data-dockkit-add-tab]')
  if (await add.count() !== 1) throw new Error('the MCP tab should offer a new-tab button')
  await add.click()
  await ourSidebar().locator('[data-sidebar-guide]').waitFor({ timeout: 5000 })
  if (await ourSidebar().locator('[data-sidebar-right-tab]').count() !== 2) throw new Error('the new-tab button should append a Start tab')
  if (await add.count() !== 0) throw new Error('a pane holding a Start tab should hide the new-tab button')
  await page.evaluate(() => localStorage.removeItem('dsh.agents.sidebar.v1'))
})

await step('vscode-tab', async () => {
  await ensureConversation()
  await expandSidebar()
  if (await ourSidebar().locator('[data-sidebar-guide]').count() === 0) {
    const start = ourSidebar().locator('[data-sidebar-right-tab]').filter({ hasText: /开始|Start/ })
    if (await start.count() > 0) await start.first().click()
    else await ourSidebar().locator('[data-sidebar-right-tab] button').first().click()
  }
  await ourSidebar().locator('[data-sidebar-guide]').waitFor({ timeout: 5000 })
  const door = ourSidebar().locator('[data-sidebar-guide-entry="vscode"]')
  if (await door.count() === 0) {
    console.log('  VS Code host plugin unavailable; door hidden')
    await page.evaluate(() => localStorage.removeItem('dsh.agents.sidebar.v1'))
    return
  }
  await door.click()
  await ourSidebar().locator('[data-vscode]').waitFor({ timeout: 5000 })
  await page.waitForFunction(() => {
    const root = document.querySelector('[data-dag-sidebar-right] [data-vscode]')
    return root !== null && root.getAttribute('data-vscode-state') === 'ready'
  }, null, { timeout: 180_000 })
  const src = await ourSidebar().locator('[data-vscode-frame]').getAttribute('src')
  if (!src?.startsWith('/__vscode__/')) throw new Error(`VS Code iframe source is not proxied: ${src}`)
  await page.evaluate(() => localStorage.removeItem('dsh.agents.sidebar.v1'))
  await shot('ui-12e-vscode')
})

await step('mcp-tab', async () => {
  await ensureConversation()
  await openMcpTab()
  await ourSidebar().locator('[data-mcp-view="list"]').waitFor({ timeout: 20_000 })
  await waitMcpList()
  console.log('  mcp servers listed:', await ourSidebar().locator('[data-mcp-server]').count())
  await ourSidebar().locator('[data-mcp-refresh]').waitFor({ timeout: 5000 })
  await shot('ui-12-mcp-list')
})

await step('mcp-detail', async () => {
  await ensureConversation()
  await openMcpTab()
  await ourSidebar().locator('[data-mcp-view="list"]').waitFor({ timeout: 20_000 })
  await waitMcpList()
  if (await ourSidebar().locator('[data-mcp-server]').count() === 0) { console.log('  no MCP servers; detail skipped'); return }
  await ourSidebar().locator('[data-mcp-server]').first().click()
  await ourSidebar().locator('[data-mcp-view="detail"]').waitFor({ timeout: 5000 })
  await ourSidebar().locator('[data-mcp-detail-name]').waitFor({ timeout: 5000 })
  for (const sel of ['[data-mcp-reconnect]', '[data-mcp-toggle]', '[data-mcp-remove]']) await ourSidebar().locator(sel).waitFor({ timeout: 5000 })
  await shot('ui-12b-mcp-detail')
})

await step('mcp-add-form', async () => {
  await ensureConversation()
  await openMcpTab()
  await ourSidebar().locator('[data-mcp-view="list"]').waitFor({ timeout: 20_000 })
  await waitMcpList()
  await ourSidebar().locator('[data-mcp-add]').click()
  await ourSidebar().locator('[data-mcp-view="add"]').waitFor({ timeout: 5000 })
  for (const sel of ['[data-mcp-field="name"]', '[data-mcp-select="transport"]', '[data-mcp-field="command"]', '[data-mcp-select="scope"]', '[data-mcp-submit]']) await ourSidebar().locator(sel).waitFor({ timeout: 5000 })
  await ourSidebar().locator('[data-mcp-select="transport"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'http' }).first().click()
  await ourSidebar().locator('[data-mcp-field="url"]').waitFor({ timeout: 5000 })
  await ourSidebar().locator('[data-mcp-select="transport"]').click()
  await page.locator('[role="menu"] [role="menuitem"], [role="menu"] button').filter({ hasText: 'stdio' }).first().click()
  await ourSidebar().locator('[data-mcp-field="command"]').waitFor({ timeout: 5000 })
  await shot('ui-12c-mcp-add')
})

await step('mcp-codex-readonly', async () => {
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await switcher().waitFor({ timeout: 60_000 })
  await page.waitForTimeout(1200)
  for (let i = 0; i < 3; i++) {
    if (await page.locator('[role="dialog"]').count() === 0) break
    await page.keyboard.press('Escape')
    await page.waitForTimeout(300)
  }
  await pickWorkspace('Codex 工作区|Codex workspace')
  await page.locator('[data-row-key^="agent:codex:"]').first().waitFor({ timeout: 30_000 })
  await page.locator('[data-row-key^="agent:codex:"]').first().click()
  await page.locator('[class*="dag-transcript"]').waitFor({ timeout: 30_000 })
  await page.waitForTimeout(600)
  await openMcpTab()
  await ourSidebar().locator('[data-mcp-view="list"]').waitFor({ timeout: 20_000 })
  await waitMcpList()
  if (await ourSidebar().locator('[data-mcp-add]').count() !== 0) throw new Error('codex MCP must be read-only: Add server button present')
  await shot('ui-12d-mcp-codex')
})

await step('stale-selection', async () => {
  await page.evaluate(() => localStorage.setItem('dsh.agents.view.v1', JSON.stringify({ source: 'claude', selected: { claude: 'definitely-missing-session-xyz' }, query: '', expanded: {}, showArchived: false, groupBy: 'project', launch: {} })))
  await page.goto(url, { waitUntil: 'domcontentloaded' })
  await switcher().waitFor({ timeout: 60_000 })
  await page.locator('[class*="dag-heroTitle"]').first().waitFor({ timeout: 30_000 })
  await page.waitForTimeout(1000)
  const bodyText = await page.locator('[class*="dag-page"]').first().textContent()
  if (/not found under|无法读取/.test(bodyText ?? '')) throw new Error('stale selection still shows a read error')
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('dsh.agents.view.v1')).selected)
  if (stored.claude !== undefined && stored.claude !== null) throw new Error(`stale selection not cleared: ${JSON.stringify(stored)}`)
  await shot('ui-11-stale-selection')
})

console.log('console errors/warnings:', errors.length)
for (const e of errors.slice(0, 30)) console.log(' ', e.slice(0, 300))
await browser.close()
