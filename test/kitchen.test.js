// Kitchen screen: ticket rules (public/js/kitchen-rules.js) and the demo-orders API.
// Every number comes from src/config.js, so these tests follow the config.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const config = require('../src/config');
const K = require('../public/js/kitchen-rules');
const S = require('../public/js/schedule');
const { demoVendorPin } = require('../src/seed');
const { useApp } = require('./helpers');

const DATE = '2026-11-24';
/** Tag texts other than the payment tag. */
const mainTags = (t) => t.tags.filter((x) => !['paid', 'counter', 'unpaid'].includes(x.kind)).map((x) => x.text);
const at = (hhmm, date = DATE) => ({ minutes: S.toMin(hhmm), date, weekday: 2 });
/** An order placed at `placed` for pickup at `pickup`, prep 10 min, with `qty` items. */
const order = (placed, pickup, { status = 'RECEIVED', qty = 2, number = 'CF-AAAAAA', changed = null } = {}) => ({
  orderNumber: number, storedStatus: status, date: DATE, placedMinutes: S.toMin(placed), placedAt: placed,
  prepMinutes: 10, pickupStart: pickup, pickupEnd: S.toHHMM(S.toMin(pickup) + 15), statusChangedAt: changed,
  items: [{ name: 'Rice', quantity: qty, unitPrice: 50, lineTotal: 50 * qty }],
});

test('timer colour: normal, then yellow at KDS_WARN_MINUTES, then red at KDS_LATE_MINUTES', () => {
  const o = order('11:00', '11:30');
  const after = (min) => K.ticket(o, at(S.toHHMM(S.toMin('11:00') + min)), config);
  assert.equal(after(0).level, 'ok');
  assert.equal(after(config.KDS_WARN_MINUTES - 1).level, 'ok');
  assert.equal(after(config.KDS_WARN_MINUTES).level, 'warn');
  assert.equal(after(config.KDS_LATE_MINUTES - 1).level, 'warn');
  assert.equal(after(config.KDS_LATE_MINUTES).level, 'late');
  assert.equal(after(3).elapsedSeconds, 180);
});

test('status moves the ticket between New, Preparing and Ready; finished orders leave the board', () => {
  const c = at('11:05');
  assert.equal(K.ticket(order('11:00', '11:30'), c, config).column, 'NEW');
  assert.equal(K.ticket(order('11:00', '11:30'), c, config).action, 'accept');
  assert.equal(K.ticket(order('11:00', '11:30', { status: 'PREPARING' }), c, config).action, 'ready');
  const ready = K.ticket(order('11:00', '11:30', { status: 'READY', changed: `${DATE} 11:02` }), c, config);
  assert.equal(ready.column, 'READY');
  assert.equal(ready.action, 'collected');
  assert.equal(ready.level, 'ready');
  assert.equal(ready.readySeconds, 180);
  for (const status of ['COLLECTED', 'CANCELLED', 'NO_SHOW']) assert.equal(K.ticket(order('11:00', '11:30', { status }), c, config).column, null);
});

test('pre-order: tagged, waits ("starts in") until cooking time, then its timer starts', () => {
  // Placed 09:00 for 12:00, prep 10 -> cook from 11:50.
  const o = order('09:00', '12:00');
  const before = K.ticket(o, at('11:40'), config);
  assert.equal(before.isPreorder, true);
  assert.equal(before.waiting, true);
  assert.equal(before.level, 'waiting');
  assert.equal(before.startsInSeconds, 600);
  assert.equal(before.cookStartText, '11:50');
  assert.deepEqual(mainTags(before), ['Pre-order for 12:00']);
  const due = K.ticket(o, at('11:52'), config);
  assert.equal(due.waiting, false);
  assert.equal(due.elapsedSeconds, 120, 'timer counts from the cooking time, not from 09:00');
  assert.equal(due.level, 'ok');
  // Just under the lead time is an ordinary order.
  const lead = config.PREORDER_LEAD_MINUTES;
  assert.equal(K.ticket(order('11:00', S.toHHMM(S.toMin('11:10') + lead - 1)), at('11:00'), config).isPreorder, false);
  assert.equal(K.ticket(order('11:00', S.toHHMM(S.toMin('11:10') + lead)), at('11:00'), config).isPreorder, true);
});

test('large order tag from LARGE_ORDER_ITEMS; late tag once the pickup time has passed', () => {
  const c = at('11:05');
  assert.equal(K.ticket(order('11:00', '11:30', { qty: config.LARGE_ORDER_ITEMS - 1 }), c, config).isLarge, false);
  const big = K.ticket(order('11:00', '11:30', { qty: config.LARGE_ORDER_ITEMS }), c, config);
  assert.equal(big.isLarge, true);
  assert.deepEqual(mainTags(big), [`Large order · ${config.LARGE_ORDER_ITEMS} items`]);
  const late = K.ticket(order('11:00', '11:15'), at('11:16'), config);
  assert.equal(late.isLate, true);
  assert.equal(late.tags[0].text, 'Late · pickup 11:15');
  assert.equal(K.ticket(order('11:00', '11:15', { status: 'READY', changed: `${DATE} 11:14` }), at('11:16'), config).isLate, false);
});

test('an order left over from yesterday shows how long it has really waited', () => {
  const o = { ...order('15:00', '15:30'), date: '2026-11-23' };
  const t = K.ticket(o, at('08:00'), config);
  assert.equal(t.elapsedSeconds, 17 * 3600);
  assert.equal(t.level, 'late');
  assert.equal(t.isLate, true);
});

test('cooking order: late, then large, then by cooking time, then placed; pre-orders not yet due last', () => {
  const c = at('11:20');
  const list = [
    order('11:18', '11:45', { number: 'CF-NORMAL' }),
    order('09:00', '12:30', { number: 'CF-PREORD' }),
    order('11:15', '11:45', { number: 'CF-EARLY' }),
    order('11:19', '11:45', { number: 'CF-LARGE', qty: config.LARGE_ORDER_ITEMS }),
    order('11:00', '11:15', { number: 'CF-LATE' }),
  ].map((o) => ({ order: o, ticket: K.ticket(o, c, config) }));
  assert.deepEqual(list.sort(K.compare).map((x) => x.order.orderNumber), ['CF-LATE', 'CF-LARGE', 'CF-EARLY', 'CF-NORMAL', 'CF-PREORD']);
});

test('payment: PromptPay not paid blocks Start and goes after due orders; paid and counter tags', () => {
  const c = at('11:05');
  const pp = (extra) => ({ ...order('11:03', '11:30', { number: 'CF-PAYPP1' }), paymentMethod: 'PROMPTPAY', paymentDueMinutes: S.toMin('11:03') + config.PAYMENT_WINDOW_MINUTES, total: 100, ...extra });
  const waiting = K.ticket(pp({ paymentStatus: 'UNPAID' }), c, config);
  assert.equal(waiting.awaitingPayment, true);
  assert.equal(waiting.tags.at(-1).text, 'Awaiting PromptPay payment');
  const normal = { order: order('11:04', '11:30', { number: 'CF-NORMAL' }), ticket: K.ticket(order('11:04', '11:30'), c, config) };
  assert.deepEqual([{ order: pp(), ticket: waiting }, normal].sort(K.compare).map((x) => x.order.orderNumber), ['CF-NORMAL', 'CF-PAYPP1']);
  assert.equal(K.ticket(pp({ paymentStatus: 'PAID' }), c, config).tags.at(-1).text, 'Paid · PromptPay');
  // After the QR code expires it is pay at the counter and can start.
  const expired = K.ticket(pp({ paymentStatus: 'UNPAID' }), at(S.toHHMM(S.toMin('11:03') + config.PAYMENT_WINDOW_MINUTES)), config);
  assert.equal(expired.awaitingPayment, false);
  assert.equal(expired.tags.at(-1).text, 'Collect ฿100 at counter');
});

test('formatElapsed shows m:ss, and h:mm:ss after an hour', () => {
  assert.equal(K.formatElapsed(0), '0:00');
  assert.equal(K.formatElapsed(125), '2:05');
  assert.equal(K.formatElapsed(3725), '1:02:05');
});

// ---- Demo orders API (the "+ Demo orders" button) ----
const app = useApp();
let ctx;
test.beforeEach(() => { ctx = app(); });

async function signIn(slug) {
  const stallId = ctx.stallId(slug);
  const { body } = await ctx.post('/api/vendor/login', { stallId, pin: demoVendorPin(stallId) });
  return { Authorization: `Bearer ${body.token}` };
}

test('demo orders: one of each kitchen state for the signed-in stall only', async () => {
  ctx.at('11:30');
  const auth = await signIn('siam-cafe');
  const { status, body } = await ctx.post('/api/vendor/demo-orders', {}, auth);
  assert.equal(status, 201);
  assert.equal(body.created, 7);

  const { body: list } = await ctx.get('/api/vendor/orders', auth);
  assert.equal(list.orders.length, 7);
  const clock = S.clockAt(ctx.clock.ms);
  const tickets = list.orders.map((o) => K.ticket(o, clock, config));
  const levels = tickets.map((t) => t.level);
  for (const l of ['ok', 'warn', 'late', 'ready', 'waiting']) assert.ok(levels.includes(l), `has a ${l} ticket: ${levels}`);
  assert.ok(tickets.some((t) => t.isLarge), 'has a large order');
  assert.ok(tickets.some((t) => t.isPreorder), 'has a pre-order');
  assert.equal(tickets.filter((t) => t.isLate).length, 1, 'only the red ticket is past its pickup time');
  assert.equal(tickets.filter((t) => t.awaitingPayment).length, 1, 'one is waiting for its PromptPay payment');
  assert.ok(list.orders.every((o) => o.studentIdMasked.startsWith('••••••')));

  // Another stall's vendor sees none of them.
  const other = await ctx.get('/api/vendor/orders', await signIn('krua-sai-jai'));
  assert.equal(other.body.orders.length, 0);

  // They are real orders: the kitchen can move them along.
  const fresh = list.orders.find((o) => o.storedStatus === 'RECEIVED' && !o.payment.awaiting);
  const moved = await ctx.post(`/api/vendor/orders/${fresh.orderNumber}/accept`, {}, auth);
  assert.equal(moved.body.order.storedStatus, 'PREPARING');
});

test('demo orders never overfill a pickup slot', async () => {
  ctx.at('11:30');
  const auth = await signIn('siam-cafe');
  for (let i = 0; i < 4; i++) await ctx.post('/api/vendor/demo-orders', {}, auth);
  const rows = ctx.db.prepare(`SELECT pickup_slot_id, COUNT(*) AS n FROM orders GROUP BY pickup_slot_id`).all();
  assert.ok(rows.every((r) => r.n <= config.SLOT_CAPACITY), JSON.stringify(rows));
});

test('demo orders need the stall to be open, and a vendor sign-in', async () => {
  ctx.at('07:00');
  const auth = await signIn('siam-cafe');
  const closed = await ctx.post('/api/vendor/demo-orders', {}, auth);
  assert.equal(closed.status, 409);
  assert.equal(closed.body.code, 'STALL_CLOSED');
  assert.equal(ctx.orderCount(), 0);
  const anon = await ctx.post('/api/vendor/demo-orders', {});
  assert.equal(anon.status, 401);
});
