// UI regression tests: the real panel and table tab in headless Chrome, backed by the real worker
// through tests/e2e/harness.mjs. Run with `npm run test:ui` (part of `npm test`).
// Needs a running DDEV PostgreSQL project named by DDEV_DB_TEST_PROJECT (skipped without it); edits
// only scratch tables that are dropped afterwards. Workspace switching also uses a second running DDEV
// project, DDEV_DB_TEST_OTHER_PROJECT, and is skipped without it.
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import puppeteer from 'puppeteer-core'
import { startHarness } from './harness.mjs'

const PROJECT = process.env.DDEV_DB_TEST_PROJECT ?? ''
const OTHER_PROJECT = process.env.DDEV_DB_TEST_OTHER_PROJECT ?? ''
const SKIP = PROJECT ? false : 'set DDEV_DB_TEST_PROJECT to a running DDEV PostgreSQL project to run the UI tests'
const TABLE = `zz_ddevdb_ui_${process.pid}`
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

let harness
let browser
let projects
let pointerDir
let hadPointerDir

// Resolves once the worker asked Orca to open `count` more editor tabs than `from`
async function editorOpened(from, count = 1) {
  const start = Date.now()
  while (harness.state.editorOpens.length < from + count) {
    if (Date.now() - start > 20000) throw new Error('no editor.open')
    await new Promise((r) => setTimeout(r, 50))
  }
  return harness.state.editorOpens.slice(from)
}

const sql = (text) => harness.call('db.run', { project: PROJECT, sql: text })
const pointer = (extra = {}) => JSON.stringify({ project: PROJECT, schema: 'public', table: TABLE, kind: 'table', estimatedRows: 30, ...extra })

let nsCounter = 0
/** A page with its own plugin storage, so state one test saves never reaches another. */
async function page(url, { ns } = {}) {
  const p = await browser.newPage()
  await p.setViewport({ width: 1100, height: 800 })
  p.on('pageerror', (e) => { throw e })
  const u = new URL(url)
  u.searchParams.set('ns', ns ?? `p${process.pid}-${++nsCounter}`)
  await p.goto(u.href)
  return p
}

const text = (p, sel = '#view') => p.$eval(sel, (el) => el.innerText)
const waitText = (p, needle, sel = '#view') =>
  p.waitForFunction((s, n) => document.querySelector(s)?.innerText.includes(n), { timeout: 20000 }, sel, needle)
// The tab saves its state shortly after a change; a busy machine delays that timer by seconds
const tabSaved = (p, ns, tab, needle) => p.waitForFunction((key, n) => (localStorage.getItem(key) ?? '').includes(n),
  { timeout: 20000 }, `t:${ns}:tab:${tab}`, JSON.stringify(needle).slice(1, -1))
const rowCount = (p) => p.$$eval('#gridwrap tbody tr', (rows) => rows.length)

// Fill and run in one step: the panel may re-render in between (workspace events), which would
// leave a value typed into a replaced textarea
const runSql = async (p, query) => {
  await p.waitForFunction(() => window.__sqlEditor)
  await p.evaluate((q) => {
    window.__sqlEditor.setText(q)
    document.querySelector('#runSql').click()
  }, query)
}

async function openTab() {
  const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(pointer())}`)
  await p.waitForSelector('#gridwrap tbody tr')
  return p
}

async function editCell(p, row, column, value) {
  const ci = await p.$$eval('#gridwrap thead th[data-sort]', (ths, col) => ths.findIndex((th) => th.querySelector('.colname').textContent === col), column)
  await p.click(`#gridwrap td[data-r="${row}"][data-c="${ci}"]`, { count: 2 })
  await p.waitForSelector('#cellEditor')
  await p.$eval('#cellEditor', (el, v) => { el.value = v }, value)
  await p.focus('#cellEditor')
  await p.keyboard.press('Enter')
}

before(async () => {
  if (SKIP) return
  assert.ok(existsSync(CHROME), `Chrome not found at ${CHROME} (set CHROME_PATH)`)
  harness = await startHarness({ focused: { name: PROJECT, path: '', branch: 'main' } })
  projects = (await harness.call('projects.list')).projects
  const own = projects.find((p) => p.name === PROJECT)
  assert.equal(own?.status, 'running', `${PROJECT} must be running`)
  harness.state.focused = { name: PROJECT, path: own.approot, branch: 'main' }
  // Opening tabs writes pointer files into the real project folder; after() removes ours
  pointerDir = path.join(own.approot, '.ork-db')
  hadPointerDir = existsSync(pointerDir)
  await sql(`CREATE TABLE ${TABLE} (id serial PRIMARY KEY, name text NOT NULL, qty integer DEFAULT 7, note text);
    INSERT INTO ${TABLE} (name, qty, note) SELECT 'product ' || g, g, CASE WHEN g = 3 THEN repeat('x', 3600) END FROM generate_series(1, 30) g;
    CREATE TABLE ${TABLE}_ref (id serial PRIMARY KEY, parent_id integer REFERENCES ${TABLE}(id), label text);
    INSERT INTO ${TABLE}_ref (parent_id, label) VALUES (7, 'points to 7'), (7, 'also to 7'), (NULL, 'empty');`)
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run'] })
})

after(async () => {
  await browser?.close()
  if (pointerDir) {
    rmSync(path.join(pointerDir, PROJECT, `DB · ${TABLE}.dbtab`), { force: true })
    if (!hadPointerDir) rmSync(pointerDir, { recursive: true, force: true })
  }
  if (!SKIP) await sql(`DROP TABLE IF EXISTS ${TABLE}_big; DROP TABLE IF EXISTS ${TABLE}_ref; DROP TABLE IF EXISTS ${TABLE}`).catch(() => undefined)
  await harness?.close()
})

describe('sidebar panel', { skip: SKIP }, () => {
  test('picks the project of the focused workspace and lists its tables', async () => {
    const p = await page(harness.url)
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    assert.equal(await p.$eval('#project', (el) => el.value), PROJECT)
    assert.match(await text(p, '#conn'), /postgres/)
    await p.close()
  })

  test('table filter narrows the list', async () => {
    const p = await page(harness.url)
    await p.waitForSelector('#tableList .item')
    await p.type('#tableFilter', TABLE)
    // The scratch table and its _ref child
    await p.waitForFunction((t) => {
      const items = [...document.querySelectorAll('#tableList .item')]
      return items.length === 2 && items.every((x) => x.dataset.name.startsWith(t))
    }, {}, TABLE)
    await p.close()
  })

  test('clicking a table shows it in the project\'s DB tab; Cmd+click opens a separate tab', async () => {
    const p = await page(harness.url)
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    let before = harness.state.editorOpens.length
    await p.click(`#tableList .item[data-name="${TABLE}"]`)
    let open = await editorOpened(before)
    assert.equal(open[0].path, `.ork-db/${PROJECT}/DB.dbtab`)
    assert.ok(await p.$('#tableList'), 'the panel still shows the table list')
    before = harness.state.editorOpens.length
    await p.keyboard.down('Meta')
    await p.click(`#tableList .item[data-name="${TABLE}"]`)
    await p.keyboard.up('Meta')
    open = await editorOpened(before)
    assert.equal(open[0].path, `.ork-db/${PROJECT}/DB · ${TABLE}.dbtab`)
    await p.close()
  })

  test('follows the focused workspace and keeps each project as it was left', async (t) => {
    if (!OTHER_PROJECT) return t.skip('set DDEV_DB_TEST_OTHER_PROJECT to a second running DDEV project')
    const other = projects.find((x) => x.name === OTHER_PROJECT && x.status === 'running')
    if (!other) return t.skip(`${OTHER_PROJECT} is not running`)
    const own = projects.find((x) => x.name === PROJECT)
    const p = await page(harness.url)
    await p.waitForSelector('#tableList .item')
    await p.type('#tableFilter', 'zz_')
    await p.evaluate((n, path) => window.__focus(n, path), other.name, other.approot)
    await p.waitForFunction((n) => document.querySelector('#project').value === n, {}, other.name)
    await p.evaluate((n, path) => window.__focus(n, path + '/.claude/worktrees/x', 'feature'), PROJECT, own.approot)
    await p.waitForFunction((n) => document.querySelector('#project').value === n, {}, PROJECT)
    assert.equal(await p.$eval('#tableFilter', (el) => el.value), 'zz_')
    await p.evaluate(() => window.__focus('notes', '/tmp/notes'))
    await waitText(p, 'is not part of a DDEV or Docker Compose project and has no connections')
    await p.close()
    harness.state.focused = { name: PROJECT, path: own.approot, branch: 'main' }
  })

  test('SQL console: "1 row" in the singular, guard on UPDATE without WHERE, history', async () => {
    const p = await page(harness.url)
    await p.waitForSelector('#tableList .item')
    await p.click('.tab[data-tab="sql"]')
    await runSql(p, `SELECT name FROM ${TABLE} WHERE id = 1`)
    await waitText(p, '1 row ')
    await runSql(p, `UPDATE ${TABLE} SET qty = qty`)
    await p.waitForSelector('#confirmSql')
    await p.click('#cancelSql')
    assert.ok(await p.$('[data-history="0"]'), 'history entry saved')
    await p.close()
  })
})

describe('table tab', { skip: SKIP }, () => {
  test('shows the table from its pointer file; ← goes to the project\'s connection tab', async () => {
    const p = await openTab()
    assert.equal(await rowCount(p), 30)
    assert.equal(await p.$('#back'), null)
    const before = harness.state.editorOpens.length
    await p.click('#toList')
    const open = await editorOpened(before)
    assert.equal(open[0].path, `.ork-db/${PROJECT}/DB.dbtab`)
    assert.match(await text(p), new RegExp(`${PROJECT} · postgres`))
    await p.close()
  })

  test('database tab (Ctrl+Opt+D): filter, Enter opens the first match in a new tab', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: PROJECT }))}`)
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    assert.equal(await p.evaluate(() => document.activeElement?.id), 'tableFilter', 'filter is focused')
    const before = harness.state.editorOpens.length
    await p.keyboard.type(TABLE)
    await p.keyboard.press('Enter')
    // In place: the same tab now shows the table, ← goes back to the list
    await p.waitForSelector('#gridwrap tbody tr', { timeout: 20000 })
    assert.equal(harness.state.editorOpens.length, before, 'no new tab')
    await p.click('#toList')
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`)
    // Cmd+Enter: a separate tab, on purpose
    await p.focus('#tableFilter')
    await p.keyboard.down('Meta'); await p.keyboard.press('Enter'); await p.keyboard.up('Meta')
    const open = await editorOpened(before)
    assert.equal(open[0].path, `.ork-db/${PROJECT}/DB · ${TABLE}.dbtab`)
    await p.close()
  })

  test('connection tab ("+" / Ctrl+Opt+D) with one connection goes straight to its tables', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: null }))}`)
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    assert.equal(await p.$('#pickerBack'), null, 'nothing to go back to')
    await p.close()
  })

  test('connection tab lists only this project\'s connections when there are several', async () => {
    const info = await harness.call('db.info', { project: PROJECT })
    const { id } = await harness.call('profiles.save', {
      profile: { name: 'second db', type: 'postgres', host: '127.0.0.1', port: info.port, user: 'db', database: 'db', readOnly: true, scope: PROJECT },
      password: 'db'
    })
    const { id: otherId } = await harness.call('profiles.save', {
      profile: { name: 'foreign', type: 'postgres', host: '127.0.0.1', port: info.port, user: 'db', database: 'db', readOnly: true, scope: 'other-project' },
      password: 'db'
    })
    try {
      const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: null }))}`)
      await p.waitForSelector(`.item[data-project="@${id}"]`, { timeout: 30000 })
      const values = await p.$$eval('.item[data-project]', (els) => els.map((e) => e.dataset.project))
      assert.deepEqual(values, [PROJECT, `@${id}`], 'own DDEV project and own profile, not other projects')
      await p.click('#pickerAll')
      await p.waitForSelector(`.item[data-project="@${otherId}"]`)
      await p.click('#pickerAll')
      await p.click(`.item[data-project="@${id}"]`)
      await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
      await p.click('#pickerBack')
      await p.waitForSelector(`.item[data-project="${PROJECT}"]`)
      await p.close()
    } finally {
      await harness.call('profiles.delete', { id })
      await harness.call('profiles.delete', { id: otherId })
    }
  })

  test('a broken pointer file explains itself', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent('{nope')}`)
    await waitText(p, 'This is not a valid Ork DB table file')
    await p.close()
  })

  test('search, WHERE, sort and paging', async () => {
    const p = await openTab()
    await p.type('#search', 'product 12')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 1)
    await p.$eval('#search', (el) => { el.value = '' })
    await p.type('#search', ' ')
    await p.keyboard.press('Backspace')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 30)
    await p.type('#where', 'qty > 25')
    await p.keyboard.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 5)
    await p.$eval('#where', (el) => { el.value = 'nope >' })
    await p.click('#applyWhere')
    await p.waitForSelector('.error')
    await p.$eval('#where', (el) => { el.value = '' })
    await p.click('#applyWhere')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 30)
    await p.click('#gridwrap th[data-sort="2"]')
    // The grid redraws after each sort: wait for it before the second click
    await p.waitForFunction(() => document.querySelector('#gridwrap th[data-sort="2"]')?.textContent.includes('▲') && !document.querySelector('#gridwrap .empty'))
    await p.click('#gridwrap th[data-sort="2"]')
    await p.waitForFunction(() => document.querySelector('#gridwrap td[data-r="0"][data-c="2"]')?.textContent === '30')
    await p.select('#pageSize', '50')
    await p.close()
  })

  test('text typed while rows load is not lost', async () => {
    const p = await openTab()
    await p.type('#where', 'id < 10')
    await p.click('#reload')
    await p.waitForSelector('#gridwrap tbody tr')
    assert.equal(await p.$eval('#where', (el) => el.value), 'id < 10')
    await p.close()
  })

  test('inline edits with Polish text and NULL commit with Cmd+S', async () => {
    const p = await openTab()
    await editCell(p, '0', 'name', 'zażółć gęślą jaźń')
    const ci = 3
    await p.click(`#gridwrap td[data-r="1"][data-c="${ci}"]`, { count: 2 })
    await p.waitForSelector('#cellEditor')
    await p.keyboard.down('Meta'); await p.keyboard.press('Backspace'); await p.keyboard.up('Meta')
    await editCell(p, '1', 'note', 'a note')
    await waitText(p, 'Submit (2)')
    await p.keyboard.down('Meta'); await p.keyboard.press('s'); await p.keyboard.up('Meta')
    await waitText(p, 'Submitted: 2 updated')
    const r = await sql(`SELECT name, note FROM ${TABLE} WHERE id IN (1, 2) ORDER BY id`)
    assert.deepEqual(r.rows, [['zażółć gęślą jaźń', null], ['product 2', 'a note']])
    await p.close()
  })

  test('a failing batch rolls back everything and keeps the edits pending', async () => {
    const p = await openTab()
    await editCell(p, '3', 'name', 'should not be saved')
    await editCell(p, '4', 'qty', 'abc')
    await p.click('#submit')
    await waitText(p, 'Nothing was saved')
    await waitText(p, 'Submit (2)')
    await p.click('#gridwrap th[data-sort="1"]')
    await waitText(p, 'You have pending changes')
    await p.click('#revert')
    const r = await sql(`SELECT name FROM ${TABLE} WHERE id = 4`)
    assert.equal(r.rows[0][0], 'product 4')
    await p.close()
  })

  test('record view: new row with defaults and deleting a row', async () => {
    const p = await openTab()
    await p.click('#addRow')
    await p.waitForSelector('textarea[data-field="1"]')
    assert.equal(await p.$eval('textarea[data-field="2"]', (el) => el.placeholder), 'DEFAULT')
    await p.$eval('textarea[data-field="1"]', (el) => { el.value = 'from record' })
    await p.$eval('textarea[data-field="1"]', (el) => el.dispatchEvent(new Event('change', { bubbles: true })))
    await p.click('#recordBack')
    await p.click('#gridwrap td[data-record="5"]')
    await p.click('#toggleDelete')
    await waitText(p, 'Restore')
    await p.click('#submit')
    await waitText(p, '1 inserted, 1 deleted')
    const r = await sql(`SELECT (SELECT qty FROM ${TABLE} WHERE name = 'from record'), (SELECT count(*) FROM ${TABLE} WHERE id = 6)`)
    assert.deepEqual(r.rows, [['7', '0']])
    await p.close()
  })

  test('a clipped value is fetched whole before editing', async () => {
    const p = await openTab()
    await p.waitForSelector('#gridwrap td.clipped')
    await p.click('#gridwrap td[data-r="2"][data-c="3"]', { count: 2 })
    await p.waitForFunction(() => document.querySelector('#cellEditor')?.value.length === 3600)
    await p.keyboard.press('Escape')
    await p.close()
  })
})

describe('0.3: keyboard, structure, connections', { skip: SKIP }, () => {
  test('table list: arrows move, Enter opens, → shows the structure tree', async () => {
    const p = await page(harness.url)
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    await p.type('#tableFilter', 'zz_ddevdb_ui')
    await p.waitForFunction(() => document.querySelectorAll('#tableList .item').length >= 1)
    await p.keyboard.press('ArrowRight')
    await p.waitForFunction(() => document.querySelector('.tree')?.innerText.includes('qty'), { timeout: 20000 })
    assert.match(await text(p, '.tree'), /🔑\s*id/)
    await p.keyboard.press('ArrowLeft')
    await p.waitForFunction(() => !document.querySelector('.tree'))
    const before = harness.state.editorOpens.length
    await p.keyboard.press('Enter')
    const open = await editorOpened(before)
    assert.equal(open[0].path, `.ork-db/${PROJECT}/DB.dbtab`, 'Enter shows it in the project DB tab')
    await p.close()
  })

  test('tab: Structure shows columns, indexes and keys', async () => {
    const p = await openTab()
    await p.click('#modeStructure')
    // Section titles are upper-cased by CSS: read textContent
    await p.waitForFunction(() => document.querySelector('.structure')?.textContent.includes('Columns (4)'), { timeout: 20000 })
    const body = await p.$eval('.structure', (el) => el.textContent)
    assert.match(body, /Indexes \(1\)/)
    assert.match(body, /nextval/)
    await p.click('#modeData')
    await p.waitForSelector('#gridwrap tbody tr')
    await p.close()
  })

  test('Cmd+F focuses the table filter and the data search', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: PROJECT }))}`)
    await p.waitForSelector('#tableList .item', { timeout: 30000 })
    await p.evaluate(() => document.activeElement?.blur())
    await p.keyboard.down('Meta'); await p.keyboard.press('f'); await p.keyboard.up('Meta')
    assert.equal(await p.evaluate(() => document.activeElement?.id), 'tableFilter')
    await p.close()
    const t = await openTab()
    await t.keyboard.down('Meta'); await t.keyboard.press('f'); await t.keyboard.up('Meta')
    assert.equal(await t.evaluate(() => document.activeElement?.id), 'search')
    await t.evaluate(() => document.activeElement?.blur())
    await t.keyboard.press('/')
    assert.equal(await t.evaluate(() => document.activeElement?.id), 'search', '"/" works where Orca keeps Cmd+F')
    assert.equal(await t.$eval('#search', (el) => el.value), '', '"/" is not typed into the field')
    await t.close()
  })

  test('a click anywhere in the table list puts the cursor in the search', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: PROJECT }))}`)
    await p.waitForSelector('#tableList .item', { timeout: 30000 })
    await p.evaluate(() => document.activeElement?.blur())
    await p.click('.hint')
    await p.waitForFunction(() => document.activeElement?.id === 'tableFilter')
    await p.close()
  })


  test('the SQL editor above the table list takes typing, Enter, arrows and "/" (the list does not steal them)', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: PROJECT }))}`)
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    await p.waitForSelector('.sqlbox .cm-content')
    await p.click('.sqlbox .cm-content')
    await new Promise((r) => setTimeout(r, 300))
    await p.keyboard.type('select 1')
    assert.equal(await p.evaluate(() => window.__sqlEditor.getText()), 'select 1')
    assert.equal(await p.$eval('#tableFilter', (el) => el.value), '')
    // Enter, arrows and "/" are the editor's: no table opens, the list cursor stays, the search stays empty
    const before = harness.state.editorOpens.length
    await p.keyboard.press('ArrowDown')
    await p.keyboard.press('Enter')
    await p.keyboard.type('/ 2')
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(harness.state.editorOpens.length, before, 'no table opened')
    assert.equal(await p.$('#gridwrap'), null, 'still the table list')
    assert.equal(await p.evaluate(() => window.__sqlEditor.getText()), 'select 1\n/ 2')
    assert.equal(await p.$eval('#tableFilter', (el) => el.value), '')
    await p.close()
  })
  test('a pointer naming a table shows it in the DB tab (panel click)', async () => {
    const doc = JSON.stringify({ kind: 'database', project: PROJECT, table: { schema: 'public', name: TABLE, kind: 'table', estimatedRows: 30 }, at: 1 })
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(doc)}`)
    await p.waitForSelector('#gridwrap tbody tr', { timeout: 30000 })
    assert.ok(await p.$('#toList'))
    await p.close()
  })

  test('grid: arrows move the selected cell', async () => {
    const p = await openTab()
    await p.click('#gridwrap td[data-r="0"][data-c="1"]')
    await p.keyboard.press('ArrowDown')
    await p.keyboard.press('ArrowRight')
    assert.ok(await p.$('#gridwrap td.sel[data-r="1"][data-c="2"]'), 'selection moved down and right')
    await p.close()
  })

  test('connections: create a read-only profile, test it, and it cannot edit', async () => {
    const info = await harness.call('db.info', { project: PROJECT })
    const p = await page(harness.url)
    await p.waitForSelector('#tableList .item', { timeout: 30000 })
    await p.click('.tab[data-tab="conns"]')
    await p.click('#connNew')
    // One step per field: the panel may re-render between a lookup and typing (workspace events)
    const fill = (id, v) => p.evaluate((i, val) => {
      const el = document.querySelector(`#cf-${i}`)
      el.value = val
      el.dispatchEvent(new Event('input', { bubbles: true }))
    }, id, v)
    await fill('name', 'local ro')
    await fill('host', '127.0.0.1')
    await fill('port', String(info.port))
    await fill('database', 'db')
    await fill('user', 'db')
    await fill('password', 'db')
    assert.equal(await p.$eval('#cf-readOnly', (el) => el.checked), true, 'read-only is the default')
    await p.waitForFunction(() => document.querySelector('.security')?.textContent.includes('macOS keychain'))
    await fill('host', 'db.example.com')
    await p.click('#connSave')
    await waitText(p, 'unencrypted')
    await fill('host', '127.0.0.1')
    await p.click('#connTest')
    await waitText(p, 'Connected in')
    await p.click('#connSave')
    await p.waitForFunction(() => document.querySelector('#project').selectedOptions[0]?.textContent.includes('local ro'), { timeout: 30000 })
    await waitText(p, 'read-only', '#conn')
    const profile = (await harness.call('profiles.list'))[0]
    assert.equal(profile.scope, PROJECT)
    assert.equal(harness.state.secrets.get(`password:${profile.id}`), 'db')
    await p.close()

    const t = await page(`${harness.url}/table.html?doc=${encodeURIComponent(pointer({ project: `@${profile.id}` }))}`)
    await t.waitForSelector('#gridwrap tbody tr', { timeout: 30000 })
    assert.match(await text(t), /read-only: connection/)
    await t.click('#gridwrap td[data-r="0"][data-c="1"]', { count: 2 })
    assert.equal(await t.$('#cellEditor'), null, 'no editing on a read-only connection')
    assert.equal(await t.$('#addRow'), null)
    await t.close()
    await harness.call('profiles.delete', { id: profile.id })
  })
})

describe('0.4: SQL editor, foreign keys, copy as, colours', { skip: SKIP }, () => {
  test('SQL editor highlights, completes table names and runs with Cmd+Enter', async () => {
    const p = await page(harness.url)
    await p.waitForSelector('#tableList .item', { timeout: 30000 })
    await p.click('.tab[data-tab="sql"]')
    await p.waitForSelector('.cm-content')
    // Completion needs the schema, loaded after the tables
    await new Promise((r) => setTimeout(r, 1500))
    await p.click('.cm-content')
    await p.evaluate(() => window.__sqlEditor.setText(''))
    await p.keyboard.type(`select name from ${TABLE.slice(0, -3)}`)
    await p.waitForFunction((t) => document.querySelector('.cm-tooltip-autocomplete')?.textContent.includes(t), { timeout: 10000 }, TABLE)
    await p.keyboard.press('Escape')
    await p.evaluate((t) => window.__sqlEditor.setText(`select name from ${t} where id = 2`), TABLE)
    // Highlighting comes from the parser, a moment after the text changes
    await p.waitForSelector('.cm-content .cm-line span', { timeout: 5000 })
    await p.click('.cm-content')
    await p.keyboard.down('Meta'); await p.keyboard.press('Enter'); await p.keyboard.up('Meta')
    await waitText(p, 'product 2')
    await p.close()
  })

  test('foreign key: ↗ opens the referenced row, ← goes back', async () => {
    const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(pointer({ table: `${TABLE}_ref` }))}`)
    await p.waitForSelector('td.fk .fk-link', { timeout: 30000 })
    await p.click('td.fk .fk-link')
    await p.waitForFunction((t) => document.querySelector('.title')?.textContent === t, {}, TABLE)
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 1)
    assert.equal(await p.$eval('#where', (el) => el.value), '"id" = \'7\'')
    await p.click('#toList')
    await p.waitForFunction((t) => document.querySelector('.title')?.textContent === t, {}, `${TABLE}_ref`)
    await p.close()
  })

  test('record view lists the rows pointing at this row', async () => {
    const p = await openTab()
    await p.type('#where', 'id = 7')
    await p.keyboard.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 1)
    await p.click('#gridwrap td[data-record="0"]')
    await p.waitForSelector('[data-ref="0"]', { timeout: 20000 })
    await p.click('[data-ref="0"]')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 2, { timeout: 20000 })
    await p.close()
  })

  test('copy as INSERT / JSON from a shift-selected range, Cmd+C as TSV', async () => {
    const p = await openTab()
    // Rows 3 and 4: earlier tests edit rows 1 and 2
    await p.click('#gridwrap td[data-r="2"][data-c="1"]')
    await p.keyboard.down('Shift'); await p.click('#gridwrap td[data-r="3"][data-c="2"]'); await p.keyboard.up('Shift')
    assert.equal(await p.$$eval('td.inrange', (x) => x.length), 4)
    await p.keyboard.down('Meta'); await p.keyboard.press('c'); await p.keyboard.up('Meta')
    assert.equal(await p.evaluate(() => window.__lastCopy), 'product 3\t3\nproduct 4\t4')
    await p.select('#copyAs', 'insert')
    await waitText(p, 'Copied 2 rows as INSERT')
    const insert = await p.evaluate(() => window.__lastCopy)
    assert.match(insert, new RegExp(`^INSERT INTO "public"."${TABLE}" \\("id", "name", "qty", "note"\\) VALUES`))
    assert.equal((insert.match(/\('/g) ?? []).length, 2)
    await p.select('#copyAs', 'json')
    const json = JSON.parse(await p.evaluate(() => window.__lastCopy))
    assert.deepEqual(json.map((r) => r.name), ['product 3', 'product 4'])
    await p.close()
  })

  test('a production profile shows its colour and banner', async () => {
    const info = await harness.call('db.info', { project: PROJECT })
    const { id } = await harness.call('profiles.save', {
      profile: { name: 'prod copy', type: 'postgres', host: '127.0.0.1', port: info.port, user: 'db', database: 'db', readOnly: true, scope: PROJECT, color: 'red', production: true },
      password: 'db'
    })
    try {
      const p = await page(`${harness.url}/table.html?doc=${encodeURIComponent(pointer({ project: `@${id}` }))}`)
      await p.waitForSelector('.prod-banner', { timeout: 30000 })
      assert.match(await text(p, '.prod-banner'), /PRODUCTION · prod copy · read-only/)
      assert.equal(await p.evaluate(() => document.body.dataset.color), 'red')
      await p.close()
    } finally {
      await harness.call('profiles.delete', { id })
    }
  })
})

describe('0.4: tab state and SQL in the tab', { skip: SKIP }, () => {
  const dbDoc = (extra = {}) => `${harness.url}/table.html?doc=${encodeURIComponent(JSON.stringify({ kind: 'database', project: PROJECT, tab: 'persist-test', ...extra }))}`

  test('coming back to a tab restores its table, filter and pending edits', async () => {
    const p = await page(dbDoc(), { ns: 'persist' })
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    await p.click(`#tableList .item[data-name="${TABLE}"]`)
    await p.waitForSelector('#gridwrap tbody tr')
    await p.type('#where', 'qty > 25')
    await p.keyboard.press('Enter')
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 5)
    await editCell(p, '0', 'name', 'unsaved')
    await waitText(p, 'Submit (1)')
    await new Promise((r) => setTimeout(r, 600)) // the state is saved shortly after a change
    // Orca reloads the page when the tab comes back into view
    await p.reload()
    await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 5, { timeout: 30000 })
    assert.equal(await p.$eval('.title', (el) => el.textContent), TABLE)
    assert.equal(await p.$eval('#where', (el) => el.value), 'qty > 25')
    await waitText(p, 'Submit (1)')
    assert.match(await text(p, '#gridwrap'), /unsaved/)
    // The tab refreshes in the background after painting the saved screen: click in one step
    await p.evaluate(() => document.querySelector('#revert').click())
    await p.close()
  })

  test('a reloaded tab paints its last screen at once, before the database answers', async () => {
    const p = await page(dbDoc(), { ns: 'paint' })
    await p.waitForSelector(`#tableList .item[data-name="${TABLE}"]`, { timeout: 30000 })
    await p.click(`#tableList .item[data-name="${TABLE}"]`)
    await p.waitForSelector('#gridwrap tbody tr')
    await new Promise((r) => setTimeout(r, 600))
    harness.state.delays = { 'db.rows': 3000, 'db.info': 3000, 'db.tables': 3000 }
    try {
      await p.reload()
      // The database answers only after 3 s: rows on screen after 1 s came from the saved screen
      await new Promise((r) => setTimeout(r, 1000))
      assert.equal(await p.$$eval('#gridwrap tbody tr', (x) => x.length), 30, 'rows painted from the saved screen')
      assert.equal(await p.$('.empty'), null, 'no "Loading…" flash')
    } finally {
      harness.state.delays = {}
    }
    await p.close()
  })

  test('a big table (page above Orca\'s 64 KB storage limit) is still restored', async () => {
    // 300 rows of eight long text columns: a page of 100 is far above 64 KB, even cut for the cache
    const BIG = `${TABLE}_big`
    await sql(`CREATE TABLE ${BIG} (id serial PRIMARY KEY, ${[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `c${i} text`).join(', ')});
      INSERT INTO ${BIG} (${[1, 2, 3, 4, 5, 6, 7, 8].map((i) => `c${i}`).join(', ')})
        SELECT ${[1, 2, 3, 4, 5, 6, 7, 8].map(() => `'a ' || g || repeat('z', 900)`).join(', ')} FROM generate_series(1, 300) g;`)
    try {
      const p = await page(dbDoc({ tab: 'big-table' }), { ns: 'big' })
      await p.waitForSelector(`#tableList .item[data-name="${BIG}"]`, { timeout: 30000 })
      await p.click(`#tableList .item[data-name="${BIG}"]`)
      await p.waitForFunction(() => document.querySelectorAll('#gridwrap tbody tr').length === 100, { timeout: 30000 })
      await p.type('#search', 'a')
      await new Promise((r) => setTimeout(r, 1500))
      await p.reload()
      await p.waitForFunction((t) => document.querySelector('.title')?.textContent === t, { timeout: 30000 }, BIG)
      assert.equal(await p.$eval('#search', (el) => el.value), 'a')
      await p.waitForSelector('#gridwrap tbody tr', { timeout: 30000 })
      await p.close()
    } finally {
      await sql(`DROP TABLE IF EXISTS ${BIG}`).catch(() => undefined)
    }
  })

  test('a newer request from the panel wins over the saved state', async () => {
    const p = await page(dbDoc({ table: { schema: 'public', name: `${TABLE}_ref`, kind: 'table', estimatedRows: 3 }, project: PROJECT, at: Date.now() + 60000 }), { ns: 'persist' })
    await p.waitForFunction((t) => document.querySelector('.title')?.textContent === t, { timeout: 30000 }, `${TABLE}_ref`)
    await p.close()
  })

  test('SQL box in the tab: the result takes the grid\'s place until closed', async () => {
    const p = await openTab()
    await p.waitForFunction(() => window.__sqlEditor && document.querySelector('.sqlbox .cm-editor'))
    await p.evaluate((t) => window.__sqlEditor.setText(`select count(*) as how_many from ${t}`), TABLE)
    await p.click('#runSql')
    await p.waitForSelector('.sqlresult')
    await waitText(p, 'how_many', '.sqlresult')
    assert.equal(await p.$('#gridwrap'), null)
    await p.click('#sqlClose')
    await p.waitForSelector('#gridwrap tbody tr')
    await p.close()
  })

  test('coming back to a tab keeps the SQL result, not the whole table', async () => {
    const p = await page(dbDoc({ tab: 'sql-result' }), { ns: 'sqlres' })
    await p.waitForFunction(() => window.__sqlEditor && document.querySelector('.sqlbox .cm-editor'), { timeout: 30000 })
    await p.evaluate((t) => window.__sqlEditor.setText(`select * from ${t} where qty > 25`), TABLE)
    await p.click('#runSql')
    await p.waitForFunction(() => document.querySelectorAll('.sqlresult tbody tr').length === 5, { timeout: 30000 })
    await new Promise((r) => setTimeout(r, 600))
    await p.reload()
    await p.waitForFunction(() => document.querySelectorAll('.sqlresult tbody tr').length === 5, { timeout: 30000 })
    assert.equal(await p.$('#tableList'), null, 'the result, not the table list')
    // Closed result stays closed after the next return
    await p.evaluate(() => document.querySelector('#sqlClose').click())
    await new Promise((r) => setTimeout(r, 600))
    await p.reload()
    await p.waitForSelector('#tableList', { timeout: 30000 })
    assert.equal(await p.$('.sqlresult'), null)
    await p.close()
  })
  test('typed SQL belongs to its tab: a reload keeps it, a new tab starts empty', async () => {
    const editorReady = () => window.__sqlEditor && document.querySelector('.sqlbox .cm-editor')
    const typed = `select name from ${TABLE} where note is null`
    const ns = `sqltext-${process.pid}`
    const p = await page(dbDoc({ tab: 'sql-text-a' }), { ns })
    await p.waitForFunction(editorReady, { timeout: 30000 })
    await p.evaluate((q) => window.__sqlEditor.setText(q), typed)
    await tabSaved(p, ns, 'sql-text-a', typed)
    await p.reload()
    await p.waitForFunction((q) => window.__sqlEditor?.getText() === q, { timeout: 30000 }, typed)
    // Another tab of the same project, same storage: nothing carried over
    const other = await page(dbDoc({ tab: 'sql-text-b' }), { ns })
    await other.waitForFunction(editorReady, { timeout: 30000 })
    await other.waitForSelector('#tableList', { timeout: 30000 })
    assert.equal(await other.evaluate(() => window.__sqlEditor.getText()), '')
    await other.close()
    await p.close()
  })

  test('a newer request to a tab (a table picked in the panel) keeps the SQL typed in it', async () => {
    const typed = `select count(*) from ${TABLE}`
    const ns = `sqlkept-${process.pid}`
    const p = await page(dbDoc({ tab: 'sql-kept' }), { ns })
    await p.waitForFunction(() => window.__sqlEditor && document.querySelector('.sqlbox .cm-editor'), { timeout: 30000 })
    await p.evaluate((q) => window.__sqlEditor.setText(q), typed)
    await tabSaved(p, ns, 'sql-kept', typed)
    await p.close()
    const table = { schema: 'public', name: TABLE, kind: 'table', estimatedRows: 30 }
    const q = await page(dbDoc({ tab: 'sql-kept', table, at: Date.now() + 60000 }), { ns })
    await q.waitForSelector('#gridwrap tbody tr', { timeout: 30000 })
    await q.waitForFunction((t) => window.__sqlEditor?.getText() === t, { timeout: 30000 }, typed)
    await q.close()
  })
})
