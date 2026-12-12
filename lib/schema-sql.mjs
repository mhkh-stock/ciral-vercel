// GENERATED from db/migrations/ (20261211210000_init.sql) by scripts/gen-schema-sql.mjs.
// Do not hand-edit except seed guards noted below; regenerate after any
// migration change. DDL is idempotent (IF NOT EXISTS); SEED runs once,
// guarded by the _schema_seed marker in lib/db.mjs, and every insert also
// carries ON CONFLICT DO NOTHING / NOT EXISTS so a pre-migrated database
// is not duplicated.
export const DDL_SQL = `-- Ciral initial schema (Postgres port + phase-2 fixes) + honest seed.
-- No accounts/passwords/coupons/deals/orders are seeded. SAMPLE products
-- are labelled and cannot be bought (stock 0 + is_sample guard in code).
-- Admin only from ADMIN_EMAIL + ADMIN_PASSWORD (>=12) env, fail-closed.
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, phone TEXT,
  password_hash TEXT NOT NULL, salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'customer' CHECK (role IN ('admin','manager','customer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','pending')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE, csrf_token TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS products (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL,
  price_pkr INTEGER NOT NULL CHECK (price_pkr>=0), stock INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL DEFAULT '', image_url TEXT DEFAULT '',
  is_sample INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS product_images (
  id SERIAL PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  url TEXT NOT NULL, label TEXT NOT NULL DEFAULT 'Product', sort_order INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS deals (
  id SERIAL PRIMARY KEY, product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  deal_price_pkr INTEGER NOT NULL CHECK (deal_price_pkr>=0),
  label TEXT NOT NULL DEFAULT 'Deal', ends_at TIMESTAMPTZ NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY, code TEXT NOT NULL UNIQUE, percent INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 90),
  active INTEGER NOT NULL DEFAULT 1, expires_at TIMESTAMPTZ,
  min_total_pkr INTEGER NOT NULL DEFAULT 0, max_uses INTEGER, uses INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS customers (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL,
  address TEXT NOT NULL, city TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS orders (
  id SERIAL PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  total_pkr INTEGER NOT NULL, discount_pkr INTEGER NOT NULL DEFAULT 0, coupon_code TEXT,
  payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL DEFAULT 'Unpaid'
    CHECK (payment_status IN ('Pay on delivery','Awaiting manual payment verification','Paid (manual verified)','Paid on delivery')),
  status TEXT NOT NULL DEFAULT 'Pending'
    CHECK (status IN ('Pending','Shipped','In Route','Delivered','Cancelled')),
  idempotency_key TEXT, delivery_name TEXT, delivery_phone TEXT,
  delivery_address TEXT, delivery_city TEXT,
  tracking_note TEXT NOT NULL DEFAULT 'Order received',
  stock_restored INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency ON orders (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS order_items (
  id SERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id), name TEXT NOT NULL,
  price_pkr INTEGER NOT NULL, qty INTEGER NOT NULL CHECK (qty>=1));
CREATE TABLE IF NOT EXISTS addresses (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT 'Home', name TEXT NOT NULL, phone TEXT NOT NULL,
  address TEXT NOT NULL, city TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS wishlist (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(user_id,product_id));
CREATE TABLE IF NOT EXISTS reviews (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5), comment TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(user_id,product_id));
CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  parent_id INTEGER REFERENCES messages(id), sender_role TEXT NOT NULL,
  sender_name TEXT NOT NULL, subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL,
  order_id INTEGER, is_read INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY, audience TEXT NOT NULL, user_id INTEGER, type TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', order_id INTEGER,
  is_read INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS audit_log (
  id SERIAL PRIMARY KEY, actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT, action TEXT NOT NULL, target_type TEXT, target_id INTEGER,
  details TEXT DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS uploads (
  id SERIAL PRIMARY KEY, key TEXT NOT NULL UNIQUE,
  owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, mime TEXT NOT NULL, visibility TEXT NOT NULL DEFAULT 'private',
  size_bytes INTEGER NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS throttle_events (
  id SERIAL PRIMARY KEY, kind TEXT NOT NULL, ip_hash TEXT NOT NULL, created_at BIGINT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_throttle ON throttle_events (kind,ip_hash,created_at);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status,created_at);
CREATE INDEX IF NOT EXISTS idx_products_category ON products (category,active);`;

// Seed guard (hand-checked): products has no unique constraint, so each
// SAMPLE row inserts only when a product of that name is absent.
export const SEED_SQL = `INSERT INTO products (name,category,price_pkr,stock,description,is_sample,active)
  SELECT 'SAMPLE — Wireless Earbuds','Electronics',4999,0,'Sample product to show the storefront. Not for sale.',1,1
  WHERE NOT EXISTS (SELECT 1 FROM products WHERE name='SAMPLE — Wireless Earbuds');
INSERT INTO products (name,category,price_pkr,stock,description,is_sample,active)
  SELECT 'SAMPLE — Cotton Kurta','Fashion',3499,0,'Sample product to show the storefront. Not for sale.',1,1
  WHERE NOT EXISTS (SELECT 1 FROM products WHERE name='SAMPLE — Cotton Kurta');
INSERT INTO products (name,category,price_pkr,stock,description,is_sample,active)
  SELECT 'SAMPLE — Electric Kettle','Home',2899,0,'Sample product to show the storefront. Not for sale.',1,1
  WHERE NOT EXISTS (SELECT 1 FROM products WHERE name='SAMPLE — Electric Kettle');`;
