// Docker Compose detection against real containers: run with `npm test` (orca plugin test) and
// DDEV_DB_TEST_COMPOSE_PROJECT naming a running compose project with a published PostgreSQL or
// MySQL/MariaDB service. Read-only: lists tables and runs SELECT 1. Without the variable it is skipped.
import assert from 'node:assert/strict'
import { describe as orcaDescribe, mockHost, mountWorker, test as orcaTest } from 'orca/testing'
import * as workerModule from '../../dist/worker.mjs'

const PROJECT = process.env.DDEV_DB_TEST_COMPOSE_PROJECT ?? ''
const describe: typeof orcaDescribe = PROJECT ? orcaDescribe : async () => undefined
if (!PROJECT) {
  orcaTest('skipped: set DDEV_DB_TEST_COMPOSE_PROJECT to a running compose project to run the compose tests', () => {
    console.warn('compose tests skipped: DDEV_DB_TEST_COMPOSE_PROJECT is not set')
  })
}

const call = (w: { request: unknown }, name: string, input?: unknown) =>
  (w.request as (n: string, i?: unknown) => Promise<any>)(name, input === undefined ? undefined : JSON.parse(JSON.stringify(input)))

describe('docker compose', () => {
  orcaTest('detects the project databases, connects to the published ones, explains the others', async () => {
    const w = await mountWorker(workerModule as never, { host: mockHost({ results: { 'workspace.readContext': null } }) })
    try {
      const { projects } = await call(w, 'projects.list')
      const own = (projects as Array<{ name: string; label: string; source: string; status: string }>)
        .filter((p) => p.source === 'compose' && p.name.startsWith(`compose:${PROJECT}/`))
      assert.ok(own.length, `no compose database of ${PROJECT} detected`)
      let connected = 0
      for (const p of own.filter((x) => x.status === 'running')) {
        let info
        try {
          info = await call(w, 'db.info', { project: p.name })
        } catch (e) {
          // A service without a published port or known password must say what to do
          assert.match(String((e as Error).message), /publish|connection/i)
          continue
        }
        assert.equal(info.label, p.name.slice('compose:'.length).replace('/', ' · '))
        assert.ok(Array.isArray(await call(w, 'db.tables', { project: p.name })))
        const r = await call(w, 'db.run', { project: p.name, sql: 'SELECT 1' })
        assert.equal(String(r.rows[0][0]), '1')
        connected++
      }
      assert.ok(connected > 0, 'no compose database could be connected to')
    } finally {
      await w.deactivate()
    }
  })
})
