// Worker regression tests: run with `npm test` (orca plugin test). They use a running DDEV
// PostgreSQL project named by DDEV_DB_TEST_PROJECT and a scratch table they drop afterwards. Without
// that variable they are skipped.
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { after, before } from 'node:test'
import { describe as orcaDescribe, mockHost, mountWorker, test as orcaTest, type TestWorker } from 'orca/testing'
import * as workerModule from '../../dist/worker.mjs'

const PROJECT = process.env.DDEV_DB_TEST_PROJECT ?? ''
// No test project: register nothing but one test that says why
const describe: typeof orcaDescribe = PROJECT ? orcaDescribe : async () => undefined
const test: typeof orcaTest = PROJECT ? orcaTest : async () => undefined
if (!PROJECT) {
  orcaTest('skipped: set DDEV_DB_TEST_PROJECT to a running DDEV PostgreSQL project to run the worker tests', () => {
    console.warn('worker tests skipped: DDEV_DB_TEST_PROJECT is not set')
  })
}
const TABLE = `zz_ddevdb_test_${process.pid}`

let worker: TestWorker
let workspaceDir: string

// Every request goes through JSON like Orca's bridge does, so non-JSON input fails here too
async function request(name: string, input?: unknown): Promise<any> {
  const json = input === undefined ? undefined : JSON.parse(JSON.stringify(input))
  return (worker.request as (n: string, i?: unknown) => Promise<unknown>)(name, json)
}

async function rows(extra: Record<string, unknown> = {}): Promise<any> {
  return request('db.rows', { project: PROJECT, schema: 'public', table: TABLE, limit: 50, offset: 0, countExact: true, ...extra })
}

before(async () => {
  if (!PROJECT) return
  workspaceDir = await mkdtemp(path.join(tmpdir(), 'ddevdb-ws-'))
  const host = mockHost({
    results: {
      'workspace.readContext': { branch: 'main', displayName: 'test-ws', terminals: [] },
      'workspace.list': {
        workspaces: [{ id: 'ws-1', kind: 'folder', name: 'test-ws', path: workspaceDir, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'editor.open': { opened: true }
    }
  })
  worker = await mountWorker(workerModule as never, { host })
  await request('db.run', {
    project: PROJECT,
    sql: `CREATE TABLE ${TABLE} (id serial PRIMARY KEY, name text NOT NULL, qty integer DEFAULT 7, note text);
          INSERT INTO ${TABLE} (name, qty, note) SELECT 'product ' || g, g, CASE WHEN g = 3 THEN repeat('x', 3600) END FROM generate_series(1, 30) g;`
  })
})

after(async () => {
  if (!PROJECT) return
  await request('db.run', { project: PROJECT, sql: `DROP TABLE IF EXISTS ${TABLE}` }).catch(() => undefined)
  await worker?.deactivate()
  await rm(workspaceDir, { recursive: true, force: true })
})

describe('projects', () => {
  test('lists DDEV projects with the test project running', async () => {
    const { projects } = await request('projects.list')
    const p = projects.find((x: { name: string }) => x.name === PROJECT)
    assert.ok(p, `${PROJECT} is a DDEV project`)
    assert.equal(p.status, 'running')
  })

  test('db.info returns the connection without a password', async () => {
    const info = await request('db.info', { project: PROJECT })
    assert.equal(info.type, 'postgres')
    assert.ok(info.port > 0)
    assert.equal('password' in info, false)
  })

  test('db.tables includes the scratch table with its kind', async () => {
    const tables = await request('db.tables', { project: PROJECT })
    const t = tables.find((x: { name: string }) => x.name === TABLE)
    assert.equal(t?.kind, 'table')
  })
})

describe('reading rows', () => {
  test('columns carry the primary key and types', async () => {
    const r = await rows()
    assert.deepEqual(r.columns.map((c: { name: string }) => c.name), ['id', 'name', 'qty', 'note'])
    assert.equal(r.columns[0].pk, true)
    assert.equal(r.total, 30)
  })

  test('without orderBy rows come by primary key (0.1 failed here inside Orca: undefined orderBy)', async () => {
    const r = await rows({ orderBy: undefined, limit: 5 })
    assert.deepEqual(r.rows.map((x: string[]) => x[0]), ['1', '2', '3', '4', '5'])
  })

  test('paging and sort', async () => {
    const r = await rows({ orderBy: { column: 'qty', dir: 'desc' }, limit: 10, offset: 10 })
    assert.equal(r.rows[0][2], '20')
    assert.equal(r.rows.length, 10)
  })

  test('search looks in every column', async () => {
    const r = await rows({ search: 'product 12' })
    assert.equal(r.total, 1)
    assert.equal(r.rows[0][1], 'product 12')
  })

  test('WHERE filters and a bad WHERE reports the database error', async () => {
    const r = await rows({ where: 'qty > 25' })
    assert.equal(r.total, 5)
    await assert.rejects(rows({ where: 'nope >' }), /syntax/i)
  })

  test('long values are clipped and db.cell returns them whole', async () => {
    const r = await rows({ where: 'id = 3' })
    assert.deepEqual(r.clipped, [[0, 3]])
    assert.equal(r.rows[0][3].length, 1000)
    const { value } = await request('db.cell', { project: PROJECT, schema: 'public', table: TABLE, column: 'note', pk: { id: '3' } })
    assert.equal(value.length, 3600)
  })
})

describe('editing', () => {
  test('update, insert with defaults and delete commit in one transaction', async () => {
    const r = await request('db.apply', {
      project: PROJECT, schema: 'public', table: TABLE,
      changes: {
        updates: [{ pk: { id: '1' }, set: { name: 'zażółć gęślą jaźń', note: null } }],
        deletes: [{ pk: { id: '2' } }],
        inserts: [{ name: 'new' }]
      }
    })
    assert.deepEqual(r, { updated: 1, deleted: 1, inserted: 1 })
    const check = await request('db.run', { project: PROJECT, sql: `SELECT name, qty, note FROM ${TABLE} WHERE id IN (1, 2) OR name = 'new' ORDER BY id` })
    assert.deepEqual(check.rows, [['zażółć gęślą jaźń', '1', null], ['new', '7', null]])
  })

  test('a failing change rolls back the whole batch', async () => {
    await assert.rejects(request('db.apply', {
      project: PROJECT, schema: 'public', table: TABLE,
      changes: { updates: [{ pk: { id: '4' }, set: { name: 'changed' } }, { pk: { id: '5' }, set: { qty: 'abc' } }], deletes: [], inserts: [] }
    }))
    const check = await request('db.run', { project: PROJECT, sql: `SELECT name FROM ${TABLE} WHERE id = 4` })
    assert.equal(check.rows[0][0], 'product 4')
  })

  test('an update must hit exactly one row', async () => {
    await assert.rejects(request('db.apply', {
      project: PROJECT, schema: 'public', table: TABLE,
      changes: { updates: [{ pk: { id: '99999' }, set: { name: 'x' } }], deletes: [], inserts: [] }
    }), /matched 0 rows instead of 1/)
  })
})

describe('SQL console', () => {
  test('a command reports affected rows, an error rejects', async () => {
    const r = await request('db.run', { project: PROJECT, sql: `UPDATE ${TABLE} SET qty = qty WHERE id <= 3` })
    assert.equal(r.kind, 'command')
    assert.equal(r.rowCount, 2)
    await assert.rejects(request('db.run', { project: PROJECT, sql: 'SELEC 1' }), /syntax/i)
  })
})

describe('connection profiles (0.3)', () => {
  let info: { port: number }
  let id: string
  let roId: string
  const base = () => ({ type: 'postgres', host: '127.0.0.1', port: info.port, user: 'db', database: 'db', scope: 'test-project' })

  before(async () => {
    info = await request('db.info', { project: PROJECT })
  })

  test('saves a profile with its password in secrets, never in storage', async () => {
    ;({ id } = await request('profiles.save', { profile: { ...base(), name: 'local', readOnly: false }, password: 'db' }))
    const list = await request('profiles.list')
    const p = list.find((x: { id: string }) => x.id === id)
    assert.equal(p.hasPassword, true)
    assert.equal(p.scope, 'test-project')
    assert.equal(JSON.stringify(worker.host.data().storage).includes('"db"') && JSON.stringify(worker.host.data().storage).includes('password'), false)
    assert.equal(worker.host.data().secrets[`password:${id}`], 'db')
  })

  test('tests a connection and reads tables through a profile', async () => {
    const t = await request('profiles.test', { profile: { ...base(), name: 'x' }, password: 'db' })
    assert.match(t.version, /PostgreSQL/)
    const r = await request('db.rows', { project: `@${id}`, schema: 'public', table: TABLE, limit: 3, offset: 0, countExact: true })
    assert.equal(r.rows.length, 3)
    const i = await request('db.info', { project: `@${id}` })
    assert.deepEqual([i.label, i.readOnly], ['local', false])
  })

  test('a wrong password fails the test with the database message', async () => {
    await assert.rejects(request('profiles.test', { profile: { ...base(), name: 'x' }, password: 'wrong' }), /password|auth/i)
  })

  test('read-only profile: the plugin and the database both refuse writes', async () => {
    ;({ id: roId } = await request('profiles.save', { profile: { ...base(), name: 'read only', readOnly: true }, password: 'db' }))
    const ro = `@${roId}`
    const r = await request('db.run', { project: ro, sql: `SELECT count(*) FROM ${TABLE}` })
    assert.equal(r.kind, 'rows')
    await assert.rejects(request('db.run', { project: ro, sql: `UPDATE ${TABLE} SET qty = 1` }), /Read-only connection/)
    await assert.rejects(request('db.run', { project: ro, sql: `SELECT 1; DELETE FROM ${TABLE}` }), /one statement at a time/)
    await assert.rejects(request('db.apply', { project: ro, schema: 'public', table: TABLE, changes: { updates: [], deletes: [{ pk: { id: '1' } }], inserts: [] } }), /Read-only connection/)
    // Passes the plugin's check, so the read-only session must stop it
    await assert.rejects(request('db.run', { project: ro, sql: `WITH x AS (DELETE FROM ${TABLE} WHERE id = 1 RETURNING 1) SELECT * FROM x` }), /read-only/i)
    const still = await request('db.run', { project: PROJECT, sql: `SELECT count(*) FROM ${TABLE} WHERE id = 1` })
    assert.equal(still.rows[0][0], '1')
  })

  test('rejects values that ssh would read as options', async () => {
    await assert.rejects(request('profiles.save', { profile: { ...base(), name: 'x', ssh: { host: '-oProxyCommand=touch /tmp/x' } } }), /Invalid SSH value/)
    await assert.rejects(request('profiles.save', { profile: { ...base(), name: '' } }), /connection name/)
  })

  test('a remote host without SSH or SSL is refused: no credentials in clear text over the network', async () => {
    const remote = { ...base(), name: 'remote', host: 'db.example.com', readOnly: true }
    await assert.rejects(request('profiles.save', { profile: remote }), /unencrypted/)
    const viaSsl = await request('profiles.save', { profile: { ...remote, ssl: 'verify' } })
    const viaSsh = await request('profiles.save', { profile: { ...remote, ssh: { host: 'bastion' } } })
    const saved = await request('profiles.list')
    assert.equal(saved.find((x: { id: string }) => x.id === viaSsl.id).ssl, 'verify')
    for (const x of [viaSsl, viaSsh]) await request('profiles.delete', { id: x.id })
  })

  test('reports how Orca protects stored passwords', async () => {
    const r = await request('secrets.status')
    assert.ok(['os-keyring', 'unavailable', 'unknown'].includes(r.protection))
  })

  test('an unreachable SSH host fails with a clear message', async () => {
    await assert.rejects(
      request('profiles.test', { profile: { ...base(), name: 'x', ssh: { host: 'nonexistent-host.invalid' } }, password: 'db' }),
      /SSH tunnel/
    )
  })

  test('colour and production flag are kept and reported by db.info', async () => {
    const { id: cid } = await request('profiles.save', { profile: { ...base(), name: 'color', color: 'red', production: true }, password: 'db' })
    const i = await request('db.info', { project: `@${cid}` })
    assert.deepEqual([i.color, i.production], ['red', true])
    const { id: bad } = await request('profiles.save', { profile: { ...base(), name: 'bad color', color: 'javascript:alert(1)' } })
    assert.equal((await request('profiles.list')).find((x: { id: string }) => x.id === bad).color, null)
    for (const x of [cid, bad]) await request('profiles.delete', { id: x })
  })

  test('deleting a profile removes its password', async () => {
    for (const x of [id, roId]) await request('profiles.delete', { id: x })
    assert.equal(worker.host.data().secrets[`password:${id}`], undefined)
    assert.equal((await request('profiles.list')).length, 0)
  })
})

describe('SQL completion (0.4)', () => {
  test('db.schema maps every table to its columns', async () => {
    const map = await request('db.schema', { project: PROJECT })
    assert.deepEqual(map[TABLE], ['id', 'name', 'qty', 'note'])
  })
})

describe('table structure (0.3)', () => {
  const CHILD = `${TABLE}_child`
  after(async () => {
    await request('db.run', { project: PROJECT, sql: `DROP TABLE IF EXISTS ${CHILD}` }).catch(() => undefined)
  })

  test('columns, indexes, foreign keys and the tables pointing back', async () => {
    await request('db.run', {
      project: PROJECT,
      sql: `CREATE TABLE ${CHILD} (id serial PRIMARY KEY, parent_id integer REFERENCES ${TABLE}(id) ON DELETE CASCADE, code text);
            CREATE UNIQUE INDEX ${CHILD}_code_uniq ON ${CHILD} (code);
            COMMENT ON COLUMN ${CHILD}.code IS 'code';`
    })
    const child = await request('db.structure', { project: PROJECT, schema: 'public', table: CHILD })
    assert.deepEqual(child.columns.map((c: { name: string }) => c.name), ['id', 'parent_id', 'code'])
    assert.match(child.columns[0].default, /nextval/)
    assert.equal(child.columns[2].comment, 'code')
    const uniq = child.indexes.find((i: { name: string }) => i.name === `${CHILD}_code_uniq`)
    assert.deepEqual([uniq.columns, uniq.unique, uniq.primary], [['code'], true, false])
    assert.ok(child.indexes.some((i: { primary: boolean }) => i.primary))
    assert.deepEqual(child.foreignKeys.map((f: any) => [f.columns, f.refTable, f.refColumns, f.onDelete]), [[['parent_id'], TABLE, ['id'], 'CASCADE']])
    const parent = await request('db.structure', { project: PROJECT, schema: 'public', table: TABLE })
    assert.deepEqual(parent.referencedBy.map((r: any) => [r.table, r.columns]), [[CHILD, ['parent_id']]])
  })
})

describe('table tabs (0.2)', () => {
  test('table.open shows the table in the project\'s one DB tab by default', async () => {
    await request('table.open', { project: PROJECT, schema: 'public', table: TABLE, kind: 'table', estimatedRows: 30 })
    // Orca titles the tab with the file name: "DB.dbtab"
    const file = path.join(workspaceDir, '.ork-db', 'database', 'DB.dbtab')
    const pointer = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual([pointer.kind, pointer.project, pointer.table.name], ['database', PROJECT, TABLE])
    assert.deepEqual(worker.host.callsOf('editor.open').at(-1), { workspaceId: 'ws-1', path: '.ork-db/database/DB.dbtab' })
  })

  test('table.open with newTab writes its own git-ignored pointer and opens it', async () => {
    await request('table.open', { project: PROJECT, schema: 'public', table: TABLE, kind: 'table', estimatedRows: 30, newTab: true })
    const dir = path.join(workspaceDir, '.ork-db')
    // Titled "DB · <project> · <table>": the workspace belongs to no DDEV project, so the title names it
    const file = path.join(dir, PROJECT, `DB · ${PROJECT} · ${TABLE}.dbtab`)
    assert.ok(existsSync(file), 'pointer file written')
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { project: PROJECT, schema: 'public', table: TABLE, kind: 'table', estimatedRows: 30, tab: file })
    assert.match(await readFile(path.join(dir, '.gitignore'), 'utf8'), /^\*$/m)
    const opens = worker.host.callsOf('editor.open')
    assert.deepEqual(opens.at(-1), { workspaceId: 'ws-1', path: `.ork-db/${PROJECT}/DB · ${PROJECT} · ${TABLE}.dbtab` })
  })

  test('Ctrl+Opt+D command opens a new database tab every time, leaving open ones alone', async () => {
    const dir = path.join(workspaceDir, '.ork-db')
    // The project's DB tab from the tests above
    const before = await readFile(path.join(dir, 'database', 'DB.dbtab'), 'utf8')
    await worker.command('open')
    await worker.command('open')
    assert.equal(await readFile(path.join(dir, 'database', 'DB.dbtab'), 'utf8'), before, 'the open tab is not taken over')
    // The test workspace is no DDEV project: the tab asks for one. Every DB tab is titled "DB.dbtab"
    const file = path.join(dir, 'database-2', 'DB.dbtab')
    const pointer = JSON.parse(await readFile(file, 'utf8'))
    assert.deepEqual([pointer.kind, pointer.project, pointer.tab], ['database', null, file])
    assert.ok(pointer.at > 0, 'a request the open tab tells apart from its own reload')
    assert.deepEqual(worker.host.callsOf('editor.open').slice(-2), [
      { workspaceId: 'ws-1', path: '.ork-db/database-2/DB.dbtab' },
      { workspaceId: 'ws-1', path: '.ork-db/database-3/DB.dbtab' }
    ])
  })

  test('Orca would refuse none of the host calls', () => {
    assert.deepEqual(worker.refusals, [])
  })
})
