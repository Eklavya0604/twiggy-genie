const byId = id => document.getElementById(id);
const formatMoney = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = value => formatMoney.format(value);

const sessionId = location.hash.slice(1);
let activeMethod = 'UPI';
let session = null;
let profile = null;
let processing = false;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function request(path, { body, method = body ? 'POST' : 'GET' } = {}) {
  const headers = new Headers();
  headers.set('X-Twiggy-Client', 'web');
  if (profile) headers.set('X-Twiggy-Account', profile.id);
  if (body) headers.set('Content-Type', 'application/json');
  return fetch(`/api${path}`, { method, headers, body: body && JSON.stringify(body) });
}

async function json(path, options) {
  const response = await request(path, options);
  const result = await response.json();
  if (!response.ok) {
    const err = new Error(result.message ?? result.issues?.[0]?.message ?? 'Request failed.');
    err.status = response.status;
    err.code = result.code;
    throw err;
  }
  return result;
}

function showInlineError(message) {
  const box = byId('pay-inline-err');
  box.textContent = message;
  box.hidden = !message;
}

function renderSession(next) {
  session = next;
  if (session.status === 'SUCCESS' && session.order) {
    location.replace(`/payment-success#${session.order.id}`);
    return;
  }
  const badge = byId('pay-status-badge');
  badge.textContent = session.status;
  badge.className = session.status === 'FAILED' || session.status === 'CANCELLED'
    ? 'badge cancelled'
    : session.status === 'SUCCESS' ? 'badge delivered' : 'badge';

  byId('pay-amount-big').textContent = money(session.amount);
  byId('pay-txn-meta').textContent = `Ref: ${session.transaction_id} · ${session.currency}`;
  byId('pay-submit-btn').textContent = `Pay ${money(session.amount)} (Demo)`;

  const itemsEl = byId('pay-items');
  itemsEl.replaceChildren();
  for (const item of session.items ?? []) {
    const row = el('div', undefined, 'line');
    row.append(el('span', `${item.quantity} × ${item.name}`), el('span', money(item.subtotal)));
    itemsEl.append(row);
  }
  const totalRow = el('div', undefined, 'line total');
  totalRow.append(el('span', 'Total'), el('span', money(session.amount)));
  itemsEl.append(totalRow);

  if (session.address?.label) {
    byId('pay-delivery').textContent = `Deliver to: ${session.address.label} · ${session.eta_minutes} min ETA`;
  }

  const feedback = byId('pay-feedback');
  const form = byId('pay-form');
  if (session.status === 'FAILED') {
    byId('pay-feedback-text').textContent = session.failure_reason || 'Payment failed. Your cart is safe — retry or switch to Pay on Delivery.';
    byId('pay-retry-btn').hidden = false;
    feedback.hidden = false;
    form.hidden = false;
  } else if (session.status === 'CANCELLED') {
    byId('pay-feedback-text').textContent = 'Payment cancelled. Your cart is safe — switch to Pay on Delivery or return to Cart to start again.';
    byId('pay-retry-btn').hidden = true;
    feedback.hidden = false;
    form.hidden = true;
  } else {
    feedback.hidden = true;
    form.hidden = false;
  }
}

function selectMethod(method) {
  activeMethod = method;
  showInlineError('');
  for (const btn of document.querySelectorAll('.pay-tab')) {
    const active = btn.dataset.method === method;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  for (const panel of document.querySelectorAll('[data-method-panel]')) {
    panel.hidden = panel.dataset.methodPanel !== method;
  }
}

for (const btn of document.querySelectorAll('.pay-tab')) {
  btn.addEventListener('click', () => selectMethod(btn.dataset.method));
}
for (const chip of document.querySelectorAll('[data-upi]')) {
  chip.addEventListener('click', () => { byId('upi-id').value = chip.dataset.upi; });
}
for (const chip of document.querySelectorAll('[data-card]')) {
  chip.addEventListener('click', () => { byId('card-number').value = chip.dataset.card; });
}

byId('pay-retry-btn').addEventListener('click', () => {
  showInlineError('');
  byId('pay-feedback').hidden = true;
  byId('pay-form').hidden = false;
});

byId('pay-switch-cod-btn').addEventListener('click', async () => {
  const btn = byId('pay-switch-cod-btn');
  btn.disabled = true;
  showInlineError('');
  try {
    let confirmationId = session?.confirmation_id;
    let res;
    if (confirmationId) {
      try {
        res = await json('/orders', {
          method: 'POST',
          body: { confirmation_id: confirmationId, idempotency_key: `cod-fallback-${sessionId}` },
        });
      } catch (err) {
        if (err.code !== 'INVALID_CONFIRMATION') throw err;
      }
    }
    if (!res) {
      const preview = await json('/orders/preview', { method: 'POST' });
      res = await json('/orders', {
        method: 'POST',
        body: { confirmation_id: preview.confirmation_id, idempotency_key: `cod-fallback-${sessionId}` },
      });
    }
    if (res.status === 'RECONFIRM_REQUIRED') {
      res = await json('/orders', {
        method: 'POST',
        body: { confirmation_id: res.confirmation_id, idempotency_key: `cod-fallback2-${sessionId}` },
      });
    }
    if (res.order?.id) location.replace(`/payment-success#${res.order.id}`);
  } catch (error) {
    showInlineError(error.message || 'Could not switch to Pay on Delivery.');
    btn.disabled = false;
  }
});

byId('pay-cancel-btn').addEventListener('click', async () => {
  if (processing) return;
  const btn = byId('pay-cancel-btn');
  btn.disabled = true;
  try {
    renderSession(await json(`/payments/sessions/${sessionId}/cancel`, { method: 'POST' }));
  } catch (error) {
    showInlineError(error.message);
  } finally {
    btn.disabled = false;
  }
});

byId('pay-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (processing) return;
  processing = true;
  showInlineError('');
  const submitBtn = byId('pay-submit-btn');
  const cancelBtn = byId('pay-cancel-btn');
  submitBtn.disabled = true;
  cancelBtn.disabled = true;
  submitBtn.textContent = 'Processing demo payment…';
  try {
    const body = { method: activeMethod };
    if (activeMethod === 'UPI') body.upi_id = byId('upi-id').value.trim();
    if (activeMethod === 'CARD') body.card_number = byId('card-number').value.trim();
    if (activeMethod === 'NET_BANKING') body.bank = byId('bank-select').value;
    const updated = await json(`/payments/sessions/${sessionId}/process`, { method: 'POST', body });
    renderSession(updated);
  } catch (error) {
    showInlineError(error.message || 'Could not process payment.');
  } finally {
    processing = false;
    submitBtn.disabled = false;
    cancelBtn.disabled = false;
    if (session && session.status !== 'SUCCESS') {
      submitBtn.textContent = `Pay ${money(session.amount)} (Demo)`;
    }
  }
});

try {
  if (!/^[0-9a-f-]{36}$/i.test(sessionId)) throw new Error('Invalid or missing payment session ID.');
  profile = await json('/profile');
  const [bankData, sessionData] = await Promise.all([
    json('/payments/banks'),
    json(`/payments/sessions/${sessionId}`),
  ]);
  const select = byId('bank-select');
  select.replaceChildren(...bankData.banks.map(bank => new Option(bank.label, bank.id)));
  byId('pay-loading').hidden = true;
  byId('pay-shell').hidden = false;
  renderSession(sessionData);
} catch (error) {
  byId('pay-loading').hidden = true;
  byId('pay-error-page').hidden = false;
  byId('pay-error-msg').textContent = error.status === 401
    ? 'Please sign in first to complete your payment.'
    : error.message || 'Could not load payment session.';
}
