// Layered layout of an ER diagram: referenced tables on the left, the tables that point at them to the right.
// Pure: sizes in, positions out, so it is tested without a browser.
export type LNode = { id: string; w: number; h: number }
/** `from` holds a foreign key to `to`. */
export type LEdge = { from: string; to: string }
export type Layout = { pos: Map<string, { x: number; y: number }>; width: number; height: number }
type Opts = { gapX?: number; gapY?: number; gridWidth?: number; /** width / height wanted for the connected part */ aspect?: number; maxColumnHeight?: number }

export function layoutGraph(nodes: LNode[], edges: LEdge[], o: Opts = {}): Layout {
  const gapX = o.gapX ?? 90
  const gapY = o.gapY ?? 28
  const index = new Map(nodes.map((n, i) => [n.id, i]))
  const parents: number[][] = nodes.map(() => [])
  const children: number[][] = nodes.map(() => [])
  const seen = new Set<string>()
  for (const e of edges) {
    const c = index.get(e.from)
    const p = index.get(e.to)
    if (c === undefined || p === undefined || c === p || seen.has(`${c}>${p}`)) continue
    seen.add(`${c}>${p}`)
    parents[c].push(p)
    children[p].push(c)
  }
  const connected = nodes.map((_, i) => i).filter((i) => parents[i].length || children[i].length)
  const loose = nodes.map((_, i) => i).filter((i) => !parents[i].length && !children[i].length)

  // Depth-first over "points at" edges: parents come out first; an edge back to a node still open is a cycle and is ignored
  const state = new Uint8Array(nodes.length)
  const order: number[] = []
  const kept: number[][] = nodes.map(() => [])
  for (const root of connected) {
    if (state[root]) continue
    const stack: Array<[number, number]> = [[root, 0]]
    state[root] = 1
    while (stack.length) {
      const top = stack[stack.length - 1]
      const [n, k] = top
      if (k < parents[n].length) {
        top[1]++
        const p = parents[n][k]
        if (state[p] === 1) continue
        kept[n].push(p)
        if (state[p] === 0) { state[p] = 1; stack.push([p, 0]) }
      } else { state[n] = 2; order.push(n); stack.pop() }
    }
  }
  const layer = new Int32Array(nodes.length)
  for (const n of order) for (const p of kept[n]) layer[n] = Math.max(layer[n], layer[p] + 1)
  // A table nobody it points at sits right beside what refers to it, not at the far left
  const keptChildren: number[][] = nodes.map(() => [])
  for (const n of order) for (const p of kept[n]) keptChildren[p].push(n)
  for (const n of order) if (!kept[n].length && keptChildren[n].length) layer[n] = Math.min(...keptChildren[n].map((c) => layer[c])) - 1

  const depth = connected.length ? Math.max(...connected.map((n) => layer[n])) + 1 : 0
  const cols: number[][] = Array.from({ length: depth }, () => [])
  for (const n of connected) cols[layer[n]].push(n)
  const rank = new Float64Array(nodes.length)
  const rerank = () => { for (const c of cols) c.forEach((n, i) => { rank[n] = (i + 0.5) / c.length }) }
  rerank()
  // Fewer crossings: order each column by the average rank of its neighbours, down then up, a few times
  const sweep = (l: number, toward: number[][]) => {
    const key = new Map<number, number>()
    for (const n of cols[l]) {
      const nb = toward[n]
      key.set(n, nb.length ? nb.reduce((s, m) => s + rank[m], 0) / nb.length : rank[n])
    }
    cols[l].sort((a, b) => (key.get(a) as number) - (key.get(b) as number) || a - b)
    cols[l].forEach((n, i) => { rank[n] = (i + 0.5) / cols[l].length })
  }
  for (let it = 0; it < 4; it++) {
    for (let l = 1; l < depth; l++) sweep(l, kept)
    for (let l = depth - 2; l >= 0; l--) sweep(l, keptChildren)
  }

  // A layer that is far taller than wide is wrapped into several columns, so the whole is roughly screen-shaped
  const area = connected.reduce((t, n) => t + (nodes[n].w + gapX) * (nodes[n].h + gapY), 0)
  const limit = Math.max(o.maxColumnHeight ?? 0, Math.sqrt(area / (o.aspect ?? 1.6)), ...connected.map((n) => nodes[n].h + gapY))
  const slots: number[][] = []
  const slotLayer: number[] = []
  const slot = new Int32Array(nodes.length)
  for (let l = 0; l < depth; l++) {
    let cur: number[] = []
    let h = 0
    for (const n of cols[l]) {
      if (cur.length && h + nodes[n].h + gapY > limit) { slots.push(cur); slotLayer.push(l); cur = []; h = 0 }
      cur.push(n); h += nodes[n].h + gapY
    }
    slots.push(cur); slotLayer.push(l)
  }
  slots.forEach((c, i) => c.forEach((n) => { slot[n] = i }))
  const x = new Float64Array(slots.length)
  let cx = 0
  for (let i = 0; i < slots.length; i++) {
    x[i] = cx
    const wide = Math.max(...slots[i].map((n) => nodes[n].w))
    // Columns of one layer sit close; a new layer gets the full gap, for the lines between them
    cx += wide + (slotLayer[i + 1] === slotLayer[i] ? gapX / 3 : gapX)
  }
  const top = new Float64Array(nodes.length)
  const place = (i: number, near: number[][]) => {
    const want = slots[i].map((n) => {
      const nb = near[n].filter((m) => slot[m] !== i)
      return nb.length ? nb.reduce((s, m) => s + top[m] + nodes[m].h / 2, 0) / nb.length - nodes[n].h / 2 : top[n]
    })
    let y = -Infinity
    slots[i].forEach((n, k) => { y = top[n] = Math.max(want[k], y === -Infinity ? want[k] : y); y += nodes[n].h + gapY })
  }
  for (const c of slots) { let y = 0; for (const n of c) { top[n] = y; y += nodes[n].h + gapY } }
  const nearAll = nodes.map((_, n) => [...kept[n], ...keptChildren[n]])
  for (let i = 1; i < slots.length; i++) place(i, kept)
  for (let i = slots.length - 2; i >= 0; i--) place(i, keptChildren)
  for (let i = 0; i < slots.length; i++) place(i, nearAll)
  // Pulling each table towards its neighbours can push a column far below the others: then plain stacking is the tidier picture
  const spread = Math.max(...connected.map((n) => top[n] + nodes[n].h)) - Math.min(...connected.map((n) => top[n]))
  if (spread > limit * 1.4) for (const c of slots) { let y = 0; for (const n of c) { top[n] = y; y += nodes[n].h + gapY } }
  const minY = connected.length ? Math.min(...connected.map((n) => top[n])) : 0

  const pos = new Map<string, { x: number; y: number }>()
  let width = 0
  let height = 0
  for (const n of connected) {
    const p = { x: x[slot[n]], y: top[n] - minY }
    pos.set(nodes[n].id, p)
    width = Math.max(width, p.x + nodes[n].w)
    height = Math.max(height, p.y + nodes[n].h)
  }
  // Tables without relations: a tidy grid below
  if (loose.length) {
    const limit = Math.max(o.gridWidth ?? 1100, width)
    let gx = 0
    let gy = connected.length ? height + gapY * 2 : 0
    let rowH = 0
    for (const n of loose) {
      if (gx > 0 && gx + nodes[n].w > limit) { gx = 0; gy += rowH + gapY; rowH = 0 }
      pos.set(nodes[n].id, { x: gx, y: gy })
      width = Math.max(width, gx + nodes[n].w)
      rowH = Math.max(rowH, nodes[n].h)
      gx += nodes[n].w + gapX / 2
    }
    height = gy + rowH
  }
  return { pos, width, height }
}
