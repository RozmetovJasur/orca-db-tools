import assert from 'node:assert/strict'
import { test } from 'node:test'
import { diffRows } from '../../ui-src/linediff'
import { layoutGraph, type LEdge, type LNode } from '../../ui-src/layout'

const node = (id: string, w = 160, h = 80): LNode => ({ id, w, h })
const overlaps = (nodes: LNode[], pos: Map<string, { x: number; y: number }>) => {
  for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
    const a = pos.get(nodes[i].id) as { x: number; y: number }
    const b = pos.get(nodes[j].id) as { x: number; y: number }
    if (a.x < b.x + nodes[j].w && b.x < a.x + nodes[i].w && a.y < b.y + nodes[j].h && b.y < a.y + nodes[i].h) return `${nodes[i].id} / ${nodes[j].id}`
  }
  return null
}

test('referenced tables sit left of the tables pointing at them', () => {
  const nodes = ['users', 'orders', 'items', 'products'].map((id) => node(id))
  const edges: LEdge[] = [{ from: 'orders', to: 'users' }, { from: 'items', to: 'orders' }, { from: 'items', to: 'products' }]
  const { pos } = layoutGraph(nodes, edges)
  const x = (id: string) => (pos.get(id) as { x: number }).x
  assert.ok(x('users') < x('orders') && x('orders') < x('items'))
  assert.ok(x('products') < x('items'))
  assert.equal(overlaps(nodes, pos), null)
})

test('cycles and self references do not hang or lose tables', () => {
  const nodes = ['a', 'b', 'c'].map((id) => node(id))
  const { pos } = layoutGraph(nodes, [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }, { from: 'c', to: 'a' }, { from: 'a', to: 'a' }, { from: 'a', to: 'missing' }])
  assert.equal(pos.size, 3)
  assert.equal(overlaps(nodes, pos), null)
})

test('tables without relations go in a grid below the connected ones', () => {
  const nodes = [node('a'), node('b'), ...Array.from({ length: 12 }, (_, i) => node(`t${i}`))]
  const { pos, height } = layoutGraph(nodes, [{ from: 'b', to: 'a' }])
  const bottom = Math.max(...['a', 'b'].map((id) => (pos.get(id) as { y: number }).y + 80))
  for (let i = 0; i < 12; i++) assert.ok((pos.get(`t${i}`) as { y: number }).y >= bottom)
  assert.ok(height > bottom)
  assert.equal(overlaps(nodes, pos), null)
})

test('200 tables lay out fast without overlaps', () => {
  let seed = 7
  const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647
  const nodes = Array.from({ length: 200 }, (_, i) => node(`t${i}`, 150 + Math.floor(rnd() * 80), 40 + Math.floor(rnd() * 200)))
  const edges: LEdge[] = []
  for (let i = 1; i < 200; i++) for (let k = 0; k < 1 + Math.floor(rnd() * 3); k++) if (rnd() < 0.8) edges.push({ from: `t${i}`, to: `t${Math.floor(rnd() * 200)}` })
  const t0 = performance.now()
  const { pos, width, height } = layoutGraph(nodes, edges)
  assert.ok(performance.now() - t0 < 500, `took ${performance.now() - t0} ms`)
  assert.equal(pos.size, 200)
  assert.equal(overlaps(nodes, pos), null)
  assert.ok(width > 0 && height > 0)
  // Wrapped into a block, not a tall strip
  assert.ok(height < width * 2.5, `${width} x ${height}`)
})

test('line diff pairs changed lines and keeps the equal ones', () => {
  const rows = diffRows('a\nb\nc\nd', 'a\nB\nc\nd\ne')
  assert.deepEqual(rows.map((r) => r.kind), ['same', 'change', 'same', 'same', 'add'])
  assert.deepEqual(rows[1], { l: 'b', r: 'B', kind: 'change' })
  assert.deepEqual(diffRows('', 'x\ny').map((r) => r.kind), ['add', 'add'])
  assert.deepEqual(diffRows('x', 'x').map((r) => r.kind), ['same'])
  assert.deepEqual(diffRows('a\nb', 'b').map((r) => r.kind), ['del', 'same'])
})
