// Database access through the libSQL client. The same code talks to:
//   - a local SQLite file   (url "file:data/canteenflow.db", the default for npm start)
//   - Turso, hosted SQLite  (url "libsql://...", set by TURSO_DATABASE_URL on the live site)
// Turso keeps orders across Vercel restarts and shares them between server copies.
const crypto = require('node:crypto');
const { createClient } = require('@libsql/client');
const { seedStatements } = require('./seed');

// Bump when the schema or seed changes. A database from version
// OLDEST_UPGRADABLE onwards is upgraded in place by UPGRADES below, which KEEPS
// its orders (important for the live Turso database). Anything older, or a
// reset, is rebuilt from the seed, which deletes old demo orders.
const SCHEMA_VERSION = 6;
const OLDEST_UPGRADABLE = 4;

const DROP = [
  'DROP TABLE IF EXISTS order_items', 'DROP TABLE IF EXISTS orders', 'DROP TABLE IF EXISTS pickup_slots',
  'DROP TABLE IF EXISTS menu_items', 'DROP TABLE IF EXISTS campus_places', 'DROP TABLE IF EXISTS stalls',
];

const SCHEMA = [
  `CREATE TABLE stalls (
    stall_id      INTEGER PRIMARY KEY,
    slug          TEXT NOT NULL UNIQUE,
    name          TEXT NOT NULL,
    name_th       TEXT,
    area          TEXT NOT NULL,
    cuisine       TEXT NOT NULL,
    hours_json    TEXT NOT NULL,            -- {"1":["08:00","16:00"], ...} weekday 0 = Sunday
    hours_label   TEXT NOT NULL,            -- verified | unverified | demo data
    prep_minutes  INTEGER NOT NULL CHECK (prep_minutes > 0),
    is_open_today INTEGER NOT NULL DEFAULT 1, -- vendor switch: 0 = closed all day
    closed_note   TEXT,
    description   TEXT,
    data_label    TEXT NOT NULL,            -- how much of this stall is real
    vendor_pin    TEXT NOT NULL             -- demo sign-in for the stall's vendor page (not real security)
  )`,
  `CREATE TABLE menu_items (
    menu_item_id  INTEGER PRIMARY KEY,
    stall_id      INTEGER NOT NULL REFERENCES stalls(stall_id),
    name          TEXT NOT NULL,
    name_th       TEXT,
    category      TEXT NOT NULL,
    price         INTEGER NOT NULL CHECK (price > 0),   -- whole Thai baht
    image         TEXT NOT NULL,
    is_available  INTEGER NOT NULL DEFAULT 1,           -- 0 = Sold Out
    UNIQUE (stall_id, name)
  )`,
  `CREATE TABLE pickup_slots (
    pickup_slot_id INTEGER PRIMARY KEY,
    stall_id       INTEGER NOT NULL REFERENCES stalls(stall_id),
    start_time     TEXT NOT NULL,           -- 'HH:MM', 15-minute window
    end_time       TEXT NOT NULL,
    capacity       INTEGER CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 500), -- NULL = SLOT_CAPACITY from src/config.js
    is_blocked     INTEGER NOT NULL DEFAULT 0, -- vendor paused this window
    UNIQUE (stall_id, start_time)
  )`,
  `CREATE TABLE orders (
    order_id         INTEGER PRIMARY KEY,
    order_number     TEXT NOT NULL UNIQUE,
    submission_token TEXT NOT NULL UNIQUE,  -- duplicate-submit guard
    stall_id         INTEGER NOT NULL REFERENCES stalls(stall_id),
    pickup_slot_id   INTEGER NOT NULL REFERENCES pickup_slots(pickup_slot_id),
    order_date       TEXT NOT NULL,          -- Bangkok date the order is for (YYYY-MM-DD)
    placed_minutes   REAL NOT NULL,          -- Bangkok minutes after midnight when placed
    prep_minutes     INTEGER NOT NULL,       -- stall prep time when placed
    customer_name    TEXT NOT NULL,
    student_id       TEXT NOT NULL,
    phone            TEXT NOT NULL,
    note             TEXT,
    status           TEXT NOT NULL DEFAULT 'RECEIVED'
                     CHECK (status IN ('RECEIVED', 'PREPARING', 'READY', 'COLLECTED', 'CANCELLED', 'NO_SHOW')),
    cancelled_by     TEXT CHECK (cancelled_by IS NULL OR cancelled_by IN ('student', 'vendor')),
    status_reason    TEXT,                   -- vendor's reason for a rejection or cancellation
    status_changed_at TEXT,                  -- Bangkok 'YYYY-MM-DD HH:MM' of the last status change
    total_amount     INTEGER NOT NULL CHECK (total_amount > 0),
    created_at       TEXT NOT NULL DEFAULT (datetime('now')),
    pickup_code      TEXT,                   -- 4 digits shown at the counter, unique per stall per day (v5)
    payment_method   TEXT NOT NULL DEFAULT 'COUNTER' CHECK (payment_method IN ('COUNTER', 'PROMPTPAY')), -- v6
    payment_status   TEXT NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PAID')),      -- v6
    paid_at          TEXT,                   -- Bangkok 'YYYY-MM-DD HH:MM' when paid (v6)
    payment_due_minutes REAL                 -- PromptPay (demo): pay before this, in minutes after the order day's midnight (v6)
  )`,
  'CREATE INDEX idx_orders_slot_day ON orders(pickup_slot_id, order_date)',
  'CREATE INDEX idx_orders_pickup_code ON orders(stall_id, order_date, pickup_code)',
  'CREATE INDEX idx_orders_student ON orders(student_id, status)',
  'CREATE INDEX idx_orders_stall_day ON orders(stall_id, order_date)',
  `CREATE TABLE order_items (
    order_item_id INTEGER PRIMARY KEY,
    order_id      INTEGER NOT NULL REFERENCES orders(order_id),
    menu_item_id  INTEGER NOT NULL REFERENCES menu_items(menu_item_id),
    name          TEXT NOT NULL,
    quantity      INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 20),
    unit_price    INTEGER NOT NULL CHECK (unit_price > 0),
    UNIQUE (order_id, menu_item_id)
  )`,
  `CREATE TABLE campus_places (
    place_id  INTEGER PRIMARY KEY,
    area      TEXT NOT NULL,
    building  TEXT,
    name      TEXT NOT NULL,
    stall_id  INTEGER REFERENCES stalls(stall_id),   -- NULL = not orderable here
    note      TEXT,
    label     TEXT NOT NULL
  )`,
];

const isBusy = (err) => /SQLITE_BUSY|database is locked/i.test(`${err && err.code} ${err && err.message}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Small query helpers on top of a libSQL client or transaction. */
function helpers(target) {
  const q = (sql, args = []) => target.execute({ sql, args });
  return {
    all: async (sql, args) => (await q(sql, args)).rows,
    get: async (sql, args) => (await q(sql, args)).rows[0] || null,
    run: async (sql, args) => {
      const r = await q(sql, args);
      return { changes: r.rowsAffected, lastInsertRowid: r.lastInsertRowid == null ? null : Number(r.lastInsertRowid) };
    },
  };
}

/**
 * Open the database. Options: url (default local file), authToken (Turso), reset.
 * Returns { all, get, run, write, close, url } where all/get/run are async.
 */
async function openDb({ url = 'file:data/canteenflow.db', authToken, reset = false } = {}) {
  const client = createClient({ url, authToken });
  const db = { ...helpers(client), url, close: () => client.close() };

  // Write transactions run one at a time inside this server (a local SQLite
  // file allows only one writer). Across Vercel copies, Turso decides; if it
  // reports "busy" we wait a moment and try again.
  let queue = Promise.resolve();
  db.write = (fn) => {
    const job = queue.then(async () => {
      for (let attempt = 1; ; attempt++) {
        let tx;
        try {
          tx = await client.transaction('write');
          const result = await fn(helpers(tx));
          await tx.commit();
          return result;
        } catch (err) {
          if (tx) { try { await tx.rollback(); } catch (e) { /* already closed */ } }
          if (isBusy(err) && attempt < 5) { await sleep(60 * attempt); continue; }
          throw err;
        } finally {
          if (tx) tx.close();
        }
      }
    });
    queue = job.catch(() => {});
    return job;
  };

  await migrate(client, reset);
  return db;
}

/** A 4-digit pickup code not in `used` (codes already taken by that stall that day). */
function pickupCode(used) {
  for (;;) {
    const code = String(crypto.randomInt(1000, 10000));
    if (!used.has(code)) { used.add(code); return code; }
  }
}

/**
 * In-place upgrades that keep every order: UPGRADES[n] takes a database from
 * version n - 1 to n inside one write transaction `tx` (libSQL helpers).
 * A fresh database gets the same columns from SCHEMA above.
 */
const UPGRADES = {
  // v5: pickup code per order. Existing orders get one too.
  5: async (tx) => {
    await tx.execute('ALTER TABLE orders ADD COLUMN pickup_code TEXT');
    await tx.execute('CREATE INDEX idx_orders_pickup_code ON orders(stall_id, order_date, pickup_code)');
    const rows = (await tx.execute('SELECT order_id, stall_id, order_date FROM orders ORDER BY order_id')).rows;
    const used = new Map();
    for (const r of rows) {
      const key = `${r.stall_id}|${r.order_date}`;
      if (!used.has(key)) used.set(key, new Set());
      await tx.execute({ sql: 'UPDATE orders SET pickup_code = ? WHERE order_id = ?', args: [pickupCode(used.get(key)), r.order_id] });
    }
  },
  // v6: payment (PromptPay demo or pay at the counter). Old orders were all pay at
  // the counter; the collected ones were paid when they were picked up.
  6: async (tx) => {
    await tx.execute("ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT 'COUNTER' CHECK (payment_method IN ('COUNTER', 'PROMPTPAY'))");
    await tx.execute("ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'UNPAID' CHECK (payment_status IN ('UNPAID', 'PAID'))");
    await tx.execute('ALTER TABLE orders ADD COLUMN paid_at TEXT');
    await tx.execute('ALTER TABLE orders ADD COLUMN payment_due_minutes REAL');
    await tx.execute("UPDATE orders SET payment_status = 'PAID', paid_at = status_changed_at WHERE status = 'COLLECTED'");
  },
};

const readVersion = async (target) => {
  const row = (await target.execute("SELECT value FROM meta WHERE key = 'schema_version'")).rows[0];
  return row ? Number(row.value) : null;
};

/** Upgrade from `from` to SCHEMA_VERSION in one transaction. Safe when two server copies start at once. */
async function upgrade(client) {
  for (let attempt = 1; ; attempt++) {
    let tx;
    try {
      tx = await client.transaction('write');
      const from = await readVersion(tx); // read again inside the lock: another copy may have upgraded already
      if (from >= SCHEMA_VERSION) { await tx.rollback(); return; }
      for (let v = from + 1; v <= SCHEMA_VERSION; v++) await UPGRADES[v](tx);
      await tx.execute({ sql: "UPDATE meta SET value = ? WHERE key = 'schema_version'", args: [String(SCHEMA_VERSION)] });
      await tx.commit();
      return;
    } catch (err) {
      if (tx) { try { await tx.rollback(); } catch (e) { /* already closed */ } }
      if (isBusy(err) && attempt < 5) { await sleep(200 * attempt); continue; }
      throw err;
    } finally {
      if (tx) tx.close();
    }
  }
}

/** Create the tables and seed data when the database is new, upgrade it in place when it is a little old. */
async function migrate(client, reset) {
  await client.execute('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const version = await readVersion(client);
  if (!reset && version === SCHEMA_VERSION) return;
  if (!reset && version >= OLDEST_UPGRADABLE && version < SCHEMA_VERSION) return upgrade(client);
  // One atomic batch: drop, create, seed, record the version.
  await client.batch([
    ...DROP,
    ...SCHEMA,
    ...seedStatements(),
    { sql: "INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)", args: [String(SCHEMA_VERSION)] },
  ], 'write');
}

/** Database settings from the environment (Turso on the live site, else a local file). */
function dbConfigFromEnv(defaultUrl) {
  const env = process.env;
  const url = env.TURSO_DATABASE_URL || env.LIBSQL_URL || env.DATABASE_URL_TURSO || defaultUrl;
  const authToken = env.TURSO_AUTH_TOKEN || env.LIBSQL_AUTH_TOKEN || undefined;
  return { url, authToken };
}

module.exports = { openDb, dbConfigFromEnv, SCHEMA_VERSION, pickupCode };
