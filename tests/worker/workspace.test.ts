// Focused-workspace detection, in its own file: it activates its own worker (one per process).
import assert from 'node:assert/strict'
import { describe, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../../dist/worker.mjs'

const call = (w: { request: unknown }, name: string) => (w.request as (n: string) => Promise<any>)(name)

describe('focused workspace', () => {
  test('same-named workspaces of two DDEV projects are reported as ambiguous, not guessed', async () => {
    const probe = await mountWorker(workerModule as never, { host: mockHost({ results: { 'workspace.readContext': null } }) })
    const projects = (await call(probe, 'projects.list')).projects as Array<{ name: string; approot: string; status: string }>
    const running = projects.filter((p) => p.status === 'running').slice(0, 2)
    if (running.length < 2) return
    const host = mockHost({
      results: {
        // No terminals: nothing tells the two "main" workspaces apart
        'workspace.readContext': { branch: 'main', displayName: 'main', terminals: [] },
        'workspace.list': {
          workspaces: running.map((p, i) => ({ id: `ws-${i}`, kind: 'worktree', name: 'main', project: p.name, path: p.approot, branch: 'refs/heads/main', hostId: 'local' })),
          truncated: false
        }
      }
    })
    const w = await mountWorker(workerModule as never, { host })
    const r = await call(w, 'projects.list')
    assert.equal(r.suggested, null)
    assert.deepEqual([...r.ambiguous].sort(), running.map((p) => p.name).sort())
    await w.deactivate()
  })
})

