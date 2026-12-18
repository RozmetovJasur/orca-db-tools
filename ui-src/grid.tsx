// The data grid of tables and query results. Draws only the cells on screen, so wide and long
// results stay quick. It knows nothing about SQL: values and edits go through its props.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { Cell, CellEdit } from '../src/protocol'
import { Icon, showMenu } from './components'
import { isNumeric, mod } from './core'
import { boxed, pasted, unboxed } from './copyas'

export type GridColumn = { name: string; type: string; pk?: boolean; fk?: string | null; sort?: 'asc' | 'desc'; sortIndex?: number; title?: string }
export type GridCell = { text: Cell | undefined; state?: 'edited' | 'default'; clipped?: boolean }
export type Pos = { r: number; c: number }
/** Selected rectangle: `a` is where it began, `f` the focused cell. */
export type Selection = { a: Pos; f: Pos }
export type GridApi = { focus(): void; select(p: Pos): void; edit(p: Pos): void; selection(): Selection | null }

const ROW = 23
const HEAD = 25
const NUM = 52

type Props = {
  columns: GridColumn[]
  rowCount: number
  /** Changes when other rows take these places: an open editor must not land on them. */
  version?: number
  cell: (r: number, c: number) => GridCell
  rowState?: (r: number) => string
  rowLabel?: (r: number) => string
  canEdit?: (r: number, c: number) => boolean
  /** Choices for a cell (enum, boolean): picked from a list instead of typed. */
  choices?: (c: number) => string[] | null
  nullable?: (c: number) => boolean
  /** The whole value of a cut cell. */
  full?: (r: number, c: number) => Promise<Cell>
  onEdit?: (edits: Array<{ r: number; c: number; value: CellEdit }>) => void
  onSort?: (c: number, add: boolean) => void
  onFollow?: (r: number, c: number) => void
  onMenu?: (e: MouseEvent | { x: number; y: number }, s: Selection) => void
  onHeadMenu?: (e: MouseEvent, c: number) => void
  onRow?: (r: number) => void
  onSelect?: (s: Selection | null) => void
  onCopy?: (s: Selection) => void
  /** Keys the grid does not use itself; true when handled. */
  onKey?: (e: KeyboardEvent, s: Selection | null) => boolean
  widths?: Record<string, number>
  onWidths?: (w: Record<string, number>) => void
  api?: (a: GridApi) => void
  initialScroll?: { top: number; left: number }
  onScroll?: (s: { top: number; left: number }) => void
}

export const rect = (s: Selection) => ({ r1: Math.min(s.a.r, s.f.r), r2: Math.max(s.a.r, s.f.r), c1: Math.min(s.a.c, s.f.c), c2: Math.max(s.a.c, s.f.c) })

const measure = (() => { let ctx: CanvasRenderingContext2D | null = null; return (s: string, font: string) => { ctx ??= document.createElement('canvas').getContext('2d'); if (!ctx) return s.length * 7; ctx.font = font; return ctx.measureText(s).width } })()

export function Grid(p: Props) {
  const box = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ top: p.initialScroll?.top ?? 0, left: p.initialScroll?.left ?? 0, w: 800, h: 400 })
  const [sel, setSelState] = useState<Selection | null>(null)
  const [edit, setEdit] = useState<(Pos & { text: string; all: boolean }) | null>(null)
  const live = useRef({ sel, edit, p })
  live.current = { sel, edit, p }

  const auto = useMemo(() => {
    const font = `12px ${getComputedStyle(document.body).getPropertyValue('--mono') || 'monospace'}`
    return p.columns.map((c, ci) => {
      let w = measure(c.name, `600 ${font}`) + 44
      for (let r = 0; r < Math.min(p.rowCount, 60); r++) {
        const t = p.cell(r, ci).text
        w = Math.max(w, t ? measure(t.slice(0, 60).split('\n')[0], font) + 20 : 48)
      }
      return Math.round(Math.min(340, Math.max(56, w)))
    })
    // Widths follow a new set of columns, not every edit
  }, [p.columns.map((c) => c.name).join('\u0000'), p.rowCount > 0])
  const widths = p.columns.map((c, i) => p.widths?.[c.name] ?? auto[i])
  const lefts = useMemo(() => { const a = [NUM]; for (const w of widths) a.push(a[a.length - 1] + w); return a }, [widths.join()])
  const total = lefts[lefts.length - 1]

  const setSel = (s: Selection | null) => { live.current.sel = s; setSelState(s); live.current.p.onSelect?.(s) }
  const reveal = ({ r, c }: Pos) => {
    const el = box.current as HTMLDivElement
    const top = r * ROW
    if (top < el.scrollTop) el.scrollTop = top
    else if (top + ROW + HEAD > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW + HEAD - el.clientHeight
    if (lefts[c] - NUM < el.scrollLeft) el.scrollLeft = lefts[c] - NUM
    else if (lefts[c + 1] > el.scrollLeft + el.clientWidth) el.scrollLeft = Math.min(lefts[c] - NUM, lefts[c + 1] - el.clientWidth)
  }
  const moveTo = (f: Pos, extend = false) => {
    // The newest props: a row added a moment ago must not be clamped back to the one above it
    const { rowCount, columns } = live.current.p
    const now = live.current.sel
    const q = { r: Math.max(0, Math.min(rowCount - 1, f.r)), c: Math.max(0, Math.min(columns.length - 1, f.c)) }
    setSel({ a: extend && now ? now.a : q, f: q })
    reveal(q)
  }

  useLayoutEffect(() => {
    const el = box.current as HTMLDivElement
    const size = () => setView((v) => ({ ...v, w: el.clientWidth, h: el.clientHeight }))
    size()
    if (p.initialScroll) { el.scrollTop = p.initialScroll.top; el.scrollLeft = p.initialScroll.left }
    const o = new ResizeObserver(size)
    o.observe(el)
    return () => o.disconnect()
  }, [])
  useEffect(() => {
    // Rows went away under the selection (a new page, a discarded insert)
    if (sel && (Math.max(sel.a.r, sel.f.r) >= p.rowCount || Math.max(sel.a.c, sel.f.c) >= p.columns.length)) setSel(null)
  }, [p.rowCount, p.columns.length])

  useEffect(() => { live.current.edit = null; setEdit(null) }, [p.version])

  const startEdit = async (q: Pos, text?: string) => {
    if (!p.canEdit?.(q.r, q.c)) return
    const cur = p.cell(q.r, q.c)
    const choices = p.choices?.(q.c)
    if (choices && text === undefined) {
      const el = box.current as HTMLDivElement
      const b = el.getBoundingClientRect()
      showMenu({ x: b.left + lefts[q.c] - el.scrollLeft, y: b.top + HEAD + (q.r + 1) * ROW - el.scrollTop }, [
        ...choices.map((v) => ({ label: v === '' ? "''" : v, checked: cur.text === v, onClick: () => p.onEdit?.([{ ...q, value: v }]) })),
        p.nullable?.(q.c) !== false && '-', p.nullable?.(q.c) !== false && { label: 'NULL', checked: cur.text === null, onClick: () => p.onEdit?.([{ ...q, value: null }]) }
      ])
      return
    }
    let value = cur.text ?? ''
    if (cur.clipped && p.full) {
      const version = p.version
      value = (await p.full(q.r, q.c)) ?? ''
      // The rows may have changed while the value was on its way
      if (live.current.p.version !== version) return
    }
    live.current.edit = { ...q, text: text ?? value, all: text === undefined }
    setEdit(live.current.edit)
  }
  const endEdit = (commit: boolean, el?: HTMLTextAreaElement | null) => {
    const e = live.current.edit
    if (!e) return
    live.current.edit = null
    setEdit(null)
    if (commit && el) {
      const before = live.current.p.cell(e.r, e.c)
      // An editor opened on NULL and left empty keeps NULL; Enter on an untouched value changes nothing
      const untouched = e.all ? el.value === boxed(e.text) : before.text !== null && before.text !== undefined && !before.clipped && el.value === boxed(before.text)
      if (!untouched) live.current.p.onEdit?.([{ r: e.r, c: e.c, value: unboxed(el.value, before.text) }])
    }
    box.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    p.api?.({
      focus: () => box.current?.focus({ preventScroll: true }),
      select: (q) => { moveTo(q); box.current?.focus({ preventScroll: true }) },
      edit: (q) => { moveTo(q); void startEdit(q) },
      selection: () => live.current.sel
    })
  })

  const onKey = (e: KeyboardEvent) => {
    if (edit) return
    const m = mod(e)
    if (p.onKey?.(e, sel)) { e.preventDefault(); return }
    if (m && e.key.toLowerCase() === 'a') { e.preventDefault(); if (p.rowCount) setSel({ a: { r: 0, c: 0 }, f: { r: p.rowCount - 1, c: p.columns.length - 1 } }); return }
    if (!p.rowCount || !p.columns.length) return
    const f = sel?.f ?? { r: 0, c: 0 }
    const page = Math.max(1, Math.floor(view.h / ROW) - 2)
    const to: Record<string, Pos> = {
      ArrowDown: { r: m ? p.rowCount - 1 : f.r + 1, c: f.c }, ArrowUp: { r: m ? 0 : f.r - 1, c: f.c }, ArrowLeft: { r: f.r, c: m ? 0 : f.c - 1 }, ArrowRight: { r: f.r, c: m ? p.columns.length - 1 : f.c + 1 },
      Home: { r: m ? 0 : f.r, c: 0 }, End: { r: m ? p.rowCount - 1 : f.r, c: p.columns.length - 1 }, PageDown: { r: f.r + page, c: f.c }, PageUp: { r: f.r - page, c: f.c }
    }
    if (to[e.key]) { e.preventDefault(); moveTo(sel ? to[e.key] : f, e.shiftKey); return }
    if (!sel) return
    if (e.key === 'Tab') { e.preventDefault(); moveTo({ r: f.r, c: f.c + (e.shiftKey ? -1 : 1) }) } else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); void startEdit(f) } else if (e.key === 'Escape') setSel(null)
    else if (m && e.key.toLowerCase() === 'c') { e.preventDefault(); p.onCopy?.(sel) } else if (m && e.key.toLowerCase() === 'b') { e.preventDefault(); p.onFollow?.(f.r, f.c) } else if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) {
      e.preventDefault()
      const b = (box.current as HTMLDivElement).getBoundingClientRect()
      p.onMenu?.({ x: b.left + lefts[f.c] - view.left + 20, y: b.top + HEAD + f.r * ROW - view.top + 12 }, sel)
    } else if (e.key.length === 1 && !m && !e.altKey) { if (p.canEdit?.(f.r, f.c)) { e.preventDefault(); void startEdit(f, e.key) } }
  }
  const onPaste = (e: ClipboardEvent) => {
    if (edit || !sel || !p.onEdit) return
    const text = e.clipboardData?.getData('text/plain')
    if (!text) return
    e.preventDefault()
    const b = rect(sel)
    const data = pasted(text, b.r1 === b.r2 && b.c1 === b.c2)
    const single = data.length === 1 && data[0].length === 1
    const out: Array<{ r: number; c: number; value: CellEdit }> = []
    const rows = single ? b.r2 - b.r1 + 1 : data.length
    for (let i = 0; i < rows; i++) {
      const row = single ? Array(b.c2 - b.c1 + 1).fill(data[0][0]) as Cell[] : data[i]
      row.forEach((v, j) => { const q = { r: b.r1 + i, c: b.c1 + j }; if (q.r < p.rowCount && q.c < p.columns.length && p.canEdit?.(q.r, q.c)) out.push({ ...q, value: v }) })
    }
    if (out.length) p.onEdit(out)
  }

  /** Follows the pointer from a press on a cell, row number or the corner. */
  const at = (e: MouseEvent): Pos => {
    const el = box.current as HTMLDivElement
    const b = el.getBoundingClientRect()
    const x = e.clientX - b.left + el.scrollLeft
    let c = 0
    while (c < p.columns.length - 1 && lefts[c + 1] <= x) c++
    return { r: Math.max(0, Math.min(p.rowCount - 1, Math.floor((e.clientY - b.top - HEAD + el.scrollTop) / ROW))), c }
  }
  const press = (e: PointerEvent, rowMode: boolean) => {
    if (e.button === 2) {
      const q = at(e)
      const b = sel && rect(sel)
      if (!b || q.r < b.r1 || q.r > b.r2 || (!rowMode && (q.c < b.c1 || q.c > b.c2))) setSel(rowMode ? { a: { r: q.r, c: 0 }, f: { r: q.r, c: p.columns.length - 1 } } : { a: q, f: q })
      return
    }
    if (e.button !== 0) return
    const q = at(e)
    const lastCol = p.columns.length - 1
    const begin = e.shiftKey && sel ? sel.a : rowMode ? { r: q.r, c: 0 } : q
    const drag = (m: PointerEvent) => { const f = at(m); setSel({ a: begin, f: rowMode ? { r: f.r, c: lastCol } : f }) }
    setSel({ a: begin, f: rowMode ? { r: q.r, c: lastCol } : q })
    const up = () => { window.removeEventListener('pointermove', drag); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', drag)
    window.addEventListener('pointerup', up)
  }
  const resize = (e: PointerEvent, c: number) => {
    e.stopPropagation(); e.preventDefault()
    const x = e.clientX
    const w = widths[c]
    const move = (m: PointerEvent) => p.onWidths?.({ ...live.current.p.widths, [p.columns[c].name]: Math.max(36, w + m.clientX - x) })
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const r0 = Math.max(0, Math.floor(view.top / ROW) - 4)
  const r1 = Math.min(p.rowCount, Math.ceil((view.top + view.h) / ROW) + 4)
  let c0 = 0
  while (c0 < p.columns.length - 1 && lefts[c0 + 1] < view.left) c0++
  let c1 = c0
  while (c1 < p.columns.length && lefts[c1] < view.left + view.w + 60) c1++
  const b = sel && rect(sel)
  const cols = Array.from({ length: c1 - c0 }, (_, i) => c0 + i)

  return <div class="grid" ref={box} tabIndex={0} role="grid" aria-rowcount={p.rowCount} aria-colcount={p.columns.length} onKeyDown={onKey} onPaste={onPaste}
    onScroll={(e) => { const t = e.currentTarget; setView((v) => ({ ...v, top: t.scrollTop, left: t.scrollLeft })); p.onScroll?.({ top: t.scrollTop, left: t.scrollLeft }) }}>
    <div class="grid-in" style={{ width: total, height: HEAD + p.rowCount * ROW }}>
      <div class="grid-head" style={{ width: total }}>
        <div class="num corner" title="Select all" onClick={() => p.rowCount && setSel({ a: { r: 0, c: 0 }, f: { r: p.rowCount - 1, c: p.columns.length - 1 } })} />
        {cols.map((c) => {
          const k = p.columns[c]
          return <div key={c} role="columnheader" data-col={k.name} class={`hcell ${b && c >= b.c1 && c <= b.c2 ? 'in' : ''}`} style={{ left: lefts[c], width: widths[c] }} title={k.title ?? `${k.name}: ${k.type}`}
            onClick={(e) => p.onSort?.(c, e.shiftKey)} onContextMenu={(e) => { e.preventDefault(); p.onHeadMenu?.(e, c) }}>
            {k.pk ? <Icon name="key" /> : k.fk ? <Icon name="fk" /> : null}<span class="ellipsis">{k.name}</span>
            {k.sort && <span class="sort">{k.sort === 'asc' ? '▲' : '▼'}{k.sortIndex ? <sub>{k.sortIndex}</sub> : null}</span>}
            {p.onWidths && <span class="resize" onPointerDown={(e) => resize(e, c)} onClick={(e) => e.stopPropagation()} onDblClick={(e) => { e.stopPropagation(); const { [k.name]: _, ...rest } = p.widths ?? {}; p.onWidths?.(rest) }} />}
          </div>
        })}
      </div>
      {Array.from({ length: Math.max(0, r1 - r0) }, (_, i) => r0 + i).map((r) => <div key={r} role="row" data-row={r} class={`grow ${r % 2 ? 'odd' : ''} ${p.rowState?.(r) ?? ''}`} style={{ top: HEAD + r * ROW, width: total }}>
        <div class={`num ${b && r >= b.r1 && r <= b.r2 ? 'in' : ''}`} onPointerDown={(e) => press(e, true)} onDblClick={() => p.onRow?.(r)} onContextMenu={(e) => { e.preventDefault(); if (live.current.sel) p.onMenu?.(e, live.current.sel) }}>{p.rowLabel?.(r) ?? r + 1}</div>
        {cols.map((c) => {
          const v = p.cell(r, c)
          const k = p.columns[c]
          const cls = ['cell']
          if (v.state) cls.push(v.state)
          if (v.text === null || v.text === undefined) cls.push('null')
          else if (isNumeric(k.type)) cls.push('num-cell')
          if (b && r >= b.r1 && r <= b.r2 && c >= b.c1 && c <= b.c2) cls.push('in')
          if (sel && sel.f.r === r && sel.f.c === c) cls.push('focus')
          const text = v.text === undefined ? (v.state === 'default' ? '<default>' : '<null>') : v.text === null ? '<null>' : v.text.length > 300 ? v.text.slice(0, 300) : v.text
          return <div key={c} role="gridcell" class={cls.join(' ')} style={{ left: lefts[c], width: widths[c] }} onPointerDown={(e) => press(e, false)} onDblClick={() => startEdit({ r, c })}
            onContextMenu={(e) => { e.preventDefault(); if (live.current.sel) p.onMenu?.(e, live.current.sel) }} title={v.text && v.text.length > 30 ? v.text.slice(0, 1200) : undefined}>
            <span class="ellipsis">{text.replace(/\r?\n/g, ' ↵ ')}{v.clipped ? '…' : ''}</span>
            {k.fk && v.text !== null && v.text !== undefined && p.onFollow && <button class="follow" tabIndex={-1} title={`Go to ${k.fk}`} onPointerDown={(e) => e.stopPropagation()} onClick={() => p.onFollow?.(r, c)}><Icon name="link" /></button>}
          </div>
        })}
      </div>)}
      {edit && <CellEditor key={`${edit.r}:${edit.c}`} e={edit} left={lefts[edit.c]} top={HEAD + edit.r * ROW} width={Math.max(widths[edit.c], 160)} end={endEdit}
        next={(d) => moveTo({ r: edit.r, c: edit.c + d })} setNull={() => { endEdit(false); p.onEdit?.([{ r: edit.r, c: edit.c, value: null }]) }} />}
    </div>
  </div>
}

function CellEditor({ e, left, top, width, end, next, setNull }: { e: { text: string; all: boolean }; left: number; top: number; width: number; end: (commit: boolean, el?: HTMLTextAreaElement | null) => void; next: (d: number) => void; setNull: () => void }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  const fit = () => { const t = ref.current as HTMLTextAreaElement; t.style.height = 'auto'; t.style.height = `${Math.min(220, Math.max(ROW + 1, t.scrollHeight + 2))}px` }
  useLayoutEffect(() => { const t = ref.current as HTMLTextAreaElement; t.focus(); if (e.all) t.select(); else t.setSelectionRange(t.value.length, t.value.length); fit() }, [])
  return <textarea class="cell-editor" ref={ref} rows={1} spellcheck={false} defaultValue={e.text} style={{ left, top, width }} onInput={fit} onBlur={() => end(true, ref.current)}
    onKeyDown={(k) => {
      k.stopPropagation()
      if (k.key === 'Escape') { k.preventDefault(); end(false) } else if (k.key === 'Enter' && !k.shiftKey && !k.altKey) { k.preventDefault(); end(true, ref.current) } else if (k.key === 'Tab') { k.preventDefault(); end(true, ref.current); next(k.shiftKey ? -1 : 1) } else if (k.key === 'Backspace' && mod(k) && k.altKey) { k.preventDefault(); setNull() }
    }} />
}

/** Count, sum, average, smallest and largest of the selected cells, for the status bar. */
export function selectionInfo(s: Selection | null, columns: GridColumn[], cell: Props['cell']): string {
  if (!s) return ''
  const b = rect(s)
  const n = (b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1)
  if (n < 2 || n > 200_000) return n > 1 ? `${n} cells` : ''
  let nums = 0; let sum = 0; let min = Infinity; let max = -Infinity
  for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) {
    const t = cell(r, c).text
    if (t === null || t === undefined || !isNumeric(columns[c].type) || t === '' || !Number.isFinite(Number(t))) continue
    const x = Number(t); nums++; sum += x; min = Math.min(min, x); max = Math.max(max, x)
  }
  const f = (x: number) => String(Number(x.toPrecision(12)))
  return `${b.r2 - b.r1 + 1} × ${b.c2 - b.c1 + 1}${nums > 1 ? `   Sum ${f(sum)}   Avg ${f(sum / nums)}   Min ${f(min)}   Max ${f(max)}` : ''}`
}
