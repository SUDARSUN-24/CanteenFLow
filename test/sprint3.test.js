// Sprint 3: pickup code, PromptPay (demo) payment and the data behind the receipt.
// Every number comes from src/config.js, so these tests follow the config.
// Run: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const { demoVendorPin } = require('../src/seed');
const { useApp, newStudentId } = require('./helpers');

const app = useApp();
let ctx;
test.beforeEach(() => { ctx = app(); });

const place = (over, studentId) => ctx.post('/api/orders', ctx.validOrder(over, studentId));
const getOrder = async (n) => (await ctx.get(`/api/orders/${n}`)).body.order;

async function vendorOf(slug) {
  const stallId = ctx.stallId(slug);
  const { body } = await ctx.post('/api/vendor/login', { stallId, pin: demoVendorPin(stallId) });
  const auth = { Authorization: `Bearer ${body.token}` };
  return {
    auth,
    orders: () => ctx.get('/api/vendor/orders', auth),
    act: (n, action, reason) => ctx.post(`/api/vendor/orders/${n}/${action}`, reason === undefined ? {} : { reason }, auth),
  };
}

// ---- Pickup code ----

test('every order gets a 4-digit pickup code, shown to the student and to the stall', async () => {
  const { status, body } = await place();
  assert.equal(status, 201);
  assert.match(body.order.pickupCode, /^\d{4}$/);
  assert.equal((await getOrder(body.order.orderNumber)).pickupCode, body.order.pickupCode);
  const v = await vendorOf('siam-cafe');
  assert.equal((await v.orders()).body.orders[0].pickupCode, body.order.pickupCode);
});

test('pickup codes are unique within a stall on a day', async () => {
  const v = await vendorOf('siam-cafe');
  for (let i = 0; i < 3; i++) await ctx.post('/api/vendor/demo-orders', {}, v.auth);
  for (const slot of ['11:30', '11:45', '13:00']) await place({ pickupSlotId: ctx.slotId('siam-cafe', slot) }, newStudentId());
  const codes = (await v.orders()).body.orders.map((o) => o.pickupCode);
  assert.ok(codes.length >= 20, `made ${codes.length} orders`);
  assert.equal(new Set(codes).size, codes.length);
});

// ---- PromptPay (demo) and pay at the counter ----
const config = require('../src/config');
const { MIN } = require('./helpers');

test('no payment method means pay at the counter (older pages keep working)', async () => {
  const { body } = await place();
  assert.equal(body.order.paymentMethod, 'COUNTER');
  assert.equal(body.order.paymentStatus, 'UNPAID');
  assert.equal(body.order.payment.awaiting, false);
  const bad = await place({ paymentMethod: 'BITCOIN' });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.fields.paymentMethod);
});

test('PromptPay: the kitchen cannot start it until it is paid; Simulate payment marks it paid', async () => {
  const { body } = await place({ paymentMethod: 'PROMPTPAY' });
  const n = body.order.orderNumber;
  assert.equal(body.order.payment.awaiting, true);
  assert.equal(body.order.payment.secondsLeft, config.PAYMENT_WINDOW_MINUTES * 60);

  const v = await vendorOf('siam-cafe');
  assert.ok(!(await v.orders()).body.orders[0].actions.includes('accept'), 'no Accept while awaiting payment');
  const early = await v.act(n, 'accept');
  assert.equal(early.status, 409);
  assert.equal(early.body.code, 'AWAITING_PAYMENT');

  const paid = await ctx.post(`/api/orders/${n}/pay`, {});
  assert.equal(paid.status, 200);
  assert.equal(paid.body.demo, true);
  assert.equal(paid.body.order.paymentStatus, 'PAID');
  assert.equal(paid.body.order.paidAt, '2026-11-24 10:00');
  assert.equal((await ctx.post(`/api/orders/${n}/pay`, {})).status, 200, 'paying twice is harmless');
  assert.equal((await v.act(n, 'accept')).body.order.storedStatus, 'PREPARING');
});

test('PromptPay QR expires: the order becomes pay at the counter and the kitchen can start it', async () => {
  const { body } = await place({ paymentMethod: 'PROMPTPAY' });
  const n = body.order.orderNumber;
  ctx.clock.ms += config.PAYMENT_WINDOW_MINUTES * MIN;
  const late = await ctx.post(`/api/orders/${n}/pay`, {});
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'QR_EXPIRED');
  const order = await getOrder(n);
  assert.equal(order.payment.method, 'COUNTER');
  assert.equal(order.payment.expired, true);
  const v = await vendorOf('siam-cafe');
  assert.equal((await v.act(n, 'accept')).status, 200);
});

test('switch to pay at the counter; a counter order is marked paid when it is picked up', async () => {
  const { body } = await place({ paymentMethod: 'PROMPTPAY' });
  const n = body.order.orderNumber;
  const switched = await ctx.post(`/api/orders/${n}/pay-at-counter`, {});
  assert.equal(switched.body.order.paymentMethod, 'COUNTER');
  assert.equal(switched.body.order.payment.awaiting, false);
  assert.equal((await ctx.post(`/api/orders/${n}/pay`, {})).body.code, 'PAY_AT_COUNTER');

  const v = await vendorOf('siam-cafe');
  await v.act(n, 'accept');
  await v.act(n, 'ready');
  ctx.at('11:31');
  const done = await v.act(n, 'collected');
  assert.equal(done.body.order.paymentStatus, 'PAID');
  assert.equal(done.body.order.paidAt, '2026-11-24 11:31');
});

test('a cancelled order cannot be paid', async () => {
  const studentId = newStudentId();
  const { body } = await place({ paymentMethod: 'PROMPTPAY' }, studentId);
  await ctx.post(`/api/orders/${body.order.orderNumber}/cancel`, { studentId });
  const r = await ctx.post(`/api/orders/${body.order.orderNumber}/pay`, {});
  assert.equal(r.body.code, 'ORDER_CLOSED');
});
