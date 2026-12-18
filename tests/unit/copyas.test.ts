import assert from 'node:assert/strict'
import { test } from 'node:test'
import { copyAs, parseTsv, pasted } from '../../ui-src/copyas'

const s = { type: 'postgres' as const, schema: 'public', table: 'Item', keys: ['id'], fields: [{ name: 'id', type: 'int4' }, { name: 'n', type: 'text' }], rows: [['1', "it's"], ['2', null]] }
test('copy formats', () => {
  assert.equal(copyAs('insert', s), `INSERT INTO "public"."Item" ("id", "n")\nVALUES (1, 'it''s'),\n       (2, NULL);`)
  assert.equal(copyAs('update', s), `UPDATE "public"."Item" SET "n" = 'it''s' WHERE "id" = 1;\nUPDATE "public"."Item" SET "n" = NULL WHERE "id" = 2;`)
  assert.equal(copyAs('in', s), '(1, 2)')
  assert.equal(copyAs('where', s), `("id" = 1 AND "n" = 'it''s')\n OR ("id" = 2 AND "n" IS NULL)`)
  assert.deepEqual(JSON.parse(copyAs('json', s)), [{ id: 1, n: "it's" }, { id: 2, n: null }])
  assert.throws(() => copyAs('update', { ...s, keys: [] }), /primary key/)
})
test('big numbers keep every digit', () => {
  const big = { ...s, fields: [{ name: 'id', type: 'int8' }], rows: [['9007199254740993']] }
  assert.match(copyAs('json', big), /"9007199254740993"/)
  assert.equal(copyAs('in', big), '(9007199254740993)')
})
test('one cell from a spreadsheet', () => {
  assert.deepEqual(pasted('abc\r\n', true), [['abc']])
  assert.deepEqual(pasted('"a\nb ""q"""\r\n', true), [['a\nb "q"']])
  assert.deepEqual(pasted('one\ntwo', true), [['one\ntwo']])
  assert.deepEqual(pasted('"quoted"', true), [['"quoted"']])
})
test('pastes spreadsheet text', () => {
  assert.deepEqual(parseTsv('a\tb\r\nc\t\r\n'), [['a', 'b'], ['c', '']])
  assert.deepEqual(parseTsv('"x\ty\nz ""q"""\t2'), [['x\ty\nz "q"', '2']])
  assert.deepEqual(parseTsv('"half'), [['"half']])
  assert.deepEqual(parseTsv('one'), [['one']])
})
