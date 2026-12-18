// Entry: the sidebar explorer, or one editor tab showing what its pointer file names.
import { render, type ComponentType } from 'preact'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'
import type { ConnInfo, TabSpec } from '../src/protocol'
import { CompareView } from './compare'
import { Btn, confirmDialog, ErrorBox, Spinner } from './components'
import { ConsoleView } from './console'
import { errText, req } from './core'
import { DesignView } from './design'
import { DiagramView } from './diagram'
import { Explorer } from './explorer'
import { ImportView } from './import'
import { ObjectView } from './object'
import { SearchView } from './search'
import { SessionsView } from './sessions'
import { TableView } from './table'
import type { ViewProps } from './views'

const VIEWS = {
  home: () => <Explorer inTab />, table: TableView, console: ConsoleView, object: ObjectView, design: DesignView, diagram: DiagramView,
  compare: CompareView, search: SearchView, sessions: SessionsView, import: ImportView
} as unknown as Record<TabSpec['kind'], ComponentType<ViewProps<TabSpec['kind']>>>

type Shown = { spec: TabSpec; info: ConnInfo | null; tab: string; saved: Record<string, unknown> | null; request: boolean; at: number }
type State = Record<string, unknown> & { spec?: TabSpec; at?: number; pending?: { updates: unknown[]; deletes: unknown[]; inserts: unknown[] } }

function Tab() {
  const [shown, setShown] = useState<Shown | null>(null)
  const [error, setError] = useState<string | null>(null)
  // A file this plugin did not write (it came with a repository): nothing happens until the person agrees
  const [stranger, setStranger] = useState<{ text: string; spec: Record<string, unknown> } | null>(null)
  const last = useRef<string | null>(null)
  const pending = useRef<{ tab: string; pass: string; state: unknown } | null>(null)
  const pass = useRef('')
  const timer = useRef<ReturnType<typeof setTimeout>>()

  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const p = pending.current
    pending.current = null
    if (p) req('tab.save', p).catch(() => undefined)
  }, [])

  const show = useCallback(async (spec: TabSpec, tab: string, saved: Record<string, unknown> | null, request: boolean) => {
    setError(null)
    try {
      const info = 'conn' in spec ? await req('conn.info', { conn: spec.conn }) : null
      document.body.dataset.color = info?.color ?? ''
      setShown({ spec, info, tab, saved, request, at: Date.now() })
    } catch (e) {
      setShown(null)
      setError(errText(e))
    }
  }, [])
  const retry = useRef<() => void>(() => undefined)
  const reopen = useRef<(text: string) => void>(() => undefined)
  const requestAt = useRef(0)

  useEffect(() => {
    const open = async (text: string) => {
      // Orca sends the same document again after loading it; only a changed one is a request
      if (text === last.current) return
      last.current = text
      let p: TabSpec & { tab?: string; token?: string; at?: number }
      try {
        p = JSON.parse(text)
        if (!p.kind || !(p.kind in VIEWS)) throw new Error('not a tab')
      } catch {
        setShown(null); setStranger(null)
        setError('This file does not describe a DB Tools tab. Open the table or console again from the Database panel.')
        return
      }
      flush()
      const { tab: _, token: __, at = 0, ...asked } = p
      const own = await req('tab.load', { text })
      if (!own) { setShown(null); setError(null); setStranger({ text, spec: asked }); return }
      setStranger(null)
      pass.current = own.pass
      const state = own.state as State | null
      // Coming back into view reloads the page: go on with what the tab showed, unless the file is a newer request
      let back = Boolean(state?.spec && state.at === at)
      const edits = state?.pending ? state.pending.updates.length + state.pending.deletes.length + state.pending.inserts.length : 0
      if (!back && edits && state?.spec) {
        // The request would take the place of edits that were never submitted
        const drop = await confirmDialog('Changes not submitted', `This tab still has ${edits === 1 ? '1 changed row' : `${edits} changed rows`} of ${'name' in state.spec ? state.spec.name : 'a table'}. Discard them and open what was asked for?`, 'Discard changes', true)
        if (!drop) back = true
      }
      const spec = back ? (state?.spec as TabSpec) : (asked as TabSpec)
      requestAt.current = at
      const go = () => { void show(spec, own.tab, back || spec.kind === 'console' ? state : null, !back) }
      retry.current = go
      go()
    }
    const sub = orca.document?.onDidChange((doc) => { if (doc.content.kind === 'text') open(doc.content.text).catch((e) => { setShown(null); setError(errText(e)) }) })
    reopen.current = (text) => { last.current = null; open(text).catch((e) => { setShown(null); setError(errText(e)) }) }
    const onHide = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => { sub?.dispose(); document.removeEventListener('visibilitychange', onHide); window.removeEventListener('pagehide', flush) }
  }, [])

  if (stranger) return <div class="view pad stranger">
    <div class="title">This tab file was not made by DB Tools on this computer</div>
    <div>It may have come with the repository. Opening it runs a query on your database:</div>
    <pre class="sql-preview">{Object.entries(stranger.spec).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}</pre>
    <div><Btn onClick={async () => { await req('tab.adopt', { text: stranger.text }); reopen.current(stranger.text) }}>Open anyway</Btn></div>
  </div>
  if (error) return <div class="view"><ErrorBox text={error} onRetry={() => retry.current()} /></div>
  if (!shown) return <Spinner text="Connecting…" />
  const View = VIEWS[shown.spec.kind]
  const remember = (state: Record<string, unknown>) => {
    // Replaced, not merged: a view always hands over everything it wants back
    pending.current = { tab: shown.tab, pass: pass.current, state: { spec: shown.spec, at: requestAt.current, ...state } }
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, 250)
  }
  const go = (spec: TabSpec) => { flush(); void show(spec, shown.tab, null, true) }
  return <>
    {shown.info?.production && <div class="prod-banner">PRODUCTION · {shown.info.label}{shown.info.readOnly ? ' · read-only' : ' · writes enabled'}</div>}
    <View key={shown.at} spec={shown.spec} info={shown.info as never} tab={shown.tab} saved={shown.saved} request={shown.request} remember={remember} go={go} />
  </>
}

render(document.body.dataset.mode === 'tab' ? <Tab /> : <Explorer />, document.getElementById('app') as HTMLElement)
