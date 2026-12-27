const byId = id => document.getElementById(id);
const formatMoney = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = value => formatMoney.format(value);
const TIMELINE_STAGES = [
  ['PLACED', 'Placed'],
  ['ACCEPTED', 'Accepted'],
  ['PREPARING', 'Preparing'],
  ['OUT_FOR_DELIVERY', 'On way'],
  ['DELIVERED', 'Delivered'],
];

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function addDetail(container, label, value) {
  const row = el('div', undefined, 'account-stat');
  row.append(el('span', label, 'muted'), el('strong', value));
  container.append(row);
}

function buildOrderTimeline(status) {
  const wrap = el('div', undefined, 'order-timeline');
  const activeIdx = TIMELINE_STAGES.findIndex(([key]) => key === status);
  TIMELINE_STAGES.forEach(([, label], idx) => {
    const step = el('div', undefined, `tl-step${idx <= activeIdx ? ' done' : ''}${idx === activeIdx ? ' current' : ''}`);
    step.append(el('span', undefined, 'tl-dot'), el('small', label));
    wrap.append(step);
  });
  return wrap;
}

const orderId = location.hash.slice(1);
try {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new Error('Invalid or missing order ID.');
  const res = await fetch(`/api/orders/${orderId}`, { headers: { 'X-Twiggy-Client': 'web' } });
  const order = await res.json();
  if (!res.ok) throw new Error(order.message || 'Order not found.');

  const pay = order.payment ?? { method: 'COD', status: 'PENDING', transaction_id: '—', amount: order.total };
  byId('ok-title').textContent = pay.method === 'COD'
    ? 'Order placed — Pay on Delivery'
    : 'Payment successful — Order confirmed!';
  byId('ok-subtitle').textContent = pay.method === 'COD'
    ? `Estimated arrival in ${order.eta_minutes} min at ${order.address?.label ?? 'your address'}.`
    : `Demo online payment completed (no real money charged). Estimated arrival in ${order.eta_minutes} min.`;

  if (order.status !== 'CANCELLED') {
    byId('ok-timeline').append(buildOrderTimeline(order.status));
  }

  const details = byId('ok-details');
  addDetail(details, 'Order ID', order.id);
  addDetail(details, 'Transaction ID', pay.transaction_id);
  addDetail(details, 'Payment method', pay.instrument_label ? `${pay.method} (${pay.instrument_label})` : pay.method);
  addDetail(details, 'Payment status', pay.status);
  addDetail(details, 'Order status', order.status.replaceAll('_', ' '));
  addDetail(details, 'Amount', money(pay.amount ?? order.total));
  addDetail(details, 'Timestamp', new Date(pay.updated_at ?? order.placed_at).toLocaleString());

  const itemsEl = byId('ok-items');
  for (const item of order.items ?? []) {
    const row = el('div', undefined, 'line');
    row.append(el('span', `${item.quantity} × ${item.name}`), el('span', money(item.subtotal)));
    itemsEl.append(row);
  }
  const total = el('div', undefined, 'line total');
  total.append(el('span', 'Total'), el('span', money(order.total)));
  itemsEl.append(total);

  byId('ok-invoice').href = `/api/orders/${order.id}/invoice`;
  byId('ok-loading').hidden = true;
  byId('ok-card').hidden = false;
} catch (error) {
  byId('ok-loading').hidden = true;
  byId('ok-error').hidden = false;
  byId('ok-error-msg').textContent = error.message;
}
