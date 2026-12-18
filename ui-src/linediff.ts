// Line diff by longest common subsequence, shown side by side. Pure.
export type DiffRow = { l: string | null; r: string | null; kind: 'same' | 'change' | 'del' | 'add' }

const MAX_LINES = 1500

export function diffRows(a: string, b: string): DiffRow[] {
  const x = a ? a.split('\n') : []
  const y = b ? b.split('\n') : []
  // Past this size the table below would be too big: show the two texts as one change
  if (x.length > MAX_LINES || y.length > MAX_LINES) return [...x.map((l) => ({ l, r: null, kind: 'del' as const })), ...y.map((r) => ({ l: null, r, kind: 'add' as const }))]
  let lo = 0
  while (lo < x.length && lo < y.length && x[lo] === y[lo]) lo++
  let hx = x.length
  let hy = y.length
  while (hx > lo && hy > lo && x[hx - 1] === y[hy - 1]) { hx--; hy-- }
  const n = hx - lo
  const m = hy - lo
  const w = m + 1
  const t = new Uint16Array((n + 1) * w)
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    t[i * w + j] = x[lo + i] === y[lo + j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1])
  }
  const rows: DiffRow[] = x.slice(0, lo).map((l) => ({ l, r: l, kind: 'same' }))
  let dels: string[] = []
  let adds: string[] = []
  const flush = () => {
    // A run of removed lines next to a run of added ones is one change: line them up
    const k = Math.max(dels.length, adds.length)
    for (let q = 0; q < k; q++) {
      const l = dels[q] ?? null
      const r = adds[q] ?? null
      rows.push({ l, r, kind: l !== null && r !== null ? 'change' : l !== null ? 'del' : 'add' })
    }
    dels = []; adds = []
  }
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && x[lo + i] === y[lo + j]) { flush(); rows.push({ l: x[lo + i], r: y[lo + j], kind: 'same' }); i++; j++ }
    else if (j >= m || (i < n && t[(i + 1) * w + j] >= t[i * w + j + 1])) dels.push(x[lo + i++])
    else adds.push(y[lo + j++])
  }
  flush()
  for (let q = hx; q < x.length; q++) rows.push({ l: x[q], r: x[q], kind: 'same' })
  return rows
}
