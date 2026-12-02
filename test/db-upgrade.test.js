// Database upgrades keep the orders: a version-4 database (like the live Turso
// one before Sprint 3) is upgraded in place, never rebuilt. Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const v4 = require('./fixtures/db-v4');
const { openDb, SCHEMA_VERSION } = require('../src/db');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canteenflow-upgrade-'));
test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* locked on Windows */ } });
const fileUrl = (file) => `file:${file.split(path.sep).join('/')}`;

/** A version-4 database with two orders and a Sold Out change in it. */
async function v4Database() {
  const file = path.join(dir, `${crypto.randomUUID()}.db`);
  const db = await v4.openDb({ url: fileUrl(file) });
  for (const [n, slot] of [['CF-OLDONE', 5], ['CF-OLDTWO', 6]]) {
    await db.run(`INSERT INTO orders (order_number, submission_token, stall_id, pickup_slot_id, order_date, placed_minutes,
      prep_minutes, customer_name, student_id, phone, status, total_amount) VALUES (?, ?, 1, ?, '2026-11-24', 600, 10, 'Old', '6600000001', '0812345678', 'RECEIVED', 50)`,
    [n, crypto.randomUUID(), slot]);
  }
  await db.run("UPDATE orders SET status = 'COLLECTED', status_changed_at = '2026-11-24 10:40' WHERE order_number = 'CF-OLDTWO'");
  await db.run('UPDATE menu_items SET is_available = 0 WHERE menu_item_id = 1');
  db.close();
  return file;
}

test('a version-4 database is upgraded in place: orders and Sold Out switches are kept', async () => {
  const file = await v4Database();
  const db = await openDb({ url: fileUrl(file) });
  const version = await db.get("SELECT value FROM meta WHERE key = 'schema_version'");
  assert.equal(Number(version.value), SCHEMA_VERSION);
  const orders = await db.all('SELECT order_number, pickup_code FROM orders ORDER BY order_id');
  assert.deepEqual(orders.map((o) => o.order_number), ['CF-OLDONE', 'CF-OLDTWO']);
  for (const o of orders) assert.match(o.pickup_code, /^\d{4}$/);
  assert.notEqual(orders[0].pickup_code, orders[1].pickup_code, 'codes are unique per stall per day');
  assert.equal(Number((await db.get('SELECT is_available FROM menu_items WHERE menu_item_id = 1')).is_available), 0);
  // v6: old orders were pay at the counter; the collected one was paid when picked up.
  const pay = await db.all('SELECT payment_method, payment_status, paid_at FROM orders ORDER BY order_id');
  assert.deepEqual(pay.map((r) => [r.payment_method, r.payment_status, r.paid_at]),
    [['COUNTER', 'UNPAID', null], ['COUNTER', 'PAID', '2026-11-24 10:40']]);
  db.close();

  // Opening again changes nothing.
  const again = await openDb({ url: fileUrl(file) });
  assert.deepEqual((await again.all('SELECT pickup_code FROM orders ORDER BY order_id')).map((o) => o.pickup_code), orders.map((o) => o.pickup_code));
  again.close();
});

test('two server copies upgrading at the same moment both start, and the upgrade runs once', async () => {
  const file = await v4Database();
  const [a, b] = await Promise.all([openDb({ url: fileUrl(file) }), openDb({ url: fileUrl(file) })]);
  a.close();
  b.close();
  const raw = new DatabaseSync(file);
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM orders').get().n, 2);
  assert.equal(raw.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(SCHEMA_VERSION));
  raw.close();
});

test('reset still rebuilds from the seed (npm run reset-db)', async () => {
  const file = await v4Database();
  const db = await openDb({ url: fileUrl(file), reset: true });
  assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM orders')).n), 0);
  db.close();
});
