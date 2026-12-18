// Talking to the worker and to Orca, and small helpers every view uses.
import type { JobStatus, TabSpec } from '../src/protocol'

type Requests = import('orca').PluginRequests
type Input<K extends keyof Requests> = Requests[K] extends { input: infer I } ? I : undefined
type Output<K extends keyof Requests> = Requests[K] extends { output: infer O } ? O : never

export function req<K extends keyof Requests>(name: K, ...args: Input<K> extends undefined ? [] : [Input<K>]): Promise<Output<K>> {
  // Orca accepts plain JSON only: drop undefined fields instead of failing with "Invalid input"
  const json = args[0] === undefined ? undefined : JSON.parse(JSON.stringify(args[0]))
  return (orca.plugin.request as (n: string, i?: unknown, o?: unknown) => Promise<unknown>)(name, json, { timeoutMs: 115_000 }) as Promise<Output<K>>
}

export const errText = (e: unknown): string => (e as Error)?.message || (e as { code?: string })?.code || String(e)

/** `result` is what the task had done before it was stopped, when it said so. */
export class Cancelled extends Error {
  constructor(readonly result?: unknown) { super('Cancelled') }
}

/** Follows a long-running task to its end. `onStart` gets the id, for a Cancel button. */
export async function runJob<T>(started: Promise<{ jobId: string }>, onProgress?: (s: JobStatus) => void, onStart?: (id: string) => void): Promise<T> {
  const { jobId } = await started
  onStart?.(jobId)
  return followJob<T>(jobId, onProgress)
}

/** Waits for a task that already runs, e.g. after Orca reloaded the page. */
export async function followJob<T>(jobId: string, onProgress?: (s: JobStatus) => void): Promise<T> {
  // Short first answers, then long polls: quick statements feel instant
  for (let waitMs = 1000; ; waitMs = onProgress ? 700 : 15_000) {
    const s = await req('job.wait', { id: jobId, waitMs })
    if (s.state === 'done') return s.result as T
    if (s.state === 'cancelled') throw new Cancelled(s.result ?? undefined)
    if (s.state === 'failed') throw new Error(s.error ?? 'The task failed')
    onProgress?.(s)
  }
}

export const cancelJob = (id: string) => req('job.cancel', { id }).catch(() => undefined)

export async function load<T>(key: string, fallback: T): Promise<T> {
  try { return ((await orca.storage.get(key)) as T | null) ?? fallback } catch { return fallback }
}
export const save = (key: string, value: unknown): void => { orca.storage.set(key, value as never).catch(() => undefined) }

export const openTab = (spec: TabSpec, newTab = false) => req('tab.open', { spec, newTab })

/** Clipboard from a sandboxed frame: the async API, else the old copy command. */
export async function copyText(text: string): Promise<boolean> {
  ;(window as unknown as { __lastCopy: string }).__lastCopy = text // test hook
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.cssText = 'position:fixed;opacity:0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  }
}

export const fmt = (n: number | null | undefined): string => (n === null || n === undefined ? '' : Number(n).toLocaleString('en-US').replace(/,/g, ' '))
export const plural = (n: number, one: string, many = `${one}s`): string => `${fmt(n)} ${n === 1 ? one : many}`
export function fmtBytes(n: number | null): string {
  if (n === null) return ''
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++ }
  return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${units[i]}`
}
export const fmtMs = (ms: number): string => (ms < 10 && !Number.isInteger(ms) ? `${ms.toFixed(2)} ms` : ms < 1000 ? `${Math.round(ms)} ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60000)} m ${Math.round((ms % 60000) / 1000)} s`)

export const isMac = /Mac/.test(navigator.platform)
export const MOD = isMac ? '⌘' : 'Ctrl+'
export const mod = (e: KeyboardEvent | MouseEvent): boolean => (isMac ? e.metaKey : e.ctrlKey)

export const isNumeric = (type: string): boolean => /^(small|big|tiny|medium)?(int|serial)|^int\d|^float|^double|^real|^numeric|^decimal|^money|^oid$|^year/i.test(type)
export const isBool = (type: string): boolean => /^bool|^tinyint\(1\)/i.test(type)
export const isBinary = (type: string): boolean => /blob\b|binary\b|^bytea|^geometry/i.test(type)
