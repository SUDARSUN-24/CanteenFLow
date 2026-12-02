// Kitchen screen (/kitchen): a tablet-sized live board of one stall's tickets.
// New → Preparing → Ready → Picked up, with a timer per ticket that turns
// yellow and then red, priority tags and cooking order (public/js/kitchen-rules.js).
// Uses the same demo PIN sign-in and vendor API as /vendor; the server checks every action.
// Reject, Cancel, No-show and Sold Out stay on the vendor page.
(function () {
  const { api, el, toast, clock, chime } = CF;
  const K = KitchenRules;
  const TOKEN_KEY = 'canteenflow:kitchenToken';
  const STALL_KEY = 'canteenflow:kitchenStall';
  const COLUMNS = ['NEW', 'PREPARING', 'READY'];
  const ACTION_TEXT = { accept: 'Start preparing', ready: 'Mark ready', collected: 'Picked up' };
  const $ = (id) => document.getElementById(id);
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set: (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* blocked */ } },
  };

  // The tablet stays signed in (in this browser) until the sign-in expires.
  let token = store.get(TOKEN_KEY);
  let rules = null; // from /api/config (src/config.js)
  let orders = null; // last list from the server
  const cards = new Map(); // order number -> { node, sig, refs }
  const seen = new Set(); // order numbers already shown (to spot new ones)
  const pending = new Set(); // order numbers with a request on its way
  let lastSync = 0;
  let syncFailed = false;
  let syncing = false;
  let timers = [];

  /** API call with the stall token; signs out when the token is refused. */
  async function vapi(path, options = {}) {
    const res = await fetch(path, {
      method: options.method || 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Clock-Offset': String(clock.offset()) },
      body: options.body ? JSON.stringify(options.body) : undefined,
    }).catch(() => null);
    if (!res) return { ok: false, status: 0, data: { error: 'No connection. The screen keeps trying.' } };
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) signOut('Your sign-in has expired. Please sign in again.');
    return { ok: res.ok, status: res.status, data };
  }

  // ---------- sign in / out ----------
  async function showLogin(message = '') {
    stop();
    $('k-desk').hidden = true;
    $('k-login').hidden = false;
    $('k-login-error').textContent = message;
    const { ok, data } = await api('/api/vendor/stalls');
    if (!ok) { $('k-login-error').textContent = data.error || 'Could not load the stalls.'; return; }
    const last = store.get(STALL_KEY);
    $('k-stall-pick').replaceChildren(...data.stalls.map((s) => el('option', { value: s.id, selected: String(s.id) === last }, s.name)));
  }

  function signOut(message) {
    token = null;
    store.set(TOKEN_KEY, null);
    orders = null;
    cards.forEach((c) => c.node.remove());
    cards.clear();
    seen.clear();
    showLogin(message);
  }

  $('k-login').addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = $('k-login-btn');
    btn.disabled = true;
    const stallId = Number($('k-stall-pick').value);
    const { ok, data } = await api('/api/vendor/login', { method: 'POST', body: { stallId, pin: $('k-pin').value } });
    btn.disabled = false;
    if (!ok) { $('k-login-error').textContent = data.error || 'Could not sign in.'; return; }
    token = data.token;
    store.set(TOKEN_KEY, token);
    store.set(STALL_KEY, String(stallId));
    $('k-pin').value = '';
    openDesk();
  });
  $('k-out').addEventListener('click', () => signOut(''));

  // ---------- loading ----------
  async function sync() {
    if (!token || syncing) return;
    syncing = true;
    const { ok, data } = await vapi('/api/vendor/orders');
    syncing = false;
    if (!token) return;
    if (!ok) { syncFailed = true; tickBar(); return; }
    syncFailed = false;
    lastSync = Date.now();
    $('k-stall').textContent = data.stall.name;
    document.title = `Kitchen · ${data.stall.name}`;

    // A new ticket (not the first load): sound, flash and a screen-reader message.
    const fresh = data.orders.filter((o) => o.storedStatus === 'RECEIVED' && !seen.has(o.orderNumber));
    if (orders && fresh.length) {
      chime();
      $('k-live').textContent = `New order${fresh.length > 1 ? 's' : ''}: ${fresh.map((o) => o.orderNumber).join(', ')}`;
      fresh.forEach((o) => { o.isFresh = true; });
    }
    data.orders.forEach((o) => seen.add(o.orderNumber));
    orders = data.orders;
    render();
  }

  // ---------- board ----------
  /** One ticket card. Rebuilt only when its content changes; the timer is updated in place. */
  function buildCard(o) {
    const refs = {
      timer: el('span', { class: 'kds-timer-value' }),
      timerLabel: el('span', { class: 'kds-timer-label' }),
      tags: el('div', { class: 'kds-tags' }),
      when: el('div', { class: 'kds-when' }),
      button: el('button', { class: 'kds-action', type: 'button', onclick: () => act(o) }),
    };
    const node = el('article', { class: 'kds-card', 'data-order': o.orderNumber, 'aria-label': `Order ${o.orderNumber}` },
      el('div', { class: 'kds-card-top' },
        el('div', {},
          o.pickupCode ? el('div', { class: 'kds-code', 'aria-label': `Pickup code ${o.pickupCode}` }, el('small', {}, 'Code '), o.pickupCode) : null,
          el('div', { class: 'kds-num' }, o.orderNumber),
          el('div', { class: 'kds-who' }, o.customerName)),
        el('div', { class: 'kds-timer', role: 'timer' }, refs.timer, refs.timerLabel)),
      refs.when,
      refs.tags,
      el('ul', { class: 'kds-items' }, o.items.map((i) => el('li', {}, el('b', {}, `${i.quantity}×`), ' ', i.name))),
      o.note ? el('p', { class: 'kds-note' }, el('span', { 'aria-hidden': 'true' }, '✎ '), o.note) : null,
      refs.button);
    if (o.isFresh) {
      node.classList.add('is-new');
      setTimeout(() => node.classList.remove('is-new'), 6000);
    }
    return { node, refs, sig: '', tagSig: '' };
  }

  const cardSig = (o) => [o.storedStatus, o.note, o.customerName, o.pickupCode, ...o.items.map((i) => `${i.quantity}${i.name}`)].join('|');

  function updateCard(card, o, t) {
    const { refs } = card;
    const level = `kds-card level-${t.level}${card.node.classList.contains('is-new') ? ' is-new' : ''}`;
    if (card.node.className !== level) card.node.className = level;

    if (t.column === 'READY') {
      refs.timer.textContent = K.formatElapsed(t.readySeconds);
      refs.timerLabel.textContent = 'ready for';
    } else if (t.waiting) {
      refs.timer.textContent = K.formatElapsed(t.startsInSeconds);
      refs.timerLabel.textContent = 'starts in';
    } else {
      refs.timer.textContent = K.formatElapsed(t.elapsedSeconds);
      refs.timerLabel.textContent = t.isPreorder ? 'since cook time' : 'waiting';
    }
    const when = `Placed ${o.placedAt}${o.date !== clock.read().date ? ` (${o.date})` : ''} · Pickup ${o.pickupStart}${t.isPreorder ? ` · Cook from ${t.cookStartText}` : ''}`;
    if (refs.when.textContent !== when) refs.when.textContent = when;

    const tagSig = t.tags.map((x) => x.text).join('|');
    if (card.tagSig !== tagSig) {
      card.tagSig = tagSig;
      refs.tags.replaceChildren(...t.tags.map((x) => el('span', { class: `kds-tag kds-tag-${x.kind}` }, x.text)));
    }

    const busy = pending.has(o.orderNumber);
    const label = busy ? 'Saving…' : t.awaitingPayment ? 'Waiting for payment' : t.action === 'accept' && t.waiting ? 'Start early' : ACTION_TEXT[t.action];
    if (refs.button.textContent !== label) refs.button.textContent = label;
    refs.button.disabled = busy || t.awaitingPayment;
    refs.button.className = `kds-action kds-action-${t.action}`;
  }

  /** Put every active ticket in its column, in cooking order. Runs every second. */
  function render() {
    if (!orders || !rules) return;
    const c = clock.read();
    const groups = Object.fromEntries(COLUMNS.map((k) => [k, []]));
    for (const o of orders) {
      const t = K.ticket(o, c, rules);
      if (t.column) groups[t.column].push({ order: o, ticket: t });
    }
    const live = new Set();
    for (const col of COLUMNS) {
      const list = groups[col].sort(K.compare);
      const box = $(`l-${col}`);
      list.forEach(({ order: o, ticket: t }, i) => {
        live.add(o.orderNumber);
        let card = cards.get(o.orderNumber);
        const sig = cardSig(o);
        if (!card || card.sig !== sig) {
          const next = buildCard(o);
          if (card) card.node.replaceWith(next.node);
          card = next;
          card.sig = sig;
          cards.set(o.orderNumber, card);
        }
        card.order = o;
        updateCard(card, o, t);
        if (box.children[i] !== card.node) box.insertBefore(card.node, box.children[i] || null);
      });
      $(`c-${col}`).textContent = String(list.length);
      box.parentElement.classList.toggle('is-empty', list.length === 0);
    }
    for (const [n, card] of cards) if (!live.has(n)) { card.node.remove(); cards.delete(n); }
    const done = orders.filter((o) => o.storedStatus === 'COLLECTED').length;
    $('k-done').textContent = `Picked up today: ${done}`;
  }

  /** The one forward step for a ticket. */
  async function act(o) {
    const card = cards.get(o.orderNumber);
    const current = (card && card.order) || o;
    const action = K.NEXT_ACTION[current.storedStatus];
    if (!action || pending.has(current.orderNumber)) return; // double tap: one request only
    pending.add(current.orderNumber);
    render();
    const { ok, data } = await vapi(`/api/vendor/orders/${encodeURIComponent(current.orderNumber)}/${action}`, { method: 'POST', body: {} });
    pending.delete(current.orderNumber);
    if (ok) {
      // Show the new status at once; the next sync confirms it.
      orders = orders.map((x) => (x.orderNumber === current.orderNumber ? { ...x, ...data.order } : x));
      toast(`${current.orderNumber}: ${action === 'collected' ? 'Picked up' : CF.STATUS_TEXT[data.order.storedStatus]}`);
    } else {
      toast(data.error || 'That did not work. Please try again.', 'error');
    }
    render();
    sync();
  }

  // ---------- top bar ----------
  function tickBar() {
    const c = clock.read();
    const chip = $('k-clock');
    chip.replaceChildren(el('span', {}, c.label), el('span', { class: `kds-mode${clock.isDemo() ? ' demo' : ''}` }, clock.isDemo() ? 'Demo clock' : 'Live'));
    const s = $('k-sync');
    const ago = lastSync ? Math.round((Date.now() - lastSync) / 1000) : null;
    s.className = `kds-sync${syncFailed ? ' is-off' : ''}`;
    s.textContent = syncFailed ? 'Offline · retrying' : ago == null ? 'Connecting…' : `Live · updated ${ago < 2 ? 'just now' : `${ago} s ago`}`;
  }
  $('k-clock').addEventListener('click', () => CF.openClockDialog());

  function showAlert(message, withClock) {
    $('k-alert').replaceChildren(el('div', { class: 'kds-alert', role: 'alert' },
      el('span', {}, message),
      withClock ? el('button', { class: 'kds-btn', type: 'button', onclick: () => CF.openClockDialog() }, 'Set demo clock') : null,
      el('button', { class: 'kds-btn kds-btn-ghost', type: 'button', onclick: () => $('k-alert').replaceChildren() }, 'Dismiss')));
  }

  $('k-demo').addEventListener('click', async () => {
    const btn = $('k-demo');
    btn.disabled = true;
    const { ok, data } = await vapi('/api/vendor/demo-orders', { method: 'POST', body: {} });
    btn.disabled = false;
    if (!ok) { showAlert(data.error || 'Could not add demo orders.', data.code === 'STALL_CLOSED'); return; }
    $('k-alert').replaceChildren();
    data.orderNumbers.forEach((n) => seen.add(n)); // no "new order" sound for our own demo tickets
    toast(`Added ${data.created} demo orders`);
    sync();
  });

  // Full screen (tablets and desktop browsers that allow it).
  const full = $('k-full');
  if (document.documentElement.requestFullscreen) {
    full.hidden = false;
    full.addEventListener('click', () => {
      if (document.fullscreenElement) document.exitFullscreen();
      else document.documentElement.requestFullscreen().catch(() => toast('Full screen is not allowed here.', 'error'));
    });
    document.addEventListener('fullscreenchange', () => { full.textContent = document.fullscreenElement ? 'Exit full screen' : 'Full screen'; });
  }

  // Keep the tablet screen awake while the board is open (where the browser allows it).
  async function keepAwake() {
    try { if ('wakeLock' in navigator && document.visibilityState === 'visible') await navigator.wakeLock.request('screen'); } catch (e) { /* not allowed */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && token) { keepAwake(); sync(); }
  });

  // ---------- start ----------
  function stop() { timers.forEach(clearInterval); timers = []; }

  async function loadRules() {
    for (;;) {
      const { ok, data } = await api('/api/config');
      if (ok) return data.rules;
      showAlert('Could not reach the server. Trying again…');
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  async function openDesk() {
    $('k-login').hidden = true;
    $('k-desk').hidden = false;
    rules = rules || await loadRules();
    $('k-alert').replaceChildren();
    $('k-legend').textContent = `Timer turns yellow after ${rules.KDS_WARN_MINUTES} min and red after ${rules.KDS_LATE_MINUTES} min. ` +
      `Order of cooking: late first, then large orders (${rules.LARGE_ORDER_ITEMS}+ items), then by cooking time. ` +
      `Pre-orders wait until their cooking time. A PromptPay order can start once it is paid; if the QR code expires (${rules.PAYMENT_WINDOW_MINUTES} min) it becomes pay at the counter. ` +
      'Reject, cancel, No-show and Sold Out are on the vendor page.';
    tickBar();
    keepAwake();
    stop();
    timers.push(setInterval(() => { tickBar(); render(); }, 1000));
    timers.push(setInterval(sync, rules.KDS_POLL_SECONDS * 1000));
    sync();
  }

  if (token) openDesk(); else showLogin();
})();
