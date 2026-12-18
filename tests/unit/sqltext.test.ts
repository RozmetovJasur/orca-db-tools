import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bindParameters, literal, parametersOf, riskOf, splitStatements, statementAt } from '../../src/sqltext'

const split = (sql: string, type: 'postgres' | 'mysql' = 'postgres') => splitStatements(sql, type).map((s) => s.sql)

test('splits on semicolons outside strings, comments and dollar quotes', () => {
  assert.deepEqual(split(`select ';' ; -- a;b\nselect 2; /* ; */ select "a;b"`), [`select ';'`, 'select 2', 'select "a;b"'])
  assert.deepEqual(split(`create function f() returns int as $x$ begin; return 1; end $x$ language plpgsql; select 1`).length, 2)
  assert.deepEqual(split(`select E'it\\'s; x'; select 2`).length, 2)
  assert.deepEqual(split(`select 'c:\\'; select 2`).length, 2, 'a backslash is plain text in a standard string')
  assert.deepEqual(split(`select 'a\\'; b'; select 2`, 'mysql').length, 2, 'and an escape in MySQL')
  assert.deepEqual(split(' ;; \n-- only a comment\n'), [])
})
test('offsets point at the statement', () => {
  const sql = '-- note\nselect 1;\n\n  select 2 ;'
  const s = splitStatements(sql, 'postgres')
  assert.deepEqual(s.map((x) => sql.slice(x.from, x.to)), ['select 1', 'select 2'])
})
test('MySQL: DELIMITER and routine bodies', () => {
  assert.deepEqual(split('DELIMITER //\ncreate procedure p() begin select 1; select 2; end//\nDELIMITER ;\nselect 3;', 'mysql'),
    ['create procedure p() begin select 1; select 2; end', 'select 3'])
  assert.deepEqual(split('DELIMITER $$\ncreate procedure p() begin select 1; END$$\nDELIMITER ;\nselect 3', 'mysql'), ['create procedure p() begin select 1; END', 'select 3'])
  const body = 'create procedure p() begin if 1 then select 1; end if; case 1 when 1 then select 2; end case; select case when 1 then 2 end; end'
  assert.deepEqual(split(`${body}; select 3`, 'mysql'), [body, 'select 3'])
  assert.deepEqual(split('begin; update t set a=1; commit', 'mysql').length, 3, 'a plain BEGIN is a transaction')
  assert.equal(split('select 1 # ; x\n; select 2', 'mysql').length, 2)
})
test('finds the statement under the caret', () => {
  const sql = 'select 1;\nselect 2;\n'
  assert.equal(statementAt(sql, 3, 'postgres')?.sql, 'select 1')
  assert.equal(statementAt(sql, 12, 'postgres')?.sql, 'select 2')
  assert.equal(statementAt(sql, sql.length, 'postgres')?.sql, 'select 2')
})
test('warns about risky statements only', () => {
  assert.equal(riskOf('delete from t', 'postgres'), 'DELETE without WHERE')
  assert.equal(riskOf("update t set a = 'where'", 'postgres'), 'UPDATE without WHERE')
  assert.equal(riskOf('delete from t where id = 1', 'postgres'), null)
  assert.equal(riskOf("select 'drop table x'", 'postgres'), null)
  assert.equal(riskOf('/* x */ drop table t', 'postgres'), 'DROP')
})
test('parameters', () => {
  assert.deepEqual(parametersOf("select :a, b::text, ':c', :d from t where x = :a", 'postgres'), ['a', 'd'])
  assert.equal(bindParameters("select :a, ':a', :n", 'postgres', { a: { value: "o'k", raw: false }, n: { value: '5', raw: true } }), "select 'o''k', ':a', 5")
})
test('literals', () => {
  assert.equal(literal('postgres', 'a\\b'), "'a\\b'")
  assert.equal(literal('mysql', "a\\b'"), "'a\\\\b'''")
  assert.equal(literal('mysql', null), 'NULL')
})
