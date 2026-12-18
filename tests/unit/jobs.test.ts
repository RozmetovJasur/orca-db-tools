import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { cancelAllJobs, cancelJob, startJob, waitJob } from '../../src/jobs'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('jobs', () => {
  test('a finished job answers with its result', async () => {
    const id = startJob(async (ctx) => { ctx.progress(1, 2, 'half'); await sleep(10); return { n: 5 } })
    const s = await waitJob(id, 2000)
    assert.equal(s.state, 'done'); assert.deepEqual(s.result, { n: 5 }); assert.equal(s.message, 'half'); assert.equal(s.total, 2)
  })
  test('wait returns early while still running', async () => {
    const id = startJob(() => sleep(300))
    const t = Date.now()
    assert.equal((await waitJob(id, 50)).state, 'running')
    assert.ok(Date.now() - t < 250)
    assert.equal((await waitJob(id, 2000)).state, 'done')
  })
  test('a thrown error is a failure with its message', async () => {
    const s = await waitJob(startJob(async () => { throw new Error('boom') }), 1000)
    assert.equal(s.state, 'failed'); assert.equal(s.error, 'boom')
    assert.equal((await waitJob(startJob(() => { throw new Error('sync') }), 1000)).error, 'sync')
  })
  test('cancel aborts the signal and ends as cancelled', async () => {
    const id = startJob((ctx) => new Promise((_, rej) => ctx.signal.addEventListener('abort', () => rej(new Error('x')))))
    cancelJob(id)
    assert.equal((await waitJob(id, 1000)).state, 'cancelled')
    const id2 = startJob(async (ctx) => { await sleep(20); return ctx.signal.aborted ? 'late' : 'ok' })
    cancelAllJobs()
    assert.equal((await waitJob(id2, 1000)).state, 'cancelled')
  })
  test('a run that answers after the cancel keeps its answer', async () => {
    const id = startJob(async (ctx) => { await sleep(20); return ctx.signal.aborted ? { partial: 2 } : 'full' })
    cancelJob(id)
    const s = await waitJob(id, 1000)
    assert.equal(s.state, 'cancelled'); assert.deepEqual(s.result, { partial: 2 })
  })
  test('an AbortError is a cancel', async () => {
    const s = await waitJob(startJob(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }), 1000)
    assert.equal(s.state, 'cancelled')
  })
  test('an unknown id is explained', async () => {
    await assert.rejects(waitJob('nope'), /no longer known; start it again/)
  })
})
