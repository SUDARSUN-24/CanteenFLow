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
