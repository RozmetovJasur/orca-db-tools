// ER diagram of a schema: tables as boxes, foreign keys as lines. Pan, zoom, drag, export.
import type { ComponentChildren } from 'preact'
import { useEffect, useMemo, useRef, useState } from 'preact/hooks'
import type { TableStructure } from '../src/protocol'
import { Btn, dialog, ErrorBox, Select, Sep, showMenu, Spacer, Spinner, toast, useAsync } from './components'
import { errText, load, openTab, plural, req, save } from './core'
import { layoutGraph } from './layout'
import type { ViewProps } from './views'

type Mode = 'all' | 'keys' | 'names'
type Pos = Record<string, [number, number]>
type Box = { t: TableStructure; x: number; y: number; w: number; h: number; cols: TableStructure['columns'] }

const HEAD = 24
const ROW = 17
const PAD = 6
const KEY_PATH = 'M10 2.500a3.500 3.500 0 1 1-2.300 6.100L3 13.500H2.500V11L7 6.800A3.500 3.500 0 0 1 10 2.500z'
const FK_PATH = 'M6.500 9.500l3-3M7 5l1.500-1.500a2.500 2.500 0 0 1 3.800 3.500L10.500 8.700M9 11l-1.500 1.500a2.500 2.500 0 0 1-3.800-3.500l1.800-1.700'
const FONT = 'system-ui, -apple-system, "Segoe UI", sans-serif'

/** The theme's colours as real values: an exported SVG has no CSS variables to look them up in. */
function palette() {
  const probe = document.createElement('span')
  probe.style.cssText = 'position:absolute;visibility:hidden'
  document.body.appendChild(probe)
  const get = (v: string, prop: 'color' | 'backgroundColor' = 'color') => { probe.style.color = ''; probe.style.color = `var(${v})`; return getComputedStyle(probe)[prop] }
  const p = {
    bg: get('--bg'), fg: get('--fg'), card: get('--card'), muted: get('--muted'), mutedFg: get('--muted-fg'), border: get('--border'), primary: get('--primary'),
    table: get('--i-table'), key: get('--i-key'), accent: get('--accent')
  }
  probe.remove()
  return p
}
type Pal = ReturnType<typeof palette>

const trunc = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s)

function visibleColumns(t: TableStructure, mode: Mode) {
  if (mode === 'names') return []
  if (mode === 'all') return t.columns
  const fk = new Set(t.foreignKeys.flatMap((f) => f.columns))
  return t.columns.filter((c) => c.pk || fk.has(c.name))
}
function sizeOf(t: TableStructure, cols: TableStructure['columns']): { w: number; h: number } {
  let w = trunc(t.name, 34).length * 7 + 34
  for (const c of cols) w = Math.max(w, 26 + c.name.length * 6.3 + 14 + trunc(c.type, 20).length * 5.8 + 12)
  return { w: Math.round(Math.min(380, Math.max(150, w))), h: HEAD + (cols.length ? cols.length * ROW + PAD : 0) }
}

/** The tables within `depth` foreign-key steps of `start`, in either direction. */
function neighbourhood(all: TableStructure[], schema: string, start: string, depth: number): Set<string> {
  const adj = new Map<string, Set<string>>()
  const link = (a: string, b: string) => { (adj.get(a) ?? adj.set(a, new Set()).get(a) as Set<string>).add(b); (adj.get(b) ?? adj.set(b, new Set()).get(b) as Set<string>).add(a) }
  for (const t of all) for (const f of t.foreignKeys) if (f.refSchema === schema) link(t.name, f.refTable)
  const seen = new Set([start])
  let edge = [start]
  for (let i = 0; i < depth; i++) {
    const next: string[] = []
    for (const n of edge) for (const m of adj.get(n) ?? []) if (!seen.has(m)) { seen.add(m); next.push(m) }
    edge = next
  }
  return seen
}

type Anchor = { x: number; y: number; dir: 1 | -1 }
function edgePath(a: Box, ai: number, b: Box, bi: number): { d: string; from: Anchor; to: Anchor } {
  const yOf = (box: Box, i: number) => box.y + (i >= 0 && box.cols.length ? HEAD + i * ROW + ROW / 2 : HEAD / 2)
  const ya = yOf(a, ai)
  const yb = yOf(b, bi)
  let from: Anchor
  let to: Anchor
  if (a.x + a.w + 16 <= b.x) { from = { x: a.x + a.w, y: ya, dir: 1 }; to = { x: b.x, y: yb, dir: -1 } }
  else if (b.x + b.w + 16 <= a.x) { from = { x: a.x, y: ya, dir: -1 }; to = { x: b.x + b.w, y: yb, dir: 1 } }
  else { from = { x: a.x + a.w, y: ya, dir: 1 }; to = { x: b.x + b.w, y: yb, dir: 1 } }
  const reach = from.dir === to.dir ? 46 : Math.max(28, Math.abs(to.x - from.x) / 2)
  const d = `M${from.x} ${from.y}C${from.x + from.dir * reach} ${from.y} ${to.x + to.dir * reach} ${to.y} ${to.x} ${to.y}`
  return { d, from, to }
}

const num = (n: number) => Math.round(n * 10) / 10

export function DiagramView({ spec, saved, remember }: ViewProps<'diagram'>) {
  const key = `diagram:${spec.conn}|${spec.schema}`
  const graph = useAsync(() => req('meta.graph', { conn: spec.conn, schema: spec.schema }), [spec.conn, spec.schema])
  const [mode, setMode] = useState<Mode>((saved?.mode as Mode) ?? 'all')
  const [depth, setDepth] = useState<string>((saved?.depth as string) ?? (spec.table ? '1' : 'all'))
  const [focus, setFocus] = useState<string | null>((saved?.focus as string | undefined) ?? spec.table ?? null)
  const [view, setView] = useState<{ x: number; y: number; z: number } | null>((saved?.view as { x: number; y: number; z: number }) ?? null)
  const [moved, setMoved] = useState<Pos>({})
  const [hover, setHover] = useState<string | null>(null)
  const [selected, setSelected] = useState<string | null>(null)
  const [size, setSize] = useState({ w: 800, h: 500 })
  const [theme, setTheme] = useState(0)
  const host = useRef<HTMLDivElement>(null)
  const svg = useRef<SVGSVGElement>(null)
  const drag = useRef<{ kind: 'pan' | 'box'; id?: string; sx: number; sy: number; ox: number; oy: number; moved: boolean } | null>(null)
  const loadedPos = useRef(false)

  useEffect(() => { void load<Pos>(key, {}).then((p) => { setMoved(p); loadedPos.current = true }) }, [key])
  useEffect(() => { if (loadedPos.current) save(key, moved) }, [moved])
  useEffect(() => { remember({ mode, depth, focus, view }) }, [mode, depth, focus, view])
  // The size of the canvas, and a repaint when the theme changes (colours are resolved, not variables)
  useEffect(() => {
    const el = host.current as HTMLDivElement
    const measure = () => setSize({ w: el.clientWidth || 800, h: el.clientHeight || 500 })
    measure()
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    ro?.observe(el)
    window.addEventListener('resize', measure)
    const mo = new MutationObserver(() => setTheme((n) => n + 1))
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
    return () => { ro?.disconnect(); window.removeEventListener('resize', measure); mo.disconnect() }
  }, [])

  const tables = graph.data ?? []
  const shown = useMemo(() => {
    if (focus && depth !== 'all' && tables.some((t) => t.name === focus)) {
      const keep = neighbourhood(tables, spec.schema, focus, Number(depth))
      return tables.filter((t) => keep.has(t.name))
    }
    return tables
  }, [tables, focus, depth])

  const { boxes, edges, width, height } = useMemo(() => {
    const cols = new Map(shown.map((t) => [t.name, visibleColumns(t, mode)]))
    const sizes = new Map(shown.map((t) => [t.name, sizeOf(t, cols.get(t.name) as TableStructure['columns'])]))
    const names = new Set(shown.map((t) => t.name))
    const rel = shown.flatMap((t) => t.foreignKeys.filter((f) => f.refSchema === spec.schema && names.has(f.refTable)).map((f) => ({ from: t.name, to: f.refTable })))
    const lay = layoutGraph(shown.map((t) => ({ id: t.name, ...(sizes.get(t.name) as { w: number; h: number }) })), rel)
    const boxes = new Map<string, Box>()
    for (const t of shown) {
      const p = lay.pos.get(t.name) as { x: number; y: number }
      const m = moved[t.name]
      boxes.set(t.name, { t, x: m ? m[0] : p.x, y: m ? m[1] : p.y, ...(sizes.get(t.name) as { w: number; h: number }), cols: cols.get(t.name) as TableStructure['columns'] })
    }
    return { boxes, edges: rel, width: lay.width, height: lay.height }
  }, [shown, mode, moved])

  const fkLines = useMemo(() => {
    const out: Array<{ id: string; a: Box; b: Box; ai: number; bi: number; names: [string, string] }> = []
    for (const t of shown) for (const f of t.foreignKeys) {
      const a = boxes.get(t.name)
      const b = f.refSchema === spec.schema ? boxes.get(f.refTable) : undefined
      if (!a || !b) continue
      f.columns.forEach((c, i) => out.push({ id: `${t.name}.${f.name}.${i}`, a, b, ai: a.cols.findIndex((x) => x.name === c), bi: b.cols.findIndex((x) => x.name === f.refColumns[i]), names: [t.name, f.refTable] }))
    }
    return out
  }, [boxes, shown])

  const fit = (list: Box[] = [...boxes.values()]) => {
    if (!list.length) return setView({ x: 0, y: 0, z: 1 })
    const x0 = Math.min(...list.map((b) => b.x)), y0 = Math.min(...list.map((b) => b.y))
    const x1 = Math.max(...list.map((b) => b.x + b.w)), y1 = Math.max(...list.map((b) => b.y + b.h))
    const z = Math.min(1.2, Math.max(0.03, Math.min((size.w - 40) / (x1 - x0), (size.h - 40) / (y1 - y0))))
    setView({ z, x: (size.w - (x1 - x0) * z) / 2 - x0 * z, y: (size.h - (y1 - y0) * z) / 2 - y0 * z })
  }
  // The first picture, and a new one whenever the set of tables or the layout mode changes
  const sig = `${shown.length}:${focus}:${depth}:${mode}`
  const fitted = useRef('')
  useEffect(() => {
    if (!graph.data || fitted.current === sig) return
    const first = fitted.current === ''
    fitted.current = sig
    if (first && view) return
    fit()
  }, [graph.data, sig])

  const v = view ?? { x: 0, y: 0, z: 1 }
  const zoomAt = (f: number, cx = size.w / 2, cy = size.h / 2) => {
    const z = Math.min(2.5, Math.max(0.05, v.z * f))
    setView({ z, x: cx - ((cx - v.x) / v.z) * z, y: cy - ((cy - v.y) / v.z) * z })
  }
  // Wheel zoom needs a listener that may cancel the page scroll
  const live = useRef({ v, zoomAt })
  live.current = { v, zoomAt }
  useEffect(() => {
    const el = svg.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      const r = el.getBoundingClientRect()
      live.current.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), e.clientX - r.left, e.clientY - r.top)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [graph.data])

  const pal = useMemo(palette, [theme])
  const pointer = (e: PointerEvent) => { const r = (svg.current as SVGSVGElement).getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top } }
  const down = (e: PointerEvent, id?: string) => {
    if (e.button !== 0) return
    e.stopPropagation()
    ;(e.currentTarget as Element).setPointerCapture(e.pointerId)
    const p = pointer(e)
    const b = id ? boxes.get(id) : undefined
    drag.current = { kind: id ? 'box' : 'pan', id, sx: p.x, sy: p.y, ox: b ? b.x : v.x, oy: b ? b.y : v.y, moved: false }
    if (id) setSelected(id)
  }
  const move = (e: PointerEvent) => {
    const d = drag.current
    if (!d) return
    const p = pointer(e)
    const dx = p.x - d.sx, dy = p.y - d.sy
    if (!d.moved && Math.hypot(dx, dy) < 3) return
    d.moved = true
    if (d.kind === 'pan') setView({ ...v, x: d.ox + dx, y: d.oy + dy })
    else setMoved((m) => ({ ...m, [d.id as string]: [num(d.ox + dx / v.z), num(d.oy + dy / v.z)] }))
  }
  const up = () => { drag.current = null }

  const openData = (t: TableStructure) => void openTab({ kind: 'table', conn: spec.conn, schema: spec.schema, name: t.name, objectKind: t.kind }, true).catch((e) => toast(errText(e), 'error'))
  const menu = (e: MouseEvent, t: TableStructure) => showMenu(e, [
    { label: 'Open data', icon: 'table', onClick: () => openData(t) },
    { label: 'Edit table', icon: 'edit', disabled: t.kind !== 'table', onClick: () => void openTab({ kind: 'design', conn: spec.conn, schema: spec.schema, name: t.name }, true) },
    { label: 'DDL', icon: 'format', onClick: () => void openTab({ kind: 'object', conn: spec.conn, schema: spec.schema, name: t.name, objectKind: t.kind, id: t.name }, true) },
    '-',
    { label: 'Show only neighbours', icon: 'diagram', onClick: () => { setFocus(t.name); setDepth('1') } }
  ])
  const onKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).closest('select,input,button')) return
    const k = e.key
    const step = 60
    if (k === '+' || k === '=') zoomAt(1.25)
    else if (k === '-') zoomAt(0.8)
    else if (k === '0') fit()
    else if (k === 'ArrowLeft') setView({ ...v, x: v.x + step })
    else if (k === 'ArrowRight') setView({ ...v, x: v.x - step })
    else if (k === 'ArrowUp') setView({ ...v, y: v.y + step })
    else if (k === 'ArrowDown') setView({ ...v, y: v.y - step })
    else return
    e.preventDefault()
  }

  // ---- export: the picture as it is, with real colours ----
  const bounds = () => {
    const list = [...boxes.values()]
    const x0 = Math.min(...list.map((b) => b.x)) - 20, y0 = Math.min(...list.map((b) => b.y)) - 20
    return { x: x0, y: y0, w: Math.max(...list.map((b) => b.x + b.w)) + 20 - x0, h: Math.max(...list.map((b) => b.y + b.h)) + 20 - y0 }
  }
  const svgText = (): string => {
    const b = bounds()
    const node = (svg.current as SVGSVGElement).querySelector('g.dg-world') as SVGGElement
    const inner = node.innerHTML
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="${Math.ceil(b.w)}" height="${Math.ceil(b.h)}" viewBox="${b.x} ${b.y} ${b.w} ${b.h}" font-family='${FONT.replace(/"/g, '&quot;')}' font-size="11"><rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="${pal.bg}"/>${inner}</svg>`
  }
  const fileName = (ext: string) => `${spec.schema}${focus ? `-${focus}` : ''}.${ext}`
  const saveSvg = () => {
    if (!boxes.size) return
    if (!orca.files) return void toast('Saving files is not available here', 'error')
    // Called straight from the click: Orca wants the press that asked for the dialog
    orca.files.saveAs({ suggestedName: fileName('svg'), mimeType: 'image/svg+xml', data: svgText() }).then((r) => r.status === 'saved' && toast('Diagram saved'), (e) => toast(errText(e), 'error'))
  }
  const savePng = async () => {
    if (!boxes.size) return
    if (!orca.files) return void toast('Saving files is not available here', 'error')
    try {
      const b = bounds()
      const scale = Math.min(3, 12000 / Math.max(b.w, b.h))
      const img = new Image()
      await new Promise<void>((ok, bad) => { img.onload = () => ok(); img.onerror = () => bad(new Error('The browser could not draw the diagram')); img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgText())}` })
      const c = document.createElement('canvas')
      c.width = Math.ceil(b.w * scale); c.height = Math.ceil(b.h * scale)
      const g = c.getContext('2d') as CanvasRenderingContext2D
      g.scale(scale, scale); g.drawImage(img, 0, 0, b.w, b.h)
      const blob = await new Promise<Blob>((ok, bad) => c.toBlob((x) => (x ? ok(x) : bad(new Error('The picture is too large to save as PNG'))), 'image/png'))
      const data = await blob.arrayBuffer()
      const send = () => (orca.files as NonNullable<typeof orca.files>).saveAs({ suggestedName: fileName('png'), mimeType: 'image/png', data })
      try { const r = await send(); if (r.status === 'saved') toast('Diagram saved') } catch {
        // The press was spent while drawing: ask for another one
        await dialog('Save PNG', (close) => <>
          <div class="dialog-body">The picture is ready ({c.width} × {c.height} px).</div>
          <div class="dialog-foot"><Btn onClick={() => close()}>Cancel</Btn><Btn primary icon="download" onClick={() => { send().then((r) => { if (r.status === 'saved') toast('Diagram saved'); close() }, (e) => toast(errText(e), 'error')) }}>Save…</Btn></div>
        </>)
      }
    } catch (e) { toast(errText(e), 'error') }
  }

  const far = v.z < 0.38
  const Rel = ({ l }: { l: (typeof fkLines)[number] }) => {
    const { d, from, to } = edgePath(l.a, l.ai, l.b, l.bi)
    const hot = hover !== null && (l.names[0] === hover || l.names[1] === hover)
    const stroke = hot ? pal.primary : pal.mutedFg
    const f = from.dir
    const foot = `M${from.x + f * 11} ${from.y}L${from.x} ${from.y - 5}M${from.x + f * 11} ${from.y}L${from.x} ${from.y + 5}M${from.x + f * 11} ${from.y}L${from.x} ${from.y}`
    const bar = `M${to.x + to.dir * 7} ${to.y - 5}L${to.x + to.dir * 7} ${to.y + 5}`
    return <g class="dg-edge" opacity={hover !== null && !hot ? 0.2 : 1} fill="none" stroke={stroke} stroke-width={hot ? 1.8 : 1.1} vector-effect="non-scaling-stroke">
      <path d={d} vector-effect="non-scaling-stroke" /><path d={foot} vector-effect="non-scaling-stroke" /><path d={bar} vector-effect="non-scaling-stroke" />
    </g>
  }

  const body: ComponentChildren = graph.error && !graph.data ? <ErrorBox text={graph.error} onRetry={graph.reload} /> :
    !graph.data ? <Spinner text="Reading the schema…" /> :
    !tables.length ? <div class="empty">No tables in schema {spec.schema}.</div> :
    <svg ref={svg} class="dg-svg" width={size.w} height={size.h} onPointerDown={(e) => down(e)} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <defs><pattern id="dg-dots" width="24" height="24" patternUnits="userSpaceOnUse" patternTransform={`translate(${v.x} ${v.y}) scale(${v.z})`}><circle cx="1" cy="1" r="0.9" fill={pal.border} /></pattern></defs>
      <rect width={size.w} height={size.h} fill={pal.bg} /><rect width={size.w} height={size.h} fill="url(#dg-dots)" />
      <g class="dg-world" transform={`translate(${num(v.x)} ${num(v.y)}) scale(${num(v.z * 1000) / 1000})`} font-family={FONT} font-size="11">
        {fkLines.map((l) => <Rel key={l.id} l={l} />)}
        {[...boxes.values()].map((b) => <g key={b.t.name} class="dg-box" transform={`translate(${b.x} ${b.y})`} opacity={hover !== null && hover !== b.t.name && !fkLines.some((l) => (l.names[0] === hover && l.names[1] === b.t.name) || (l.names[1] === hover && l.names[0] === b.t.name)) ? 0.45 : 1}
          onPointerDown={(e) => down(e, b.t.name)} onPointerEnter={() => setHover(b.t.name)} onPointerLeave={() => setHover(null)} onDblClick={() => openData(b.t)} onContextMenu={(e) => { setSelected(b.t.name); menu(e, b.t) }}>
          <title>{b.t.name}{b.t.comment ? ` - ${b.t.comment}` : ''}</title>
          <rect width={b.w} height={b.h} rx="4" fill={far ? pal.muted : pal.card} stroke={selected === b.t.name ? pal.primary : far ? pal.mutedFg : pal.border} stroke-width={selected === b.t.name ? 2 : 1} vector-effect="non-scaling-stroke" />
          <path d={`M0 ${HEAD}V4a4 4 0 0 1 4-4h${b.w - 8}a4 4 0 0 1 4 4V${HEAD}z`} fill={pal.muted} />
          <rect x="0" y="0" width="3" height={HEAD} fill={b.t.kind === 'table' ? pal.table : pal.key} />
          <text x="10" y="16" font-weight="600" fill={pal.fg} font-style={b.t.kind === 'table' ? undefined : 'italic'}>{trunc(b.t.name, Math.floor((b.w - 18) / 7))}</text>
          {!far && b.cols.map((c, i) => {
            const y = HEAD + i * ROW
            const isFk = b.t.foreignKeys.some((f) => f.columns.includes(c.name))
            return <g key={c.name} transform={`translate(0 ${y})`}>
              {c.pk ? <path transform="translate(6 3) scale(.7)" d={KEY_PATH} fill="none" stroke={pal.key} stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /> :
                isFk ? <path transform="translate(6 3) scale(.7)" d={FK_PATH} fill="none" stroke={pal.table} stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /> : null}
              <text x="22" y="13" fill={pal.fg} font-weight={c.pk ? 600 : 400}>{trunc(c.name, Math.floor((b.w - 22 - 10 - Math.min(c.type.length, 20) * 5.8) / 6.3))}</text>
              <text x={b.w - 8} y="13" text-anchor="end" fill={pal.mutedFg} font-size="10">{trunc(c.type, 20)}</text>
            </g>
          })}
        </g>)}
      </g>
    </svg>

  return <div class="view">
    <div class="toolbar">
      <Btn icon="refresh" title="Reload from the database" onClick={graph.reload} />
      <Sep />
      <Btn icon="add" title="Zoom in (+)" onClick={() => zoomAt(1.25)} />
      <Btn icon="remove" title="Zoom out (-)" onClick={() => zoomAt(0.8)} />
      <Btn icon="expand" title="Fit to window (0)" onClick={() => fit()} />
      <span class="muted dg-zoom">{Math.round(v.z * 100)}%</span>
      <Sep />
      <Select value={mode} title="Columns shown" options={[['all', 'All columns'], ['keys', 'Keys only'], ['names', 'Names only']]} onChange={setMode} />
      {(focus || spec.table) && <>
        <Select value={depth} title="How far from the table" options={[['1', 'Depth 1'], ['2', 'Depth 2'], ['3', 'Depth 3'], ['all', 'Whole schema']]} onChange={setDepth} />
        {focus && <span class="badge" title="The diagram is centred on this table">around {focus}</span>}
        {focus && <Btn icon="close" title="Show the whole schema" onClick={() => { setFocus(null); setDepth('all') }} />}
      </>}
      <Btn icon="undo" title="Put the boxes back where the layout puts them" disabled={!Object.keys(moved).length} onClick={() => { setMoved({}); fitted.current = '' }}>Reset layout</Btn>
      <Spacer />
      <Btn icon="download" title="Save the diagram as SVG" disabled={!boxes.size} onClick={saveSvg}>SVG</Btn>
      <Btn icon="download" title="Save the diagram as PNG" disabled={!boxes.size} onClick={savePng}>PNG</Btn>
    </div>
    <div class="dg-host" ref={host} tabIndex={0} onKeyDown={onKey} aria-label="ER diagram. Plus and minus zoom, arrows pan, 0 fits the window">{body}</div>
    <div class="statusbar">
      <span>{plural(shown.length, 'table')}</span><span>{plural(edges.length, 'relation')}</span>
      {tables.length !== shown.length && <span>of {tables.length} in {spec.schema}</span>}
      <Spacer /><span>Drag the background to pan, the wheel to zoom, double-click a table to open its data</span>
    </div>
  </div>
}
