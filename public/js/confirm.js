// Confirmation + live order tracker (US-05): pickup code and order number,
// status from the stall (Received -> Preparing -> Ready -> Collected, or
// Cancelled / No-show, with the stall's reason), a countdown to the pickup time,
// and the "Ready" alert: banner, sound and (if allowed) a browser notification.
(function () {
  const { api, el, myOrders, clock, toast, chime, alerts, rules, STATUS_TEXT } = CF;
  const params = new URLSearchParams(location.search);
  const number = String(params.get('n') || '').toUpperCase();
  const isNew = params.get('new') === '1';
  const root = document.getElementById('confirm');
  const RING = 2 * Math.PI * 82;
  const STEPS = ['RECEIVED', 'PREPARING', 'READY', 'COLLECTED'];
  const FINAL_TEXT = { COLLECTED: 'Collected', CANCELLED: 'Cancelled', NO_SHOW: 'No-show' };
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

  let order = null;
  let lastStatus = null;
  let bannerClosed = false;
  const ui = {};

  function notFound(message) {
    root.replaceChildren(el('div', { class: 'empty-state', style: 'margin-top:16px' },
      el('div', { class: 'big', 'aria-hidden': 'true' }, '🔎'),
      el('p', {}, el('strong', {}, message)),
      el('p', { class: 'muted' }, 'Order numbers look like CF-7K3QXM. The live demo keeps orders only while its server is running, so an older order from another device may be gone. Orders placed on this device are always kept here.'),
      el('a', { class: 'btn', href: '/orders' }, 'My orders'), ' ', el('a', { class: 'btn btn-ghost', href: '/' }, 'Browse stalls')));
  }

  function confetti(box) {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const colors = ['#0b6e4f', '#f4a62a', '#e2574c', '#5ba03c', '#ffd34d'];
    const layer = el('div', { class: 'confetti', 'aria-hidden': 'true' });
    for (let i = 0; i < 36; i++) {
      layer.append(el('i', { style: `left:${Math.random() * 100}%;background:${colors[i % colors.length]};animation-delay:${Math.random() * 0.5}s;animation-duration:${1.2 + Math.random()}s` }));
    }
    box.append(layer);
    setTimeout(() => layer.remove(), 2600);
  }

  const codeText = () => (order.pickupCode ? `code ${order.pickupCode}` : order.orderNumber);

  // ---------- "Alert me when it's ready" (asks for permission only when tapped) ----------
  function renderAlertCard() {
    const st = Schedule.orderStatus(order, clock.read());
    if (st.final || st.status === 'READY') { ui.alertCard.hidden = true; return; }
    ui.alertCard.hidden = false;
    const testSound = el('button', { class: 'btn btn-ghost btn-small', type: 'button', onclick: () => { CF.unlockSound(); chime(); } }, 'Test sound');
    const perm = alerts.permission();
    let title;
    let text;
    let action = testSound;
    if (perm === 'granted') {
      title = '🔔 Alerts are on';
      text = 'You will get a notification and hear a sound when the stall marks your order Ready. Keep this page open in a tab.';
    } else if (perm === 'default') {
      title = '🔔 Get an alert when it is ready';
      text = 'We will show a notification and play a sound. Keep this page open in a tab.';
      action = el('button', {
        class: 'btn btn-small', type: 'button',
        onclick: async () => {
          const result = await alerts.ask();
          if (result === 'granted') { alerts.worker(); toast('Alerts on. We will tell you when it is ready.'); } else toast('No notifications. You will still see a banner and hear a sound here.');
          renderAlertCard();
        },
      }, 'Turn on alerts');
    } else if (perm === 'denied') {
      title = '🔕 Notifications are blocked';
      text = 'This browser blocks notifications for CanteenFlow. Keep this page open: you will still see a big banner and hear a sound when it is ready.';
    } else {
      title = '🔔 Keep this page open';
      text = isIOS
        ? 'When your order is ready you will see a big banner and hear a sound. (On iPhone, notifications only work for sites added to the Home Screen.)'
        : 'When your order is ready you will see a big banner and hear a sound.';
      action = el('button', { class: 'btn btn-small', type: 'button', onclick: () => { CF.unlockSound(); chime(); toast('Sound is on'); } }, 'Turn on sound');
    }
    ui.alertCard.replaceChildren(el('div', {}, el('strong', {}, title), el('p', { class: 'muted' }, text)), action);
  }

  // ---------- payment: PromptPay (demo) or pay at the counter ----------
  let payKey = '';
  let payBusy = false;

  /** The QR code as an <svg>. DEMO: it holds plain text, not a real PromptPay code, so a bank app cannot pay it. */
  function qrSvg() {
    const box = el('div', { class: 'pay-qr', role: 'img', 'aria-label': `Demo QR code for ${Cart.baht(order.total)}` });
    if (typeof qrcode !== 'function') return box;
    const qr = qrcode(0, 'M');
    qr.addData(`CANTEENFLOW DEMO - NOT A REAL PROMPTPAY CODE\nOrder ${order.orderNumber}\nAmount ${order.total} THB`);
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 4, scalable: true });
    return box;
  }

  async function payRequest(path, success) {
    if (payBusy) return;
    payBusy = true;
    payKey = ''; // redraw with the buttons disabled
    renderPayment();
    const { ok, data } = await api(`/api/orders/${encodeURIComponent(order.orderNumber)}/${path}`, { method: 'POST', body: {} });
    payBusy = false;
    if (ok && data.order) {
      myOrders.update(data.order);
      order = myOrders.find(order.orderNumber) || data.order;
      toast(success);
    } else {
      toast((data && data.error) || 'That did not work. Check your connection and try again.', 'error');
      await sync();
    }
    payKey = '';
    renderPayment();
    tick();
  }

  /** Draws the payment card when the payment state changes; the countdown is updated every second. */
  function renderPayment() {
    const p = Schedule.paymentState(order, clock.read());
    const final = Schedule.orderStatus(order, clock.read()).final;
    ui.steps.lastChild.textContent = p.paid ? 'Collect' : 'Collect & pay';
    const key = `${p.method}|${p.paid}|${p.awaiting}|${p.expired}|${final}|${payBusy}`;
    if (key === payKey) {
      if (p.awaiting && ui.payLeft) ui.payLeft.textContent = Schedule.formatCountdown(p.secondsLeft);
      return;
    }
    payKey = key;
    ui.payLeft = null;
    const card = ui.payCard;
    card.className = 'panel pay-card';
    if (p.paid) {
      card.classList.add('is-paid');
      card.replaceChildren(el('strong', {}, `✅ Paid ${Cart.baht(order.total)}`),
        el('p', { class: 'muted' }, `${order.paymentMethod === 'PROMPTPAY' ? 'By PromptPay (demo)' : 'At the counter'}${order.paidAt ? ` at ${order.paidAt.slice(11)}` : ''}. Nothing more to pay.`));
    } else if (final) {
      card.replaceChildren(el('strong', {}, 'Nothing to pay'), el('p', { class: 'muted' }, 'This order is closed and was not paid.'));
    } else if (p.awaiting) {
      ui.payLeft = el('strong', { class: 'pay-left' }, Schedule.formatCountdown(p.secondsLeft));
      card.classList.add('is-awaiting');
      card.replaceChildren(
        el('div', { class: 'pay-head' },
          el('strong', {}, `Pay ${Cart.baht(order.total)} with PromptPay`), el('span', { class: 'demo-chip' }, 'Demo')),
        el('p', { class: 'muted' }, 'The stall starts cooking once your payment arrives.'),
        qrSvg(),
        el('p', { class: 'pay-expiry' }, 'QR code expires in ', ui.payLeft),
        el('p', { class: 'sim-note' }, 'Demo: this is not a real PromptPay QR code and no money moves. Press "Simulate payment" to pretend you paid.'),
        el('div', { class: 'pay-actions' },
          el('button', { class: 'btn', type: 'button', disabled: payBusy, onclick: () => payRequest('pay', 'Payment received (demo). The stall can start your order.') },
            payBusy ? 'Please wait…' : 'Simulate payment'),
          el('button', { class: 'btn btn-ghost', type: 'button', disabled: payBusy, onclick: () => payRequest('pay-at-counter', 'OK: pay at the counter when you collect.') },
            'Pay at the counter instead')));
    } else {
      card.replaceChildren(el('strong', {}, `💵 Pay ${Cart.baht(order.total)} at the counter`),
        el('p', { class: 'muted' }, p.expired
          ? 'The QR code expired, so this order is now pay at the counter. The stall can start it.'
          : 'Pay at the stall when you collect your food.'));
    }
  }

  // ---------- page ----------
  function render() {
    // SVG needs the SVG namespace, so build the ring with innerHTML.
    const timer = el('div', { class: 'timer', role: 'img' });
    timer.innerHTML = `<svg viewBox="0 0 190 190" aria-hidden="true"><circle class="track" cx="95" cy="95" r="82" fill="none" stroke-width="12"/><circle class="bar" cx="95" cy="95" r="82" fill="none" stroke-width="12" stroke-dasharray="${RING}" stroke-dashoffset="${RING}"/></svg>`;
    ui.timer = timer;
    ui.bar = timer.querySelector('.bar');
    ui.big = el('div', { class: 'big' }, '--:--');
    ui.small = el('div', { class: 'small' }, 'until ready');
    timer.append(el('div', { class: 'timer-text', 'aria-live': 'off' }, ui.big, ui.small));

    ui.pill = el('span', { class: 'status-pill' }, STATUS_TEXT[order.status] || order.status);
    ui.steps = el('ol', { class: 'track-steps', 'aria-label': 'Order progress' },
      ['Received', 'Preparing', 'Ready', 'Collect & pay'].map((t) => el('li', {}, t)));
    ui.headline = el('p', { style: 'margin:8px 0 0;font-weight:600', 'aria-live': 'polite' });

    const check = el('div', {});
    check.innerHTML = '<svg class="check" viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="28" fill="none" stroke-width="4"/><path d="M20 33l8 8 16-17" fill="none" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

    const copy = el('button', {
      class: 'btn btn-ghost btn-small copy-btn', type: 'button',
      onclick: async () => {
        try { await navigator.clipboard.writeText(order.orderNumber); toast('Order number copied'); } catch (e) { toast('Copy failed: write it down', 'error'); }
      },
    }, 'Copy number');

    ui.hero = el('section', { class: 'confirm-hero' },
      isNew ? check : null,
      order.pickupCode
        ? el('div', { class: 'pickup-code-box' },
          el('p', { class: 'muted', style: 'margin:0' }, isNew ? 'Order placed! Your pickup code' : 'Your pickup code'),
          el('div', { class: 'pickup-code', 'aria-label': `Pickup code ${order.pickupCode.split('').join(' ')}` }, order.pickupCode),
          el('p', { class: 'pickup-code-help' }, 'Show this code at the counter'),
          el('div', { class: 'order-number-small' }, el('span', { class: 'muted' }, 'Order '), el('strong', {}, order.orderNumber), ' ', copy))
        : el('div', {},
          el('p', { class: 'muted', style: 'margin:0' }, isNew ? 'Order placed! Show this number at the stall' : 'Your order number'),
          el('div', { class: 'order-number' }, order.orderNumber), copy),
      el('div', { style: 'margin-top:12px' }, ui.pill),
      timer,
      ui.headline,
      ui.steps);

    ui.alertCard = el('section', { class: 'panel alert-card', 'aria-live': 'polite' });
    ui.payCard = el('section', { class: 'panel pay-card', 'aria-label': 'Payment' });

    const items = el('div', {}, order.items.map((i) => el('div', { class: 'line', style: 'grid-template-columns:1fr auto' },
      el('div', {}, el('div', { class: 'line-name' }, `${i.quantity} × ${i.name}`), el('div', { class: 'line-unit' }, `${Cart.baht(i.unitPrice)} each`)),
      el('div', { class: 'line-total' }, Cart.baht(i.lineTotal)))));

    const details = el('section', { class: 'panel' },
      el('h2', {}, 'Pickup details'),
      el('dl', { class: 'kv' },
        el('dt', {}, 'Stall'), el('dd', {}, order.stall.name),
        el('dt', {}, 'Where'), el('dd', {}, order.stall.area),
        el('dt', {}, 'Pickup'), el('dd', {}, `Today ${order.pickupStart}–${order.pickupEnd}`),
        order.pickupCode ? el('dt', {}, 'Pickup code') : null, order.pickupCode ? el('dd', {}, el('strong', {}, order.pickupCode)) : null,
        el('dt', {}, 'Name'), el('dd', {}, order.customerName),
        el('dt', {}, 'Placed'), el('dd', {}, `${order.date} at ${order.placedAt}`),
        order.note ? el('dt', {}, 'Note') : null, order.note ? el('dd', {}, order.note) : null),
      el('h3', {}, 'Items'), items,
      el('div', { class: 'total-row' }, el('span', {}, 'Total'), el('span', {}, Cart.baht(order.total))),
      el('p', { class: 'sim-note' }, 'The stall updates the status on its kitchen screen: Received → Preparing → Ready → Collected. This page updates by itself. You can cancel in My orders until the stall starts preparing.'));

    // The "Ready" banner stays at the top of the screen until closed.
    ui.banner = el('div', { class: 'ready-banner', role: 'alert', hidden: true },
      el('div', { class: 'wrap ready-banner-row' },
        el('span', { class: 'ready-banner-icon', 'aria-hidden': 'true' }, '🎉'),
        el('div', {},
          el('strong', {}, 'Your order is ready!'),
          el('span', {}, ` Go to ${order.stall.name} (${order.stall.area}) and show ${codeText()}.`)),
        el('button', { class: 'btn btn-small', type: 'button', onclick: () => { bannerClosed = true; ui.banner.hidden = true; } }, 'OK')));
    document.body.append(ui.banner);

    root.replaceChildren(
      el('a', { class: 'back', href: '/' }, '← Order something else'),
      el('div', { class: 'confirm-layout' }, ui.hero, el('div', {}, ui.payCard, ui.alertCard, details,
        el('a', { class: 'btn btn-ghost btn-block', href: '/orders' }, 'My orders'))));
    renderPayment();
    renderAlertCard();
    if (isNew) { confetti(ui.hero); toast('Order placed · status Received'); }
  }

  /** The order just became Ready while this page is open: banner, sound, notification. */
  function announceReady() {
    bannerClosed = false;
    chime(3);
    confetti(ui.hero);
    alerts.show(`Your order is ready · ${order.pickupCode || order.orderNumber}`,
      `Go to ${order.stall.name} and show ${codeText()} at the counter.`, order.orderNumber);
  }

  /** Runs every second: countdown, ring, steps, banner. */
  function tick() {
    if (!order) return;
    const st = Schedule.orderStatus(order, clock.read());
    const idx = STEPS.indexOf(st.status);
    ui.steps.querySelectorAll('li').forEach((li, i) => {
      li.className = i < idx ? 'done' : i === idx ? 'done current' : '';
    });
    ui.pill.textContent = STATUS_TEXT[st.status] || st.status;
    ui.pill.classList.toggle('ready', st.status === 'READY');
    ui.hero.classList.toggle('ready', st.status === 'READY');
    ui.timer.classList.toggle('ready', st.status === 'READY');
    ui.bar.setAttribute('stroke-dashoffset', String(RING * (1 - st.progress)));

    if (st.final) {
      ui.big.textContent = FINAL_TEXT[st.status];
      ui.small.textContent = '';
      ui.headline.textContent = st.status === 'COLLECTED' ? 'Collected. Enjoy your meal!'
        : st.status === 'NO_SHOW' ? 'The stall marked this order as not collected (No-show).'
          : order.cancelledBy === 'vendor' ? `Cancelled by the stall. Reason: ${order.statusReason || 'not given'}`
            : `You cancelled this order${order.statusChangedAt ? ` at ${order.statusChangedAt.slice(11)}` : ''}. Its pickup place was released.`;
      ui.hero.classList.toggle('is-cancelled', st.status !== 'COLLECTED');
      ui.timer.setAttribute('aria-label', FINAL_TEXT[st.status]);
      document.title = `${FINAL_TEXT[st.status]} · ${order.orderNumber}`;
    } else if (st.status === 'READY') {
      ui.big.textContent = 'Ready!';
      ui.small.textContent = `Collect at ${order.stall.name}`;
      ui.headline.textContent = st.expired
        ? 'Your pickup window has passed. Please go to the stall as soon as you can.'
        : `Your food is ready. Go to ${order.stall.area} and show ${codeText()}.`;
      ui.timer.setAttribute('aria-label', 'Your order is ready');
      document.title = `✅ Ready · ${order.pickupCode || order.orderNumber}`;
    } else {
      const left = Schedule.formatCountdown(st.secondsToReady);
      ui.big.textContent = left;
      ui.small.textContent = 'until ready';
      ui.headline.textContent = st.status === 'RECEIVED' && Schedule.paymentState(order, clock.read()).awaiting
        ? 'Pay with PromptPay below so the stall can start your order.'
        : st.status === 'RECEIVED'
        ? 'Waiting for the stall to accept your order. You can still cancel it in My orders.'
        : `The stall is preparing your food now. Pickup from ${order.pickupStart}.`;
      ui.timer.setAttribute('aria-label', `Ready in ${left}`);
      document.title = `${left} · ${order.orderNumber}`;
    }
    if (lastStatus && lastStatus !== st.status) {
      toast(`Status: ${STATUS_TEXT[st.status]}`, st.status === 'CANCELLED' || st.status === 'NO_SHOW' ? 'error' : '');
      if (st.status === 'READY') announceReady();
      renderAlertCard();
    }
    ui.banner.hidden = st.status !== 'READY' || bannerClosed;
    lastStatus = st.status;
    renderPayment();
  }

  /** Look the order up on the server (the stall changes its status there). */
  async function sync() {
    const { ok, data } = await api(`/api/orders/${encodeURIComponent(number)}`);
    if (ok && data.order) {
      // Keep this device's copy (and its student ID) in step with the server.
      if (myOrders.find(data.order.orderNumber)) myOrders.update(data.order);
      else myOrders.add(data.order);
      order = myOrders.find(data.order.orderNumber) || data.order;
    }
    return ok;
  }

  async function start() {
    if (!/^CF-[A-Z0-9]{6}$/.test(number)) return notFound('That is not a valid order number.');
    // Orders placed on this device are saved here, so the page shows at once;
    // an order from another device is looked up on the server first.
    order = myOrders.find(number);
    if (!order) {
      await sync();
      if (!order) return notFound(`Order ${number} was not found.`);
    }
    render();
    tick();
    setInterval(tick, 1000);
    // The stall changes the status on the server: check now, every few seconds, and when the page comes back to the front.
    const r = await rules();
    const every = ((r && r.STATUS_POLL_SECONDS) || 10) * 1000;
    const poll = async () => { if (!Schedule.orderStatus(order, clock.read()).final) { await sync(); tick(); } };
    poll();
    setInterval(poll, every);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') poll(); });
    if (alerts.permission() === 'granted') alerts.worker(); // ready before it is needed
  }
  start();
})();
