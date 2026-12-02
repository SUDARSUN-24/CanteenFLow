// Business rules for ordering, cancelling and vendor protection.
//
// !! PROPOSALS ONLY: every value below is to be confirmed with Study Lab
// !! (the customer). Change a number here and the whole app follows it:
// !! the server checks, the API (/api/config) and the pages all read from this file.
// Do not copy these numbers anywhere else.

module.exports = Object.freeze({
  // To be confirmed with Study Lab: orders one 15-minute pickup slot can take.
  // A slot is unavailable when it holds this many orders; a cancelled order frees its place.
  SLOT_CAPACITY: 5,

  // To be confirmed with Study Lab: active orders (Received, Preparing or Ready,
  // for today or later) one student may hold at the same time.
  MAX_ACTIVE_ORDERS_PER_STUDENT: 2,

  // To be confirmed with Study Lab: after this many No-show orders a student
  // cannot place new orders and is asked to contact the stall.
  NO_SHOW_LIMIT: 3,

  // To be confirmed with Study Lab: the cancel window. A student may cancel only
  // while the order has one of these statuses (i.e. before the stall starts preparing).
  CANCEL_WINDOW_STATUSES: Object.freeze(['RECEIVED']),

  // To be confirmed with Study Lab: demo student IDs are exactly this many digits.
  STUDENT_ID_DIGITS: 10,

  // To be confirmed with Study Lab: longest reason a vendor can give when rejecting or cancelling.
  REASON_MAX_CHARS: 200,

  // To be confirmed with Study Lab: how long a vendor's demo sign-in lasts.
  VENDOR_SESSION_HOURS: 12,

  // How often a student's order status page asks the server for the stall's latest status.
  STATUS_POLL_SECONDS: 5,

  // ---- Payment ----
  // PromptPay is a DEMO only (no real payment): the student has this many minutes
  // to press "Simulate payment". After that the order becomes "pay at the counter",
  // and until then the kitchen cannot start it.
  PAYMENT_WINDOW_MINUTES: 10,

  // ---- Kitchen screen (/kitchen) ----
  // To be confirmed with Study Lab: a ticket turns yellow after this many minutes
  // waiting (since it was placed, or since a pre-order should start cooking)...
  KDS_WARN_MINUTES: 10,
  // ...and red after this many.
  KDS_LATE_MINUTES: 15,
  // How often the kitchen screen asks the server for new orders.
  KDS_POLL_SECONDS: 5,
  // An order with at least this many items in total is tagged "Large order" and cooked first.
  LARGE_ORDER_ITEMS: 5,
  // An order whose cooking should start at least this many minutes after it was
  // placed is a pre-order ("Pre-order for 12:00"); its timer starts at cooking time.
  PREORDER_LEAD_MINUTES: 30,
});
