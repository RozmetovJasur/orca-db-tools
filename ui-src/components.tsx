// Building blocks shared by every view: icons, buttons, menus, dialogs, toasts, splitters.
import { render, type ComponentChildren, type JSX, type VNode } from 'preact'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { ObjectAction, SqlPlan } from '../src/protocol'
import { copyText, errText, req } from './core'

// ---------- icons (16×16 line drawings) ----------

const PATHS: Record<string, string> = {
  add: 'M8 3v10M3 8h10', remove: 'M3 8h10', close: 'M4 4l8 8M12 4l-8 8', refresh: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3',
  play: 'M4.5 3l8 5-8 5z', playAll: 'M2.5 3.5l5 4.5-5 4.5zM8.5 3.5l5 4.5-5 4.5z', stop: 'M4 4h8v8H4z', undo: 'M6 3L3 6l3 3M3 6h6.5a3.5 3.5 0 0 1 0 7H6',
  copy: 'M6 6h7v7H6zM10 6V3H3v7h3', clone: 'M6 6h7v7H6zM10 6V3H3v7h3M9.5 8v3M8 9.5h3', filter: 'M2.5 3.5h11L9.5 8.5V13l-3-1.5v-3z', search: 'M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5L14 14',
  download: 'M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10', upload: 'M8 10.5v-8M5 5.5l3-3 3 3M3 13.5h10', edit: 'M3 13l.7-2.8L10.5 3.4l2.1 2.1-6.8 6.8z', trash: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 9h6l.5-9',
  first: 'M4 3.5v9M12 3.5L7 8l5 4.5', prev: 'M10 3.5L5.5 8l4.5 4.5', next: 'M6 3.5L10.5 8 6 12.5', last: 'M12 3.5v9M4 3.5L9 8l-5 4.5', back: 'M7 3.5L2.5 8 7 12.5M2.5 8H13.5',
  console: 'M2.5 3.5h11v9h-11zM5 6.5l2 1.75L5 10M8.5 10.5h3', settings: 'M8 10a2 2 0 1 0 0-4 2 2 0 0 0 0 4zM8 2.5v1.6M8 11.9v1.6M2.5 8h1.6M11.9 8h1.6M4.1 4.1l1.1 1.1M10.8 10.8l1.1 1.1M4.1 11.9l1.1-1.1M10.8 5.2l1.1-1.1',
  more: 'M8 3.5v.01M8 8v.01M8 12.5v.01', chevron: 'M6 4l4 4-4 4', diagram: 'M2.5 3h5v3.5h-5zM8.5 9.5h5V13h-5zM5 6.5v4.75h3.5', compare: 'M2.5 3h4.5v10H2.5zM9 3h4.5v10H9z', sessions: 'M2 9h2.5L6.5 4l3 8.5L11.5 8H14',
  record: 'M3 3h10v10H3zM3 6.3h10M3 9.6h10M7 3v10', panel: 'M2.5 3h11v10h-11zM9.5 3v10', explain: 'M8 2.5v3M8 5.5H4v2.5M8 5.5h4v2.5M2.5 8h3v3h-3zM10.5 8h3v3h-3z', history: 'M8 4.5V8l2.5 1.5M8 13.5A5.5 5.5 0 1 0 2.5 8M2.5 8L1.5 6.5M2.5 8L4 6.8',
  pin: 'M6 2.5h4l-.5 4 2 2.5h-7l2-2.5zM8 9v4.5', lock: 'M4 7.5h8v6H4zM5.5 7.5V5.5a2.5 2.5 0 0 1 5 0v2', warn: 'M8 2.5l6 10.5H2zM8 6.5v3M8 11.3v.01', format: 'M3 4h10M5 7h8M3 10h10M5 13h6', link: 'M4 12L12 4M6.5 4H12v5.5', expand: 'M4 6l4-3.5L12 6M4 10l4 3.5L12 10', collapse: 'M4 3l4 3.5L12 3M4 13l4-3.5L12 13',
  eye: 'M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8zM8 9.8a1.8 1.8 0 1 0 0-3.6 1.8 1.8 0 0 0 0 3.6z',
  // Database objects
  server: 'M3 3h10v4H3zM3 9h10v4H3zM5 5h.01M5 11h.01', database: 'M3 4.2C3 3.3 5.2 2.5 8 2.5s5 .8 5 1.7-2.2 1.7-5 1.7-5-.8-5-1.7zM3 4.2v7.6c0 .9 2.2 1.7 5 1.7s5-.8 5-1.7V4.2M3 8c0 .9 2.2 1.7 5 1.7S13 8.900 13 8',
  schema: 'M2.500 5l5.500-2.500L13.500 5 8 7.500zM2.500 8L8 10.500 13.500 8M2.500 11L8 13.500l5.500-2.500', folder: 'M2 4h4.500l1.500 1.500h6V12.500H2z', table: 'M2.500 3h11v10h-11zM2.500 6.200h11M2.500 9.600h11M6.200 6.200V13', view: 'M1.500 8S4 3.800 8 3.800 14.500 8 14.500 8 12 12.200 8 12.200 1.500 8 1.500 8zM8 9.800a1.800 1.800 0 1 0 0-3.600 1.800 1.800 0 0 0 0 3.600z',
  matview: 'M2.500 3h11v10h-11zM2.500 6.200h11M5 9.600S6.200 8 8 8s3 1.600 3 1.600-1.200 1.600-3 1.600-3-1.600-3-1.600z', foreign: 'M2.500 3h11v10h-11zM2.500 6.200h11M6 11l4-3M7.500 8H10v2.200', function: 'M10.500 3C8 2.500 7.500 4 7.200 6L6.200 11.500C5.900 13 5 13.500 3.800 13M4.800 7h5', procedure: 'M3 3.500h10v9H3zM5.500 6.500L7 8 5.500 9.500M8.500 10h2.500',
  sequence: 'M3 12V9M6.300 12V7M9.600 12V5M13 12V3', trigger: 'M9 2L3.500 9H8l-1 5 5.500-7H8z', type: 'M3.500 4h9M8 4v9M6 13h4', event: 'M8 4.500V8l2.500 1.500M8 13.500a5.500 5.500 0 1 0 0-11 5.500 5.500 0 0 0 0 11z', extension: 'M6 3h4v2.500h3V13H3V5.500h3zM6 5.500h4',
  column: 'M5 3h6v10H5zM5 6.300h6M5 9.600h6', key: 'M10 2.500a3.500 3.500 0 1 1-2.300 6.100L3 13.500H2.500V11L7 6.800A3.500 3.500 0 0 1 10 2.500zM11 5h.01', fk: 'M6.500 9.500l3-3M7 5l1.500-1.500a2.500 2.500 0 0 1 3.800 3.500L10.500 8.700M9 11l-1.500 1.500a2.500 2.500 0 0 1-3.800-3.500l1.800-1.700', index: 'M3 4h6M3 8h4M3 12h6M11 3v9M9.200 10.200L11 12l1.800-1.800', check: 'M3 8.500l3.200 3L13 4.500'
}
const ICON_CLASS: Record<string, string> = { table: 'i-table', foreign: 'i-table', view: 'i-view', matview: 'i-view', function: 'i-fn', procedure: 'i-fn', trigger: 'i-fn', sequence: 'i-type', type: 'i-type', key: 'i-key', fk: 'i-fk', schema: 'i-schema', folder: 'i-schema', database: 'i-db', server: 'i-db' }

export function Icon({ name, cls = '' }: { name: string; cls?: string }) {
  return <svg class={`icon ${ICON_CLASS[name] ?? ''} ${cls}`} viewBox="0 0 16 16" aria-hidden="true"><path d={PATHS[name] ?? PATHS.type} /></svg>
}

type BtnProps = { icon?: string; title?: string; onClick?: (e: MouseEvent) => unknown; disabled?: boolean; active?: boolean; primary?: boolean; danger?: boolean; id?: string; children?: ComponentChildren }
/** Toolbar button: an icon, a label, or both. `title` is also its accessible name. */
export function Btn({ icon, title, onClick, disabled, active, primary, danger, id, children }: BtnProps) {
  const cls = ['btn', !children && 'icon-only', active && 'active', primary && 'primary', danger && 'danger'].filter(Boolean).join(' ')
  return <button type="button" id={id} class={cls} title={title} aria-label={children ? undefined : title} aria-pressed={active} disabled={disabled} onClick={onClick}>{icon && <Icon name={icon} />}{children}</button>
}
export const Sep = () => <span class="sep" />
export const Spacer = () => <span class="spacer" />
export const Spinner = ({ text = 'Loading…' }: { text?: string }) => <div class="empty"><span class="spinner" /> {text}</div>
export const ErrorBox = ({ text, onRetry }: { text: string; onRetry?: () => void }) =>
  <div class="error" role="alert"><pre>{text}</pre>{onRetry && <Btn icon="refresh" onClick={onRetry}>Try again</Btn>}</div>

// ---------- layers: menus, dialogs, toasts ----------

function layer(): { root: HTMLElement; remove(): void } {
  const root = document.createElement('div')
  document.body.appendChild(root)
  return { root, remove: () => { render(null, root); root.remove() } }
}

export type MenuItem = { label: string; icon?: string; hint?: string; danger?: boolean; disabled?: boolean; checked?: boolean; onClick?: () => unknown; items?: MenuItems } | null | false | undefined | '-'
export type MenuItems = MenuItem[]

let closeMenu: (() => void) | null = null
/** Context or drop-down menu at a point. "-" draws a separator. */
export function showMenu(at: MouseEvent | { x: number; y: number }, items: MenuItems): void {
  if (at instanceof Event) at.preventDefault()
  closeMenu?.()
  const back = document.activeElement as HTMLElement | null
  const { root, remove } = layer()
  const close = () => {
    if (closeMenu !== close) return
    closeMenu = null
    window.removeEventListener('blur', close)
    remove()
    back?.focus?.({ preventScroll: true })
  }
  closeMenu = close
  window.addEventListener('blur', close)
  const p = at instanceof Event ? { x: at.clientX, y: at.clientY } : at
  render(<div class="menu-layer" onPointerDown={(e) => { if (e.target === e.currentTarget) close() }} onContextMenu={(e) => { e.preventDefault(); if (e.target === e.currentTarget) close() }}>
    <Menu items={items} x={p.x} y={p.y} close={close} />
  </div>, root)
}

function Menu({ items, x, y, close, sub, back }: { items: MenuItems; x: number; y: number; close: () => void; sub?: number; back?: () => void }) {
  const list = items.filter((i): i is Exclude<MenuItem, null | false | undefined> => Boolean(i))
    .filter((i, n, a) => i !== '-' || (n > 0 && n < a.length - 1 && a[n - 1] !== '-'))
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: x, top: y })
  const [cur, setCur] = useState(-1)
  const [open, setOpen] = useState<{ i: number; x: number; y: number; w: number } | null>(null)
  useLayoutEffect(() => {
    const el = ref.current as HTMLDivElement
    const r = el.getBoundingClientRect()
    let left = x
    if (x + r.width > innerWidth - 4) left = Math.max(4, sub !== undefined ? x - r.width - sub : innerWidth - r.width - 4)
    setPos({ left, top: Math.max(4, Math.min(y, innerHeight - r.height - 4)) })
    el.focus()
  }, [])
  const enter = (i: number) => {
    const it = list[i]
    if (!it || it === '-' || it.disabled) return
    if (it.items) {
      const r = (ref.current as HTMLDivElement).children[i].getBoundingClientRect()
      setOpen({ i, x: r.right - 2, y: r.top - 5, w: r.width - 4 })
    } else { close(); it.onClick?.() }
  }
  const move = (d: number) => {
    let i = cur
    for (let n = 0; n < list.length; n++) { i = (i + d + list.length) % list.length; const it = list[i]; if (it !== '-' && !it.disabled) break }
    setCur(i)
    ref.current?.children[i]?.scrollIntoView({ block: 'nearest' })
  }
  const onKey = (e: KeyboardEvent) => {
    const k = e.key
    if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Enter', 'Escape', 'Tab'].includes(k)) return
    e.preventDefault(); e.stopPropagation()
    if (k === 'ArrowDown') move(1)
    else if (k === 'ArrowUp') move(cur < 0 ? 0 : -1)
    else if (k === 'Enter') enter(cur)
    else if (k === 'ArrowRight') { const it = list[cur]; if (it && it !== '-' && it.items) enter(cur) } else if (k === 'ArrowLeft') back?.()
    else close()
  }
  return <>
    <div class="menu" role="menu" tabIndex={-1} ref={ref} style={pos} onKeyDown={onKey}>
      {list.map((it, i) => it === '-' ? <div class="menu-sep" key={i} /> :
        <div key={i} role="menuitem" aria-disabled={it.disabled} class={`menu-item ${it.danger ? 'danger' : ''} ${it.disabled ? 'disabled' : ''} ${i === cur || open?.i === i ? 'cur' : ''}`}
          onPointerEnter={() => { setCur(i); if (it.items) enter(i); else setOpen(null) }} onClick={() => enter(i)}>
          {it.checked !== undefined ? <span class="menu-check">{it.checked ? '✓' : ''}</span> : <Icon name={it.icon ?? ''} cls={it.icon ? '' : 'blank'} />}
          <span class="menu-label">{it.label}</span>{it.hint && <span class="menu-hint">{it.hint}</span>}{it.items && <Icon name="chevron" />}
        </div>)}
    </div>
    {open && <Menu key={open.i} items={(list[open.i] as { items: MenuItems }).items} x={open.x} y={open.y} sub={open.w} close={close} back={() => { setOpen(null); ref.current?.focus() }} />}
  </>
}

/**
 * Opens a dialog; resolves with what `close` was given, or undefined when dismissed.
 *   const name = await dialog<string>('Rename', (close) => <MyForm onOk={close} />)
 */
export function dialog<T>(title: string, body: (close: (v?: T) => void) => VNode, opts: { wide?: boolean } = {}): Promise<T | undefined> {
  return new Promise((resolve) => {
    const back = document.activeElement as HTMLElement | null
    const { root, remove } = layer()
    const close = (v?: T) => { remove(); back?.focus?.({ preventScroll: true }); resolve(v) }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
      if (e.key === 'Tab') {
        const f = [...root.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select,textarea,[tabindex="0"],[contenteditable="true"]')]
        const edge = e.shiftKey ? f[0] : f[f.length - 1]
        if (f.length && document.activeElement === edge) { e.preventDefault(); (e.shiftKey ? f[f.length - 1] : f[0]).focus() }
      }
    }
    render(<div class="dialog-layer" onKeyDown={onKey}>
      <div class={`dialog ${opts.wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div class="dialog-head"><span>{title}</span><Btn icon="close" title="Close" onClick={() => close()} /></div>
        {body(close)}
      </div>
    </div>, root)
    const first = root.querySelector<HTMLElement>('[autofocus]') ?? root.querySelector<HTMLElement>('.dialog-body input, .dialog-body textarea, .dialog-body select') ?? root.querySelector<HTMLElement>('.dialog-foot .primary')
    first?.focus()
    if (first instanceof HTMLInputElement) first.select()
  })
}

export async function confirmDialog(title: string, text: ComponentChildren, ok = 'OK', danger = false): Promise<boolean> {
  return Boolean(await dialog<boolean>(title, (close) => <>
    <div class="dialog-body">{text}</div>
    <div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><Btn primary={!danger} danger={danger} onClick={() => close(true)}>{ok}</Btn></div>
  </>))
}

/** Asks for one line of text; undefined when dismissed. */
export function promptDialog(title: string, label: string, value = '', ok = 'OK'): Promise<string | undefined> {
  return dialog<string>(title, (close) => <PromptBody label={label} value={value} ok={ok} close={close} />)
}
function PromptBody({ label, value, ok, close }: { label: string; value: string; ok: string; close: (v?: string) => void }) {
  const [v, setV] = useState(value)
  return <form onSubmit={(e) => { e.preventDefault(); if (v.trim()) close(v.trim()) }}>
    <div class="dialog-body"><Field label={label}><input value={v} onInput={(e) => setV(e.currentTarget.value)} spellcheck={false} /></Field></div>
    <div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><button class="btn primary" disabled={!v.trim()}>{ok}</button></div>
  </form>
}

export function toast(text: string, kind: 'ok' | 'error' = 'ok'): void {
  document.querySelector('.toast')?.parentElement?.remove()
  const { root, remove } = layer()
  render(<div class={`toast ${kind}`} role="status"><span>{text}</span>{kind === 'error' && <Btn icon="close" title="Close" onClick={remove} />}</div>, root)
  if (kind === 'ok') setTimeout(remove, 3500)
}
/** Runs an action and shows its failure as a toast. */
export const attempt = async (fn: () => unknown): Promise<void> => { try { await fn() } catch (e) { toast(errText(e), 'error') } }

// ---------- SQL review: nothing changes the structure before the person has seen the SQL ----------

/** Shows the statements and runs them on request; true when they ran. */
export async function reviewAndRun(title: string, conn: string, plan: SqlPlan, opts: { ok?: string; danger?: boolean; schema?: string; readOnly?: boolean } = {}): Promise<boolean> {
  if (!plan.statements.length) { toast('Nothing to change'); return false }
  return Boolean(await dialog<boolean>(title, (close) => <PlanBody conn={conn} plan={plan} opts={opts} close={close} />, { wide: true }))
}
function PlanBody({ conn, plan, opts, close }: { conn: string; plan: SqlPlan; opts: { ok?: string; danger?: boolean; schema?: string; readOnly?: boolean }; close: (v?: boolean) => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const sql = plan.statements.map((s) => (/;\s*$/.test(s) ? s : `${s};`)).join('\n')
  const run = async () => {
    setBusy(true); setError(null)
    try { await req('ddl.execute', { conn, schema: opts.schema, statements: plan.statements }); close(true) } catch (e) { setError(errText(e)); setBusy(false) }
  }
  return <>
    <div class="dialog-body">
      {plan.warnings.map((w) => <div class="warning"><Icon name="warn" /> {w}</div>)}
      <pre class="sql-preview">{sql}</pre>
      {error && <ErrorBox text={error} />}
    </div>
    <div class="dialog-foot">
      <Btn icon="copy" onClick={async () => { if (await copyText(sql)) toast('SQL copied') }}>Copy</Btn><Spacer />
      <Btn onClick={() => close()}>Cancel</Btn>
      <Btn primary={!opts.danger} danger={opts.danger} disabled={busy || opts.readOnly} title={opts.readOnly ? 'Read-only connection' : undefined} onClick={run}>{busy ? 'Running…' : opts.ok ?? 'Execute'}</Btn>
    </div>
  </>
}
/** Plans an explorer action, shows its SQL and runs it on request. */
export async function runAction(title: string, conn: string, action: ObjectAction, opts: { ok?: string; danger?: boolean; readOnly?: boolean } = {}): Promise<boolean> {
  return reviewAndRun(title, conn, await req('ddl.action', { conn, action }), opts)
}

// ---------- forms and layout ----------

export const Field = ({ label, hint, children }: { label: string; hint?: string; children: ComponentChildren }) =>
  <label class="field"><span class="field-label">{label}</span>{children}{hint && <span class="field-hint">{hint}</span>}</label>
export const Check = ({ label, checked, onChange, disabled }: { label: ComponentChildren; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) =>
  <label class="check"><input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.currentTarget.checked)} /><span>{label}</span></label>
export function Select<T extends string>({ value, options, onChange, title, disabled, id }: { value: T; options: Array<[T, string]>; onChange: (v: T) => void; title?: string; disabled?: boolean; id?: string }) {
  return <select id={id} value={value} title={title} aria-label={title} disabled={disabled} onChange={(e) => onChange(e.currentTarget.value as T)}>{options.map(([v, l]) => <option value={v} key={v} selected={v === value}>{l}</option>)}</select>
}

/** Two panes with a draggable border. `size` is the second pane's share in percent. Without a second
 * pane the first fills the space and stays mounted, so it keeps its selection and scroll position. */
export function Split({ dir, size, onSize, children }: { dir: 'row' | 'column'; size: number; onSize: (n: number) => void; children: [ComponentChildren, ComponentChildren] }) {
  const ref = useRef<HTMLDivElement>(null)
  const drag = useCallback((e: PointerEvent) => {
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)
    const box = (ref.current as HTMLDivElement).getBoundingClientRect()
    const move = (m: PointerEvent) => {
      const part = dir === 'row' ? (box.right - m.clientX) / box.width : (box.bottom - m.clientY) / box.height
      onSize(Math.round(Math.min(90, Math.max(8, part * 100))))
    }
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up) }
    el.addEventListener('pointermove', move)
    el.addEventListener('pointerup', up)
  }, [dir, onSize])
  const style = (n: number): JSX.CSSProperties => ({ flex: `${n} 1 0` })
  return <div class={`split ${dir}`} ref={ref}>
    <div class="pane" style={style(100 - size)}>{children[0]}</div>
    {children[1] && <div class="gutter" role="separator" onPointerDown={drag} />}
    {children[1] && <div class="pane" style={style(size)}>{children[1]}</div>}
  </div>
}

/** Loads something when `deps` change; keeps the old data while reloading. */
export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | null; error: string | null; loading: boolean; reload: () => void } {
  const [s, set] = useState<{ data: T | null; error: string | null; loading: boolean }>({ data: null, error: null, loading: true })
  const [n, setN] = useState(0)
  useEffect(() => {
    let on = true
    set((x) => ({ ...x, loading: true }))
    fn().then((data) => on && set({ data, error: null, loading: false }), (e) => on && set((x) => ({ ...x, error: errText(e), loading: false })))
    return () => { on = false }
  }, [...deps, n])
  return { ...s, reload: useCallback(() => setN((x) => x + 1), []) }
}
