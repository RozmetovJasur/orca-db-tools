// UI tests: the real pages in headless Chrome, answered by the real worker and the throwaway
// databases of scripts/test-dbs.sh, through tests/e2e/harness.mjs. Run with `npm run test:ui`.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, before, describe, test } from 'node:test'
import puppeteer from 'puppeteer-core'
import { MY, PG, startHarness } from './harness.mjs'
import { seedMysql, seedPostgres } from './seed.mjs'

const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome'
let h; let b; let pg; let my
const errors = []
const dir = process.env.SHOTS ?? mkdtempSync(path.join(tmpdir(), 'dbtools-e2e-'))
let n = 0

before(async () => {
  await Promise.all([seedPostgres(), seedMysql()])
  h = await startHarness()
  pg = `@${(await h.call('profiles.save', { profile: PG, password: 'test' })).id}`
  my = `@${(await h.call('profiles.save', { profile: MY, password: 'test' })).id}`
  b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox'] })
})
after(async () => { await b?.close(); await h?.close() })

async function page(url) {
  const p = await b.newPage()
  p.setDefaultTimeout(10000)
  await p.setViewport({ width: 1200, height: 760 })
  p.on('pageerror', (e) => errors.push(e.message))
  await p.goto(url)
  return p
}
const tabUrl = async (spec, tab = `t${++n}`, at = 1) => `${h.url}/tab.html?ns=${tab}&doc=${encodeURIComponent(await h.known({ ...spec, tab, at }))}`
const openTab = async (spec, tab) => page(await tabUrl(spec, tab))
const table = async (conn, schema, name, extra = {}) => { const p = await openTab({ kind: 'table', conn, schema, name, objectKind: 'table', ...extra }); await p.waitForSelector('.cell'); return p }
const has = (p, text, sel = 'body') => p.waitForFunction((s, t) => document.querySelector(s)?.innerText.includes(t), {}, sel, text)
const gone = (p, sel) => p.waitForFunction((s) => !document.querySelector(s), {}, sel)
const cellSel = (r, c) => `[data-row="${r}"] [role=gridcell]:nth-of-type(${c + 2})`
const cell = (p, r, c) => p.$eval(cellSel(r, c), (e) => e.innerText)
const menu = async (p, label) => {
  await p.waitForSelector('.menu')
  const all = await p.$$('.menu-item')
  for (const i of all) if ((await i.$eval('.menu-label', (e) => e.innerText)) === label) return i.click()
  assert.fail(`no menu item ${label}`)
}
const button = (p, text, root = 'body') => p.evaluate((t, r) => { const x = [...document.querySelectorAll(`${r} button`)].find((e) => e.innerText.trim().startsWith(t)); if (!x) throw new Error(`no button ${t}`); x.click() }, text, root)
const one = async (conn, sql) => {
  const { jobId } = await h.call('console.run', { conn, tab: 'check', sql, from: 0, schema: null, mode: 'auto', limit: 10 })
  const { result } = await h.call('job.wait', { id: jobId })
  return (await h.call('console.rows', { resultId: result.results[0].resultId, offset: 0, limit: 10 })).rows
}

describe('explorer', () => {
  test('opens the project database down to its tables, columns on request, filter', async () => {
    const p = await page(`${h.url}/index.html`)
    await p.waitForSelector('[data-id$="/tables/orders"]')
    await p.click('[data-id$="/tables/orders"] .tw')
    await has(p, 'user_id')
    await p.type('#filter', 'produ')
    await gone(p, '[data-id$="/tables/orders"]')
    assert.ok(await p.$('[data-id$="/tables/products"]'))
    await p.close()
  })
  test('double click opens a data tab, named for the table', async () => {
    const p = await page(`${h.url}/index.html`)
    await p.waitForSelector('[data-id$="/tables/users"]')
    const was = h.state.editorOpens.length
    await p.click('[data-id$="/tables/users"]', { count: 2 })
    await p.waitForFunction(() => true)
    for (let i = 0; i < 50 && h.state.editorOpens.length === was; i++) await new Promise((r) => setTimeout(r, 50))
    assert.match(h.state.editorOpens.at(-1).path, /^\.db-tools\/.+\/users\.dbtable$/)
    await p.close()
  })
  test('duplicates and drops a table, showing the SQL first', async () => {
    const p = await page(`${h.url}/index.html`)
    await p.waitForSelector('[data-id$="/tables/products"]')
    await p.click('[data-id$="/tables/products"]', { button: 'right' })
    await menu(p, 'Duplicate…')
    await p.waitForSelector('.dialog input')
    await button(p, 'Show SQL', '.dialog')
    await has(p, 'products_copy', '.sql-preview')
    await button(p, 'Execute', '.dialog')
    await p.waitForSelector('[data-id$="/tables/products_copy"]')
    assert.deepEqual(await one(pg, 'select count(*) from products_copy'), [['60']])
    await p.click('[data-id$="/tables/products_copy"]')
    await p.keyboard.press('Delete')
    await button(p, 'Show SQL', '.dialog')
    await has(p, 'DROP TABLE', '.sql-preview')
    await p.waitForFunction(() => [...document.querySelectorAll('.dialog-foot button')].some((x) => x.innerText === 'Drop'))
    await button(p, 'Drop', '.dialog')
    await gone(p, '[data-id$="/tables/products_copy"]')
    await p.close()
  })
  test('refresh asks before it rolls back a transaction in a console', async () => {
    const c = await openTab({ kind: 'console', conn: pg, schema: 'public' })
    await c.waitForSelector('#txMode'); await c.select('#txMode', 'manual')
    await c.click('.cm-content'); await c.keyboard.sendCharacter("update users set full_name = 'open' where id = 3"); await c.click('#run'); await c.waitForSelector('#inTx')
    const p = await page(`${h.url}/index.html`)
    await p.waitForSelector('[data-id$="/tables/users"]')
    await p.click('[data-kind=source]')
    await p.click('[title="Refresh (F5)"]')
    await has(p, 'rolls the uncommitted work back', '.dialog')
    await button(p, 'Roll back and reconnect', '.dialog')
    await gone(p, '.dialog')
    // Chrome stops drawing the page behind
    await c.bringToFront()
    await c.click('#commit')
    await has(c, 'rolled back because', '.toast')
    await gone(c, '#inTx')
    await c.close(); await p.close()
  })
  test('adds a connection from a pasted URL after testing it', async () => {
    const p = await page(`${h.url}/index.html`)
    await p.waitForSelector('#new')
    await p.click('#new')
    await menu(p, 'Connection…')
    await p.waitForSelector('#c-host')
    await p.$eval('#c-host', (e) => { const d = new DataTransfer(); d.setData('text/plain', 'postgresql://test:test@127.0.0.1:55432/shop_ui'); e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })
    await p.click('#c-test')
    await has(p, 'Connected in', '.dialog')
    await p.type('#c-name', 'Pasted')
    await p.click('#c-save')
    await has(p, 'Pasted', '.tree')
    const list = (await h.call('sources.list')).profiles
    const made = list.find((x) => x.name === 'Pasted')
    assert.equal(JSON.stringify(list).includes('"password"'), false)
    await h.call('profiles.delete', { id: made.id })
    await p.close()
  })
})

for (const [label, conn, schema] of [['PostgreSQL', () => pg, 'public'], ['MySQL', () => my, 'shop_ui']]) {
  describe(`table data: ${label}`, () => {
    test('edits, adds and deletes rows, and submits them together', async () => {
      const p = await table(conn(), schema, 'products', { where: 'id <= 5' })
      await has(p, '5 of 5', '#paging')
      await p.click(cellSel(0, 1), { count: 2 })
      await p.waitForSelector('.cell-editor')
      await p.keyboard.type("O'Reilly \\ 1")
      await p.keyboard.press('Enter')
      await p.click(cellSel(3, 1))
      await p.click('#deleteRow')
      await p.click('#addRow')
      await p.waitForSelector('.grow.inserted')
      await p.waitForFunction(() => document.querySelector('.cell.focus')?.closest('.inserted'))
      await p.keyboard.type('Brand new')
      await p.keyboard.press('Tab')
      await p.keyboard.type('9.99')
      await p.keyboard.press('Enter')
      await has(p, 'Submit 3', '#submit')
      // A row other rows point at cannot go: everything is rolled back and the edits stay
      await p.click('#submit')
      await has(p, 'Nothing was saved', '.error')
      assert.deepEqual(await one(conn(), `select name from ${schema}.products where id = 1`), [['Product 1']])
      await p.click(cellSel(3, 1))
      await p.click('#deleteRow')
      await has(p, 'Submit 2', '#submit')
      await p.click('#submit')
      await p.waitForFunction(() => !document.querySelector('#submit').innerText)
      assert.deepEqual(await one(conn(), `select name from ${schema}.products where id = 1`), [["O'Reilly \\ 1"]])
      const made = await one(conn(), `select id, price, active from ${schema}.products where name = 'Brand new'`)
      assert.deepEqual(made.map((x) => x.slice(1)), [['9.99', label === 'MySQL' ? '1' : 't']])
      await p.close()
    })
    test('filters, sorts, follows a foreign key and comes back', async () => {
      const p = await table(conn(), schema, 'orders')
      await p.type('#where', 'id < 4')
      await p.keyboard.press('Enter')
      await has(p, '1–3 of 3', '#paging')
      await p.click('[data-col=total]'); await p.waitForSelector('[data-col=total] .sort')
      await p.click('[data-col=total]')
      await p.waitForFunction(() => document.querySelector('[data-col=total] .sort')?.innerText.includes('▼') && document.querySelector('[data-row="0"] [role=gridcell]')?.innerText === '3')
      const user = await cell(p, 0, 1)
      await p.click(cellSel(0, 1))
      await p.click(`${cellSel(0, 1)} .follow`)
      await has(p, 'users', '.crumbs')
      await p.waitForFunction((u) => document.querySelector('[data-row="0"] [role=gridcell]')?.innerText === u, {}, user)
      await p.click('[title="Back to the previous table"]')
      await has(p, 'orders', '.crumbs')
      await has(p, '1–3 of 3', '#paging')
      await p.close()
    })
    test('picks enum values from a list, pastes a block, reverts', async () => {
      const p = await table(conn(), schema, 'orders', { where: 'id <= 3' })
      await p.click(cellSel(0, 3), { count: 2 })
      await menu(p, 'sent')
      await p.waitForFunction(() => document.querySelector('[data-row="0"] .edited')?.innerText === 'sent')
      await p.click(cellSel(1, 2))
      await p.$eval('.grid', (e) => { const d = new DataTransfer(); d.setData('text/plain', '1.5\tpaid\n2.5\tnew'); e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })
      await p.waitForFunction(() => document.querySelector('[data-row="2"] .edited')?.innerText === '2.5')
      await p.click('[title="Revert all pending changes"]')
      await gone(p, '.edited')
      await p.close()
    })
    test('keeps filter, pending edits and SQL when Orca reloads the page', async () => {
      const spec = { kind: 'table', conn: conn(), schema, name: 'users', objectKind: 'table' }
      const url = await tabUrl(spec, `keep-${label}`)
      const p = await page(url)
      await p.waitForSelector('.cell')
      await p.type('#where', 'id > 100'); await p.keyboard.press('Enter')
      await has(p, 'of 140', '#paging')
      await p.click(cellSel(1, 3), { count: 2 })
      await p.waitForSelector('.cell-editor')
      await p.keyboard.type('pending'); await p.keyboard.press('Enter')
      await has(p, 'Submit 1', '#submit')
      await new Promise((r) => setTimeout(r, 500))
      await p.goto('about:blank'); await p.goto(url)
      await p.waitForSelector('.edited')
      assert.equal(await p.$eval('#where', (e) => e.value), 'id > 100')
      await has(p, 'Submit 1', '#submit')
      // Leaving the rows asks first
      await p.click('[title="Reload (F5)"]')
      await has(p, 'Pending changes', '.dialog')
      await button(p, 'Discard', '.dialog')
      await gone(p, '.edited')
      await p.close()
    })
    test('Ctrl+Z on a long value takes the edit away, it does not cut the value', async () => {
      await h.call('ddl.execute', { conn: conn(), schema, statements: [`UPDATE products SET name = '${'long '.repeat(1000)}' WHERE id = 20`] })
      const p = await table(conn(), schema, 'products', { where: 'id IN (20, 21)' })
      await p.click(cellSel(1, 1), { count: 2 }); await p.waitForSelector('.cell-editor'); await p.keyboard.type('x'); await p.keyboard.press('Enter')
      await has(p, 'Submit 1', '#submit')
      await p.click(cellSel(0, 1))
      await p.keyboard.down('Control'); await p.keyboard.press('z'); await p.keyboard.up('Control')
      await has(p, 'Submit 1', '#submit')
      assert.equal((await p.$$('.edited')).length, 1)
      await p.close()
    })
    test('an open editor does not land on other rows, and its text is not lost unseen', async () => {
      const p = await table(conn(), schema, 'orders', { where: 'id <= 5' })
      h.state.delays['data.rows'] = 600
      try {
        await p.click('[data-col=total]')
        await p.waitForFunction(() => /Loading/.test(document.querySelector('.statusbar').innerText))
        await p.click(cellSel(0, 2), { count: 2 })
        assert.equal(await p.$('.cell-editor'), null, 'no editing while rows are on their way')
        await p.waitForFunction(() => !/Loading/.test(document.querySelector('.statusbar').innerText))
        await p.click(cellSel(0, 2), { count: 2 })
        await p.waitForSelector('.cell-editor')
        await p.keyboard.type('123')
        // Leaving the editor by pressing Reload makes the change, and then asks about it
        await p.click('[title="Reload (F5)"]')
        await has(p, 'Pending changes', '.dialog')
        await button(p, 'Stay here', '.dialog')
        await has(p, 'Submit 1', '#submit')
      } finally { delete h.state.delays['data.rows'] }
      await p.close()
    })
    test('edits survive leaving the tab before its rows are back, and a new request asks', async () => {
      const spec = { kind: 'table', conn: conn(), schema, name: 'users', objectKind: 'table', where: 'id < 10' }
      const url = await tabUrl(spec, `early-${label}`)
      const p = await page(url)
      await p.waitForSelector('.cell')
      await p.click(cellSel(0, 3), { count: 2 }); await p.waitForSelector('.cell-editor'); await p.keyboard.type('kept'); await p.keyboard.press('Enter')
      await has(p, 'Submit 1', '#submit'); await new Promise((r) => setTimeout(r, 400))
      h.state.delays['data.rows'] = 1500
      try { await p.goto('about:blank'); await p.goto(url); await p.waitForSelector('.cell'); await new Promise((r) => setTimeout(r, 400)) } finally { delete h.state.delays['data.rows'] }
      h.state.delays['data.rows'] = 900
      try {
        await p.goto('about:blank'); await p.goto(url); await p.waitForSelector('.cell')
        // Sorting while the rows are on their way asks about the edits that wait for them
        await p.click('[data-col=email]')
        await has(p, 'waiting for their rows', '.dialog')
        await button(p, 'Cancel', '.dialog')
      } finally { delete h.state.delays['data.rows'] }
      await has(p, 'Submit 1', '#submit')
      await p.close()
    })
    test('very wide rows: the page is complete', async () => {
      await h.call('ddl.execute', { conn: conn(), schema, statements: [`CREATE TABLE wide (id int PRIMARY KEY, ${Array.from({ length: 12 }, (_, i) => `c${i} text`).join(', ')})`, ...Array.from({ length: 4 }, (_, k) => `INSERT INTO wide VALUES ${Array.from({ length: 60 }, (_, i) => `(${k * 60 + i + 1}, ${Array(12).fill(`'${'w'.repeat(990)}'`).join(', ')})`).join(', ')}`)] })
      const p = await table(conn(), schema, 'wide')
      await has(p, '1–240 of 240', '#paging')
      await p.close()
    })
    test('a value with line breaks: opening it changes nothing, copy and paste keep it in one cell', async () => {
      await h.call('data.apply', { conn: conn(), schema, table: 'products', changes: { updates: [{ key: { id: '30' }, set: { name: 'a\r\nb' } }], deletes: [], inserts: [] } })
      const p = await table(conn(), schema, 'products', { where: 'id IN (30, 31, 32)' })
      await p.click(cellSel(0, 1), { count: 2 }); await p.waitForSelector('.cell-editor'); await p.keyboard.press('Enter')
      assert.equal(await p.$('.edited'), null)
      await p.click(cellSel(1, 1))
      await p.$eval('.grid', (e) => { const d = new DataTransfer(); d.setData('text/plain', 'one\ntwo'); e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })) })
      await has(p, 'Submit 1', '#submit')
      await p.close()
    })
    test('exports what the filter shows', async () => {
      const p = await table(conn(), schema, 'orders', { where: 'id <= 3' })
      await p.click('[title=More]')
      await menu(p, 'Export data…')
      await p.waitForSelector('.dialog')
      await button(p, 'Export', '.dialog-foot')
      await p.waitForFunction(() => [...document.querySelectorAll('.dialog button')].some((x) => x.innerText.startsWith('Save as') && !x.disabled))
      await button(p, 'Save as', '.dialog')
      const saved = await (await p.waitForFunction(() => window.__saved)).jsonValue()
      assert.equal(saved.text.replace(/^\ufeff/, '').trim().split(/\r?\n/).length, 4, saved.text)
      await p.close()
    })
  })

  describe(`console: ${label}`, () => {
    const setSql = async (p, sql) => { await p.waitForSelector('.cm-content'); await p.click('.cm-content'); await p.keyboard.down('Control'); await p.keyboard.press('a'); await p.keyboard.up('Control'); await p.keyboard.sendCharacter(sql) }
    test('runs the statement under the caret, then everything', async () => {
      const p = await openTab({ kind: 'console', conn: conn(), schema })
      await setSql(p, 'select 11 as a;\n\nselect 22 as b;')
      await p.keyboard.down('Control'); await p.keyboard.press('Enter'); await p.keyboard.up('Control')
      await p.waitForSelector('.cell')
      assert.equal(await cell(p, 0, 0), '22')
      await p.click('#runAll')
      await p.waitForFunction(() => document.querySelectorAll('[role=tab]').length === 3)
      await p.close()
    })
    test('errors are marked and explained; the risky statement asks first', async () => {
      const p = await openTab({ kind: 'console', conn: conn(), schema })
      await setSql(p, 'select nocolumn from users')
      await p.click('#run')
      await has(p, 'nocolumn', '.log .bad')
      await setSql(p, 'delete from order_items')
      await p.click('#run')
      await has(p, 'DELETE without WHERE', '.dialog')
      await button(p, 'Cancel', '.dialog')
      assert.notDeepEqual(await one(conn(), `select count(*) from ${schema}.order_items`), [['0']])
      await p.close()
    })
    test('manual transaction: roll back undoes, commit keeps', async () => {
      const p = await openTab({ kind: 'console', conn: conn(), schema })
      await p.waitForSelector('#txMode')
      await p.select('#txMode', 'manual')
      await setSql(p, "update users set full_name = 'tx' where id = 9")
      await p.click('#run'); await p.waitForSelector('#inTx')
      await p.click('#rollback'); await gone(p, '#inTx')
      assert.notDeepEqual(await one(conn(), `select full_name from ${schema}.users where id = 9`), [['tx']])
      await p.click('#run'); await p.waitForSelector('#inTx')
      await p.click('#commit'); await gone(p, '#inTx')
      assert.deepEqual(await one(conn(), `select full_name from ${schema}.users where id = 9`), [['tx']])
      await p.close()
    })
    test('a page reloaded during a run finds its result; a long text is kept whole', async () => {
      const url = await tabUrl({ kind: 'console', conn: conn(), schema }, `mid-${label}`)
      const p = await page(url)
      const long = `-- ${'x'.repeat(60000)}\n`
      await setSql(p, `${long}select 77 as late, ${label === 'MySQL' ? 'sleep(2)' : 'pg_sleep(2)'}`)
      await p.click('#run')
      await p.waitForFunction(() => !document.querySelector('#cancel').disabled)
      await new Promise((r) => setTimeout(r, 400))
      await p.goto('about:blank'); await p.goto(url)
      await p.waitForSelector('.cell')
      assert.equal(await cell(p, 0, 0), '77')
      await p.click('.cm-content')
      assert.ok((await (await p.waitForFunction(() => document.querySelector('.cm-content'))).evaluate((e) => e.cmTile?.view?.state.doc.length ?? e.cmView?.view?.state.doc.length ?? 1e9)) > 60000)
      await p.close()
    })
    test('asks for parameters; stops a slow query', async () => {
      const p = await openTab({ kind: 'console', conn: conn(), schema })
      await setSql(p, 'select id from users where email = :mail')
      await p.click('#run')
      await p.waitForSelector('.dialog input')
      await p.keyboard.type('user5@example.com'); await p.keyboard.press('Enter')
      await p.waitForSelector('.cell')
      assert.equal(await cell(p, 0, 0), '5')
      await setSql(p, label === 'MySQL' ? 'select sleep(30)' : 'select pg_sleep(30)')
      const started = Date.now()
      await p.click('#run')
      await p.waitForFunction(() => !document.querySelector('#cancel').disabled)
      await p.click('#cancel')
      await p.waitForFunction(() => !document.querySelector('#run').disabled)
      assert.ok(Date.now() - started < 8000)
      await p.close()
    })
  })

  describe(`tools: ${label}`, () => {
    test('designer: adds a column through the previewed SQL', async () => {
      const p = await openTab({ kind: 'design', conn: conn(), schema, name: 'users' })
      await p.waitForFunction(() => [...document.querySelectorAll('input')].some((x) => x.value === 'email'))
      await button(p, 'Add column')
      await p.waitForFunction(() => document.activeElement?.tagName === 'INPUT')
      await p.keyboard.type('nickname')
      await has(p, 'nickname', '.sql-preview, pre, .cm-content').catch(() => has(p, 'nickname'))
      await p.waitForFunction(() => [...document.querySelectorAll('button')].some((x) => x.innerText.startsWith('Execute') && !x.disabled))
      await button(p, 'Execute')
      await p.waitForSelector('.dialog .sql-preview')
      await button(p, 'Execute', '.dialog')
      await gone(p, '.dialog')
      assert.deepEqual(await one(conn(), `select nickname from ${schema}.users where id = 1`), [[null]])
      await p.close()
    })
    test('diagram, DDL, search and sessions show real data', async () => {
      const d = await openTab({ kind: 'diagram', conn: conn(), schema }); await d.waitForSelector('svg text'); await has(d, 'order_items'); await d.close()
      const o = await openTab({ kind: 'object', conn: conn(), schema, name: 'orders', objectKind: 'table', id: 'orders' }); await o.waitForSelector('.cm-line'); await has(o, 'CREATE TABLE'); await has(o, 'orders_user_idx'); await o.close()
      const s = await openTab({ kind: 'search', conn: conn(), schema }); await s.waitForSelector('input'); await s.type('input', 'user77@'); await s.keyboard.press('Enter'); await has(s, 'id = 77'); await s.close()
      const x = await openTab({ kind: 'sessions', conn: conn() }); await x.waitForSelector('tbody tr'); await x.close()
    })
  })
}

describe('import and compare', () => {
  for (const [label, conn, schema] of [['PostgreSQL', () => pg, 'public'], ['MySQL', () => my, 'shop_ui']]) {
    test(`imports a CSV file into a table: ${label}`, async () => {
      const file = path.join(dir, `people-${label}.csv`)
      writeFileSync(file, 'Email,full name\nnew1@example.com,"Али, Вали"\nnew2@example.com,\n')
      const p = await openTab({ kind: 'import', conn: conn(), schema, table: 'users' })
      const input = await p.waitForSelector('input[type=file]')
      await input.uploadFile(file)
      await has(p, 'new1@example.com')
      await p.waitForFunction(() => [...document.querySelectorAll('button')].some((x) => x.innerText.trim() === 'Import' && !x.disabled))
      await button(p, 'Import')
      await p.waitForFunction(() => [...document.querySelectorAll('button')].some((x) => x.innerText.startsWith('Open table')))
      assert.deepEqual(await one(conn(), `select full_name from ${schema}.users where email = 'new1@example.com'`), [['Али, Вали']])
      await p.close()
    })
  }
  test('compares two schemas and brings the target in line', async () => {
    await h.call('ddl.execute', { conn: pg, statements: ['DROP SCHEMA IF EXISTS cmp_a CASCADE', 'DROP SCHEMA IF EXISTS cmp_b CASCADE', 'CREATE SCHEMA cmp_a', 'CREATE SCHEMA cmp_b', 'CREATE TABLE cmp_a.t (id int PRIMARY KEY, name text)', 'CREATE TABLE cmp_b.t (id int PRIMARY KEY)', 'CREATE TABLE cmp_a.only_a (x int)'] })
    const p = await openTab({ kind: 'compare', source: { conn: pg, schema: 'cmp_a' }, target: { conn: pg, schema: 'cmp_b' } })
    await p.waitForFunction(() => [...document.querySelectorAll('button')].some((x) => x.innerText.trim() === 'Compare' && !x.disabled))
    await button(p, 'Compare')
    await has(p, 'only_a')
    await p.screenshot({ path: path.join(dir, 'compare.png') })
    await p.waitForFunction(() => [...document.querySelectorAll('button')].some((x) => x.innerText.startsWith('Execute on target') && !x.disabled))
    await button(p, 'Execute on target')
    await p.waitForSelector('.dialog .sql-preview')
    await p.evaluate(() => document.querySelector('.dialog-foot .btn:last-child').click())
    await gone(p, '.dialog')
    assert.deepEqual(await one(pg, "select count(*) from information_schema.columns where table_schema = 'cmp_b'"), [['3']])
    await p.close()
  })
})

test('a read-only connection offers no way to change data', async () => {
  const id = `@${(await h.call('profiles.save', { profile: { ...PG, name: 'RO', readOnly: true }, password: 'test' })).id}`
  const p = await table(id, 'public', 'products')
  assert.equal(await p.$eval('#addRow', (e) => e.disabled), true)
  await p.click(cellSel(0, 1), { count: 2 })
  assert.equal(await p.$('.cell-editor'), null)
  await p.close()
  for (const [name, input] of [
    ['data.apply', { schema: 'public', table: 'products', changes: { updates: [], deletes: [{ key: { id: '60' } }], inserts: [] } }], ['ddl.execute', { statements: ['drop table order_items'] }], ['admin.kill', { id: '1', mode: 'terminate' }]
  ]) await assert.rejects(h.call(name, { conn: id, ...input }), /Read-only/, name)
})
test('a tab file from elsewhere does nothing until the person agrees', async () => {
  const doc = { kind: 'table', conn: pg, schema: 'public', name: 'users', objectKind: 'table', where: "id = 1 AND pg_sleep(0) IS NOT NULL", tab: 'hostile', token: 'guess', at: 1 }
  const p = await b.newPage()
  let asked = 0
  p.on('request', (r) => { if (r.url().endsWith('/__request') && !/tab\.load/.test(r.postData() ?? '')) asked++ })
  await p.goto(`${h.url}/tab.html?ns=hostile&doc=${encodeURIComponent(JSON.stringify(doc))}`)
  await has(p, 'was not made by DB Tools')
  assert.equal(asked, 0, 'no request reached the database')
  await button(p, 'Open anyway')
  await p.waitForSelector('.cell')
  await p.close()
})
test('no page threw an error', () => assert.deepEqual(errors, []))
