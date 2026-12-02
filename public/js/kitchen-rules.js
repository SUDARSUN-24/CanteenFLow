// Kitchen screen rules shared by the browser and the tests: which column a
// ticket goes in, its timer and colour, its tags (Late, Awaiting payment,
// Pre-order, Large order, Paid / Pay at counter) and the cooking order. Every number comes from src/config.js
// (passed in as `rules`, the same object /api/config returns).
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./schedule'));
  else root.KitchenRules = factory(root.Schedule);
})(typeof self !== 'undefined' ? self : this, function (Schedule) {
  const { toMin, toHHMM } = Schedule;

  /** Kitchen column for a stored status, or null when the order is finished. */
  const COLUMN = { RECEIVED: 'NEW', PREPARING: 'PREPARING', READY: 'READY' };

  /** The one forward step on the kitchen screen: New → Preparing → Ready → Picked up. */
  const NEXT_ACTION = { RECEIVED: 'accept', PREPARING: 'ready', READY: 'collected' };

  /** Whole days from date a to date b ('YYYY-MM-DD'). */
  const daysBetween = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);

  /** Minutes after the start of the ORDER's day for a 'YYYY-MM-DD HH:MM' stamp. */
  function stampMinutes(orderDate, stamp) {
    if (!stamp) return null;
    return daysBetween(orderDate, stamp.slice(0, 10)) * 1440 + toMin(stamp.slice(11, 16));
  }

  /**
   * Everything the kitchen card shows for one order at `clock`.
   * Minutes are counted from midnight of the order's day, so an order left over
   * from yesterday still shows how long it has really been waiting.
   */
  function ticket(order, clock, rules) {
    const status = order.storedStatus || order.status;
    const column = COLUMN[status] || null;
    const now = clock.minutes + daysBetween(order.date, clock.date) * 1440;
    const placed = Number(order.placedMinutes);
    const pickup = toMin(order.pickupStart);
    const cookStart = pickup - Number(order.prepMinutes);
    const itemCount = (order.items || []).reduce((n, i) => n + Number(i.quantity), 0);

    const isPreorder = cookStart - placed >= rules.PREORDER_LEAD_MINUTES;
    const isLarge = itemCount >= rules.LARGE_ORDER_ITEMS;
    const cooking = column === 'NEW' || column === 'PREPARING';
    // A pre-order waits until its cooking time; a New one shows "Starts in …".
    const waiting = cooking && isPreorder && now < cookStart;
    const isLate = cooking && now >= pickup;
    // PromptPay (demo) not paid yet: the kitchen cannot start it (src/orders.js checks this too).
    const pay = Schedule.paymentState(order, clock);
    const awaitingPayment = status === 'RECEIVED' && pay.awaiting;

    // The timer: time waiting since placed (or since a pre-order's cooking time).
    const from = isPreorder ? cookStart : placed;
    const elapsedSeconds = Math.max(0, Math.round((now - from) * 60));
    const startsInSeconds = waiting ? Math.round((cookStart - now) * 60) : 0;
    const readyAt = column === 'READY' ? stampMinutes(order.date, order.statusChangedAt) : null;
    const readySeconds = readyAt == null ? 0 : Math.max(0, Math.round((now - readyAt) * 60));

    let level = 'ok';
    if (column === 'READY') level = 'ready';
    else if (waiting) level = 'waiting';
    else if (elapsedSeconds >= rules.KDS_LATE_MINUTES * 60) level = 'late';
    else if (elapsedSeconds >= rules.KDS_WARN_MINUTES * 60) level = 'warn';

    const tags = [];
    if (isLate) tags.push({ kind: 'late', text: `Late · pickup ${order.pickupStart}` });
    if (isPreorder) tags.push({ kind: 'preorder', text: `Pre-order for ${order.pickupStart}` });
    if (isLarge) tags.push({ kind: 'large', text: `Large order · ${itemCount} items` });
    if (awaitingPayment) tags.push({ kind: 'unpaid', text: 'Awaiting PromptPay payment' });
    else if (pay.paid) tags.push({ kind: 'paid', text: pay.method === 'PROMPTPAY' ? 'Paid · PromptPay' : 'Paid' });
    else tags.push({ kind: 'counter', text: `Collect ฿${Number(order.total || 0).toLocaleString('en-US')} at counter` });

    // Cooking order: late first, then large orders, then the rest; orders waiting
    // for payment, then pre-orders that are not due yet, go last.
    // Inside a tier: earliest cooking time, then earliest placed.
    const tier = waiting ? 4 : awaitingPayment ? 3 : isLate ? 0 : isLarge ? 1 : 2;

    return {
      column, action: NEXT_ACTION[status] || null, itemCount, isPreorder, isLarge, isLate, waiting, awaitingPayment, payment: pay,
      cookStart, cookStartText: toHHMM(((cookStart % 1440) + 1440) % 1440),
      elapsedSeconds, startsInSeconds, readySeconds, level, tags, tier,
    };
  }

  /** Sort [{ order, ticket }] for one column. Ready: longest waiting first. */
  function compare(a, b) {
    if (a.ticket.column === 'READY' && b.ticket.column === 'READY') {
      return b.ticket.readySeconds - a.ticket.readySeconds || a.order.orderNumber.localeCompare(b.order.orderNumber);
    }
    return a.ticket.tier - b.ticket.tier
      || a.ticket.cookStart - b.ticket.cookStart
      || a.order.placedMinutes - b.order.placedMinutes
      || a.order.orderNumber.localeCompare(b.order.orderNumber);
  }

  /** 125 -> "2:05", 3725 -> "1:02:05". */
  function formatElapsed(seconds) {
    const s = Math.max(0, Math.round(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
  }

  return { ticket, compare, formatElapsed, NEXT_ACTION, COLUMN };
});
