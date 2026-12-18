// Long-running work: a job runs in the background, the panel polls it with `job.wait`.
import { randomUUID } from 'node:crypto'
import type { JobStatus } from './protocol'

export type JobContext = { signal: AbortSignal; progress(done: number, total?: number | null, message?: string): void }

type Job = { status: JobStatus; abort: AbortController; settled: Promise<void>; listeners: Set<() => void> }

const jobs = new Map<string, Job>()
const KEEP_MS = 10 * 60 * 1000
const MAX_WAIT_MS = 20000

export function startJob(run: (ctx: JobContext) => Promise<unknown>): string {
  const id = randomUUID()
  const abort = new AbortController()
  const status: JobStatus = { id, state: 'running', done: 0, total: null, message: '', error: null, result: null }
  const job: Job = { status, abort, settled: Promise.resolve(), listeners: new Set() }
  const ctx: JobContext = {
    signal: abort.signal,
    progress(done, total, message) {
      if (status.state !== 'running') return
      status.done = done
      if (total !== undefined) status.total = total
      if (message !== undefined) status.message = message
    }
  }
  const finish = () => {
    // Forgotten after a while; the timer must not keep the worker alive
    setTimeout(() => jobs.delete(id), KEEP_MS).unref()
    for (const l of job.listeners) l()
    job.listeners.clear()
  }
  jobs.set(id, job)
  // A job that throws before its first await is still a failed job, not a crash
  job.settled = new Promise<unknown>((res) => res(run(ctx))).then(
    (result) => {
      // A run that answers after the cancel (statements already done) hands over what it has
      status.state = abort.signal.aborted ? 'cancelled' : 'done'
      status.result = result ?? null
    },
    (e: unknown) => {
      const err = e as { name?: string; message?: string }
      if (abort.signal.aborted || err?.name === 'AbortError') status.state = 'cancelled'
      else { status.state = 'failed'; status.error = err?.message ?? String(e) }
    }
  ).then(finish)
  return id
}

export function waitJob(id: string, waitMs = 15000): Promise<JobStatus> {
  const job = jobs.get(id)
  if (!job) return Promise.reject(new Error('This task is no longer known; start it again'))
  const snapshot = () => ({ ...job.status })
  if (job.status.state !== 'running') return Promise.resolve(snapshot())
  const ms = Math.min(Math.max(Number(waitMs) || 0, 0), MAX_WAIT_MS)
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); job.listeners.delete(done); resolve(snapshot()) }
    const timer = setTimeout(done, ms)
    job.listeners.add(done)
  })
}

export function cancelJob(id: string): void {
  jobs.get(id)?.abort.abort()
}

export function cancelAllJobs(): void {
  for (const j of jobs.values()) j.abort.abort()
}
