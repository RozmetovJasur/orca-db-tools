// Docker Compose detection: pure parsing of `docker inspect` output, no Docker needed.
// Run: node --test tests/unit/
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { composeKey, credentialsOf, databasesOf, parseComposeKey, type Container } from '../../src/compose.ts'

function container(over: {
  name?: string; image?: string; env?: string[]; labels?: Record<string, string>; status?: string
  ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null>; exposed?: string[]
}): Container {
  const ports = over.ports ?? {}
  return {
    Name: `/${over.name ?? 'shop-db-1'}`,
    Config: {
      Image: over.image ?? 'postgres:16',
      Env: over.env ?? [],
      Labels: over.labels ?? {
        'com.docker.compose.project': 'shop',
        'com.docker.compose.service': 'db',
        'com.docker.compose.project.working_dir': '/work/shop'
      },
      ExposedPorts: Object.fromEntries((over.exposed ?? Object.keys(ports)).map((p) => [p, {}]))
    },
    State: { Status: over.status ?? 'running' },
    NetworkSettings: { Ports: ports }
  }
}

const pgPorts = { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '55432' }] }

describe('databasesOf', () => {
  test('lists a compose postgres service with its project folder', () => {
    const [db] = databasesOf([container({ ports: pgPorts })])
    assert.deepEqual(db, { name: composeKey('shop', 'db'), label: 'shop', status: 'running', approot: '/work/shop', source: 'compose' })
  })

  test('names services by project and service when a project has several databases', () => {
    const labels = (service: string) => ({ 'com.docker.compose.project': 'shop', 'com.docker.compose.service': service, 'com.docker.compose.project.working_dir': '/work/shop' })
    const list = databasesOf([
      container({ labels: labels('db'), ports: pgPorts }),
      container({ image: 'mysql:8', labels: labels('legacy'), ports: { '3306/tcp': [{ HostIp: '', HostPort: '3307' }] } })
    ])
    assert.deepEqual(list.map((d) => d.label), ['shop · db', 'shop · legacy'])
  })

  test('skips DDEV containers, tools and containers outside compose', () => {
    const list = databasesOf([
      container({ image: 'postgres:18-myproject-built', labels: { 'com.ddev.site-name': 'myproject', 'com.docker.compose.project': 'ddev-myproject', 'com.docker.compose.service': 'db' }, ports: pgPorts }),
      container({ image: 'prom/mysqld-exporter', ports: { '9104/tcp': null } }),
      container({ image: 'dpage/pgadmin4', ports: { '80/tcp': null } }),
      container({ labels: {}, ports: pgPorts })
    ])
    assert.deepEqual(list, [])
  })

  test('shows a stopped database with its state', () => {
    const [db] = databasesOf([container({ status: 'exited', ports: {}, exposed: ['5432/tcp'] })])
    assert.equal(db.status, 'exited')
  })
})

describe('credentialsOf', () => {
  test('postgres: user, password and database from the environment, on the published port', () => {
    const c = credentialsOf(container({ env: ['POSTGRES_USER=app', 'POSTGRES_PASSWORD=secret', 'POSTGRES_DB=shop'], ports: pgPorts }))
    assert.deepEqual(c, { type: 'postgres', host: '127.0.0.1', port: 55432, user: 'app', password: 'secret', database: 'shop' })
  })

  test('postgres defaults: user postgres, database named like the user', () => {
    const c = credentialsOf(container({ env: ['POSTGRES_PASSWORD=x'], ports: pgPorts }))
    assert.equal(c.user, 'postgres')
    assert.equal(c.database, 'postgres')
  })

  test('mysql: the application user when set', () => {
    const c = credentialsOf(container({
      image: 'mysql:8.4',
      env: ['MYSQL_ROOT_PASSWORD=root', 'MYSQL_USER=app', 'MYSQL_PASSWORD=pw', 'MYSQL_DATABASE=shop'],
      ports: { '3306/tcp': [{ HostIp: '127.0.0.1', HostPort: '33060' }] }
    }))
    assert.deepEqual(c, { type: 'mysql', host: '127.0.0.1', port: 33060, user: 'app', password: 'pw', database: 'shop' })
  })

  test('mariadb: root when there is no application user', () => {
    const c = credentialsOf(container({
      image: 'mariadb:11',
      env: ['MARIADB_ROOT_PASSWORD=root', 'MARIADB_DATABASE=shop'],
      ports: { '3306/tcp': [{ HostIp: '::', HostPort: '3306' }] }
    }))
    assert.deepEqual(c, { type: 'mariadb', host: '127.0.0.1', port: 3306, user: 'root', password: 'root', database: 'shop' })
  })

  test('bitnami postgresql variables', () => {
    const c = credentialsOf(container({
      image: 'bitnami/postgresql:16',
      env: ['POSTGRESQL_USERNAME=app', 'POSTGRESQL_PASSWORD=pw', 'POSTGRESQL_DATABASE=shop'],
      ports: pgPorts
    }))
    assert.equal(c.user, 'app')
    assert.equal(c.database, 'shop')
  })

  test('a port bound to one address connects there', () => {
    const c = credentialsOf(container({ env: ['POSTGRES_PASSWORD=x'], ports: { '5432/tcp': [{ HostIp: '192.168.5.2', HostPort: '5432' }] } }))
    assert.equal(c.host, '192.168.5.2')
  })

  test('no published port: says how to publish it', () => {
    assert.throws(() => credentialsOf(container({ ports: { '5432/tcp': null } })), /publish.*5432/i)
  })

  test('not running: says how to start it', () => {
    assert.throws(() => credentialsOf(container({ status: 'exited', ports: {}, exposed: ['5432/tcp'] })), /docker compose up/)
  })

  test('password from a secret file: asks for a connection instead', () => {
    assert.throws(() => credentialsOf(container({ env: ['POSTGRES_PASSWORD_FILE=/run/secrets/pg'], ports: pgPorts })), /_FILE.*connection/is)
  })

  test('mysql without a database: asks for one', () => {
    assert.throws(() => credentialsOf(container({ image: 'mysql:8', env: ['MYSQL_ROOT_PASSWORD=x'], ports: { '3306/tcp': [{ HostIp: '0.0.0.0', HostPort: '3306' }] } })), /MYSQL_DATABASE/)
  })
})

test('compose keys round-trip, also with odd names', () => {
  assert.deepEqual(parseComposeKey(composeKey('my-shop', 'db_2')), { project: 'my-shop', service: 'db_2' })
  assert.equal(parseComposeKey('shop'), null)
  assert.equal(parseComposeKey('@abc'), null)
})
