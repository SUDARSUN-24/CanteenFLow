// Demo orders for the kitchen screen (the "Add demo orders" button on /kitchen).
// Creates a handful of orders for ONE stall at the current (live or demo) clock,
// some placed a while ago, so a presenter can show every kitchen state at once:
// a fresh ticket, a yellow one, a red one, a large order, a pre-order and one Ready.
// They are ordinary orders (demo student IDs start with 99), so the stall can
// move them along, and the customer pages can open them by number.
const crypto = require('node:crypto');
const Schedule = require('../public/js/schedule');
const config = require('./config');
const { getStall, slotUsage } = require('./data');
const { OrderError, newOrderNumber, newPickupCode } = require('./orders');

const { toHHMM, toMin, SLOT_MINUTES } = Schedule;

const NAMES = ['Ploy', 'Nattapong', 'Mint', 'Krit', 'Fah', 'Bank', 'Praew', 'Tonkla'];
const NOTES = ['Not spicy, please', null, 'No coriander', null, 'Extra chili on the side', null];

/**
 * The plan: minutes ago it was placed, status, how many of each item, and a note.
 * preorderIn: pickup at least this many minutes from now (a pre-order).
 * overdue: its pickup time may already have started ("Late"); the others get a later window.
 * pay: 'counter' (pay at the counter), 'paid' (PromptPay, paid) or 'awaiting' (PromptPay, not paid yet).
 * Ages follow the kitchen colour rules in src/config.js.
 */
const PLAN = () => [
  { ago: 2, status: 'RECEIVED', qty: [1, 1], pay: 'paid' },
  { ago: config.KDS_WARN_MINUTES + 1, status: 'RECEIVED', qty: [2], pay: 'counter' },
  { ago: config.KDS_LATE_MINUTES + 2, status: 'PREPARING', qty: [1, 2], startedAfter: 3, overdue: true, pay: 'paid' },
  { ago: 4, status: 'RECEIVED', qty: [3, 2, 1], large: true, pay: 'counter' },
  { ago: 3, status: 'RECEIVED', qty: [1], preorderIn: config.PREORDER_LEAD_MINUTES + 30, pay: 'paid' },
  { ago: 9, status: 'READY', qty: [1, 1], readyAgo: 2, pay: 'counter' },
  { ago: 1, status: 'RECEIVED', qty: [1], pay: 'awaiting' },
];

/** Add the demo orders. Returns the new order numbers. */
async function addDemoOrders(db, stallId, clock) {
  const stall = await getStall(db, stallId);
  if (!stall) throw new OrderError(404, 'Stall not found.');
  const state = Schedule.stallState(stall, clock);
  if (state.state !== 'open') {
    throw new OrderError(409,
      `${stall.name} is not open right now (${state.text}). Set the demo clock to a time when it is open, ` +
      'for example Tue 11:30, then add the demo orders again.', {}, 'STALL_CLOSED');
  }
  const hours = Schedule.hoursFor(stall, clock.weekday);

  return db.write(async (tx) => {
    const items = await tx.all('SELECT * FROM menu_items WHERE stall_id = ? AND is_available = 1 ORDER BY menu_item_id', [stall.id]);
    if (!items.length) throw new OrderError(409, 'Every item at this stall is Sold Out, so there is nothing to put in a demo order.');
    const slots = (await tx.all('SELECT * FROM pickup_slots WHERE stall_id = ? AND is_blocked = 0 ORDER BY start_time', [stall.id]))
      .filter((s) => toMin(s.start_time) >= hours.open && toMin(s.start_time) + SLOT_MINUTES <= hours.close);
    const usage = await slotUsage(tx, clock.date, stall.id);
    const capacity = (s) => (s.capacity == null ? config.SLOT_CAPACITY : Number(s.capacity));

    /** First pickup window starting at `fromMin` or later that still has room (else the last one with room). */
    const pickSlot = (fromMin) => {
      const open = slots.filter((s) => (usage.get(Number(s.pickup_slot_id)) || 0) < capacity(s));
      const slot = open.find((s) => toMin(s.start_time) >= fromMin) || open.at(-1) || slots.at(-1);
      if (!slot) return null;
      usage.set(Number(slot.pickup_slot_id), (usage.get(Number(slot.pickup_slot_id)) || 0) + 1);
      return slot;
    };
    const at = (minutes) => `${clock.date} ${toHHMM(Math.max(0, minutes))}`;

    const numbers = [];
    let itemIndex = 0;
    for (const [i, p] of PLAN().entries()) {
      const placed = Math.max(0, clock.minutes - p.ago);
      const earliest = placed + stall.prepMinutes;
      const slot = pickSlot(p.preorderIn ? clock.minutes + p.preorderIn : p.overdue ? earliest : Math.max(earliest, clock.minutes + 1));
      if (!slot) break;
      const lines = p.qty.map((quantity) => ({ item: items[itemIndex++ % items.length], quantity }));
      const merged = new Map();
      for (const l of lines) merged.set(l.item.menu_item_id, { item: l.item, quantity: (merged.get(l.item.menu_item_id)?.quantity || 0) + l.quantity });
      const total = [...merged.values()].reduce((sum, l) => sum + Number(l.item.price) * l.quantity, 0);
      const changedAt = p.status === 'READY' ? at(clock.minutes - p.readyAgo)
        : p.status === 'PREPARING' ? at(placed + p.startedAfter) : at(placed);

      const number = await newOrderNumber(tx);
      const { lastInsertRowid } = await tx.run(`INSERT INTO orders
        (order_number, submission_token, stall_id, pickup_slot_id, order_date, placed_minutes, prep_minutes,
         customer_name, student_id, phone, note, status, status_changed_at, total_amount, pickup_code,
         payment_method, payment_status, paid_at, payment_due_minutes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        number, `demo-${crypto.randomUUID()}`, stall.id, Number(slot.pickup_slot_id), clock.date, placed, stall.prepMinutes,
        `${NAMES[(numbers.length + Math.floor(clock.minutes)) % NAMES.length]} (demo)`,
        `99${String(crypto.randomInt(0, 10 ** (config.STUDENT_ID_DIGITS - 2))).padStart(config.STUDENT_ID_DIGITS - 2, '0')}`,
        '080-000-0000', NOTES[i % NOTES.length], p.status, changedAt, total, await newPickupCode(tx, stall.id, clock.date),
        p.pay === 'counter' ? 'COUNTER' : 'PROMPTPAY', p.pay === 'paid' ? 'PAID' : 'UNPAID', p.pay === 'paid' ? at(placed + 1) : null,
        p.pay === 'counter' ? null : placed + config.PAYMENT_WINDOW_MINUTES]);
      for (const l of merged.values()) {
        await tx.run('INSERT INTO order_items (order_id, menu_item_id, name, quantity, unit_price) VALUES (?, ?, ?, ?, ?)',
          [lastInsertRowid, Number(l.item.menu_item_id), l.item.name, l.quantity, Number(l.item.price)]);
      }
      numbers.push(number);
    }
    return numbers;
  });
}

module.exports = { addDemoOrders };
