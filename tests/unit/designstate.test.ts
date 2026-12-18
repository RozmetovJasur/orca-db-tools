import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { TableDesign } from '../../src/protocol'
import { dropColumn, fromDesign, restoreColumn, toDesign, toggleItem, uid } from '../../ui-src/designstate'

const col = (name: string, from: string | null = name) => ({ from, name, type: 'text', nullable: true, default: null, identity: null, comment: null })
const base = (): TableDesign => ({
  name: 'users', comment: null, columns: [col('id'), col('email'), col('boss_id')], primaryKey: ['id'],
  indexes: [{ from: 'users_email_key', name: 'users_email_key', columns: ['email'], unique: true, method: null }],
  foreignKeys: [{ from: 'users_boss_fkey', name: 'users_boss_fkey', columns: ['boss_id'], refSchema: 'public', refTable: 'users', refColumns: ['id'], onUpdate: null, onDelete: null }],
  checks: []
})

test('typing a new name through another column\'s name moves nothing', () => {
  let u = fromDesign(base(), 'public', 'users')
  const added = { ...col('x', null), id: 'new1' }
  u = { ...u, columns: [...u.columns, added], indexes: [...u.indexes, { from: null, id: 'ix', name: 'n', columns: ['new1'], unique: true, method: null }] }
  // x -> e -> em -> email -> email_ -> email_norm, as typed
  for (const n of ['e', 'em', 'email', 'email_', 'email_norm']) u = { ...u, columns: u.columns.map((c) => (c.id === 'new1' ? { ...c, name: n } : c)) }
  const d = toDesign(u)
  assert.deepEqual(d.indexes.map((i) => i.columns), [['email'], ['email_norm']])
  assert.deepEqual(d.columns.map((c) => c.name), ['id', 'email', 'boss_id', 'email_norm'])
  // two columns with the same name stay two columns
  const dup = toDesign({ ...u, columns: u.columns.map((c) => (c.id === 'new1' ? { ...c, name: 'email' } : c)) })
  assert.deepEqual(dup.indexes.map((i) => i.columns), [['email'], ['email']])
  assert.equal(dup.columns.filter((c) => c.name === 'email').length, 2)
})

test('renaming an existing column carries its key, index and self reference', () => {
  let u = fromDesign(base(), 'public', 'users')
  u = { ...u, columns: u.columns.map((c) => (c.name === 'id' ? { ...c, name: 'uid' } : c)) }
  const d = toDesign(u)
  assert.deepEqual(d.primaryKey, ['uid'])
  assert.deepEqual(d.foreignKeys[0].refColumns, ['uid'])
  assert.equal(d.columns[0].from, 'id')
  u = { ...u, name: 'people' }
  assert.equal(toDesign(u).foreignKeys[0].refTable, 'people')
})

test('a dropped column takes its index and key out of the design, and Undo brings them back', () => {
  const u = fromDesign(base(), 'public', 'users')
  const email = u.columns.find((c) => c.name === 'email')!.id
  const gone = dropColumn(u, email)
  assert.equal(toDesign(gone).indexes.length, 0)
  assert.equal(gone.columns.length, 3)
  assert.equal(toDesign(restoreColumn(gone, email)).indexes.length, 1)
  const boss = dropColumn(u, u.columns[2].id)
  assert.equal(toDesign(boss).foreignKeys.length, 0)
})

test('dropping a new column removes it outright; items toggle by id', () => {
  const u = fromDesign(base(), 'public', 'users')
  const withNew = { ...u, columns: [...u.columns, { ...col('tmp', null), id: 'n' }] }
  assert.equal(dropColumn(withNew, 'n').columns.length, 3)
  const off = toggleItem(u, 'indexes', u.indexes[0].id)
  assert.equal(toDesign(off).indexes.length, 0)
  assert.equal(toDesign(toggleItem(off, 'indexes', u.indexes[0].id)).indexes.length, 1)
})

test('a design restored after a reload never shares ids with new columns', () => {
  const ids = new Set(Array.from({ length: 5000 }, () => uid()))
  assert.equal(ids.size, 5000)
  assert.ok(![...ids].some((x) => /^u\d{1,4}$/.test(x)), 'not a counter')
})
test('switching "unique" off lets go of the constraint', () => {
  const d = { name: 't', comment: null, columns: [{ from: 'a', name: 'a', type: 'int', nullable: true, default: null, identity: null, comment: null }], primaryKey: [], foreignKeys: [], checks: [],
    indexes: [{ from: 'k', name: 'k', columns: ['a'], unique: true, method: 'btree', viaConstraint: true }] } as never
  const u = fromDesign(d, 'public', 't')
  assert.equal((toDesign(u).indexes[0] as { viaConstraint?: boolean }).viaConstraint, true)
  assert.equal((toDesign({ ...u, indexes: [{ ...u.indexes[0], unique: false }] }).indexes[0] as { viaConstraint?: boolean }).viaConstraint, undefined)
})
