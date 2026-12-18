// Demo data for the UI tests: the same little shop in PostgreSQL and MySQL. Only for the throwaway
// databases of scripts/test-dbs.sh: it drops and rebuilds the shop.
import mysql from 'mysql2/promise'
import pg from 'pg'

const rows = (n, f) => Array.from({ length: n }, (_, i) => f(i + 1)).join(',\n')
const users = rows(240, (i) => `(${i}, 'user${i}@example.com', ${i % 7 ? `'User ${i}'` : 'NULL'}, '${i % 5 ? 'active' : 'blocked'}', '2026-0${(i % 9) + 1}-1${i % 9} 10:00:00')`)
const products = rows(60, (i) => `(${i}, 'Product ${i}', ${(i * 3.5).toFixed(2)}, ${i % 2 ? 'true' : 'false'}, '{"color":"red","sizes":[1,2,${i}],"id":9007199254740993}')`)
const orders = rows(900, (i) => `(${i}, ${(i % 240) + 1}, ${(i * 1.25).toFixed(2)}, '${['new', 'paid', 'sent'][i % 3]}')`)
const items = rows(1500, (i) => `(${(i % 900) + 1}, ${(i % 60) + 1}, ${(i % 4) + 1})`)

export async function seedPostgres() {
  const at = { host: '127.0.0.1', port: 55432, user: 'test', password: 'test' }
  const admin = new pg.Client({ ...at, database: 'shop' })
  await admin.connect()
  await admin.query('CREATE DATABASE shop_ui').catch((e) => { if (e.code !== '42P04') throw e })
  await admin.end()
  const c = new pg.Client({ ...at, database: 'shop_ui' })
  await c.connect()
  await c.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; DROP SCHEMA IF EXISTS stats CASCADE; CREATE SCHEMA stats;
    CREATE TYPE order_status AS ENUM ('new', 'paid', 'sent');
    CREATE TABLE users (id serial PRIMARY KEY, email varchar(120) NOT NULL UNIQUE, full_name text, status varchar(20) NOT NULL DEFAULT 'active', created_at timestamptz NOT NULL DEFAULT now());
    COMMENT ON TABLE users IS 'People who can sign in'; COMMENT ON COLUMN users.email IS 'Sign-in name';
    CREATE TABLE products (id serial PRIMARY KEY, name text NOT NULL, price numeric(10,2) NOT NULL CHECK (price >= 0), active boolean NOT NULL DEFAULT true, attributes jsonb);
    CREATE TABLE orders (id serial PRIMARY KEY, user_id int NOT NULL REFERENCES users(id) ON DELETE CASCADE, total numeric(12,2) NOT NULL DEFAULT 0, status order_status NOT NULL DEFAULT 'new');
    CREATE INDEX orders_user_idx ON orders (user_id);
    CREATE TABLE order_items (order_id int REFERENCES orders(id), product_id int REFERENCES products(id), qty int NOT NULL DEFAULT 1, PRIMARY KEY (order_id, product_id));
    CREATE VIEW paid_orders AS SELECT o.id, u.email, o.total FROM orders o JOIN users u ON u.id = o.user_id WHERE o.status = 'paid';
    CREATE FUNCTION order_count(uid int) RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT count(*) FROM orders WHERE user_id = uid $$;
    CREATE TABLE stats.daily (day date PRIMARY KEY, visits int);
    INSERT INTO users VALUES ${users}; INSERT INTO products VALUES ${products}; INSERT INTO orders VALUES ${orders}; INSERT INTO order_items VALUES ${items} ON CONFLICT DO NOTHING;
    SELECT setval('users_id_seq', 240), setval('products_id_seq', 60), setval('orders_id_seq', 900); ANALYZE;`)
  await c.end()
}

export async function seedMysql() {
  const c = await mysql.createConnection({ host: '127.0.0.1', port: 53306, user: 'root', password: 'test', multipleStatements: true })
  await c.query(`DROP DATABASE IF EXISTS shop_ui; CREATE DATABASE shop_ui; USE shop_ui;
    CREATE TABLE users (id int AUTO_INCREMENT PRIMARY KEY, email varchar(120) NOT NULL UNIQUE, full_name text, status varchar(20) NOT NULL DEFAULT 'active', created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP) COMMENT 'People who can sign in';
    CREATE TABLE products (id int AUTO_INCREMENT PRIMARY KEY, name text NOT NULL, price decimal(10,2) NOT NULL, active boolean NOT NULL DEFAULT true, attributes json);
    CREATE TABLE orders (id int AUTO_INCREMENT PRIMARY KEY, user_id int NOT NULL, total decimal(12,2) NOT NULL DEFAULT 0, status enum('new','paid','sent') NOT NULL DEFAULT 'new', KEY orders_user_idx (user_id), CONSTRAINT orders_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE);
    CREATE TABLE order_items (order_id int, product_id int, qty int NOT NULL DEFAULT 1, PRIMARY KEY (order_id, product_id), FOREIGN KEY (order_id) REFERENCES orders(id), FOREIGN KEY (product_id) REFERENCES products(id));
    CREATE VIEW paid_orders AS SELECT o.id, u.email, o.total FROM orders o JOIN users u ON u.id = o.user_id WHERE o.status = 'paid';
    CREATE PROCEDURE touch_user(uid int) BEGIN UPDATE users SET created_at = now() WHERE id = uid; SELECT uid; END;
    INSERT INTO users VALUES ${users}; INSERT INTO products VALUES ${products}; INSERT INTO orders VALUES ${orders}; INSERT IGNORE INTO order_items VALUES ${items}; ANALYZE TABLE users, products, orders, order_items;`)
  await c.end()
}
