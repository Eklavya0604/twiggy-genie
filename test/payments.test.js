import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

async function setup() {
  const store = openStore(':memory:');
  const server = createApp(store, { enableEval: true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const req = async (path, { method = 'GET', token, body } = {}) => {
    const res = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data };
  };
  const { data: { token } } = await req('/eval/token', {
    method: 'POST',
    body: { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 5000 },
  });
  return { origin, store, req, token, close: () => new Promise(r => server.close(() => { store.close(); r(); })) };
}

test('demo payment gateway pages load and enforce server-side amount & no sensitive fields', async () => {
  const ctx = await setup();
  try {
    const payHtml = await (await fetch(`${ctx.origin}/pay`)).text();
    assert.match(payHtml, /Demo mode: do not enter real details/i);
    const okPage = await fetch(`${ctx.origin}/payment-success`);
    assert.equal(okPage.status, 200);

    await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    const preview = await ctx.req('/orders/preview', { method: 'POST', token: ctx.token });

    // Reject client-supplied amount (server calculates from cart).
    const tamper = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: preview.data.confirmation_id, amount: 1 },
    });
    assert.equal(tamper.status, 400);

    const session = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: preview.data.confirmation_id, idempotency_key: 'sess-1' },
    });
    assert.equal(session.status, 201);
    assert.equal(session.data.amount, preview.data.total);
    assert.equal(session.data.status, 'PENDING');

    // Reject CVV / PIN fields strictly.
    const cvvReject = await ctx.req(`/payments/sessions/${session.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'CARD', card_number: '4242 4242 4242 4242', cvv: '123' },
    });
    assert.equal(cvvReject.status, 400);
  } finally {
    await ctx.close();
  }
});

test('UPI fail -> retry success, idempotent replay, masked card storage, and invoice details', async () => {
  const ctx = await setup();
  try {
    await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    const preview = await ctx.req('/orders/preview', { method: 'POST', token: ctx.token });

    const s1 = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: preview.data.confirmation_id, idempotency_key: 'idem-sess' },
    });
    const s1Replay = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: preview.data.confirmation_id, idempotency_key: 'idem-sess' },
    });
    assert.equal(s1Replay.status, 200);
    assert.equal(s1Replay.data.session_id, s1.data.session_id);

    // Fail with fail@demo -> cart stays intact!
    const failed = await ctx.req(`/payments/sessions/${s1.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'UPI', upi_id: 'fail@demo' },
    });
    assert.equal(failed.status, 200);
    assert.equal(failed.data.status, 'FAILED');
    assert.equal((await ctx.req('/cart', { token: ctx.token })).data.items.length, 1);

    // Retry on card fail -> still FAILED and cart intact.
    const cardFail = await ctx.req(`/payments/sessions/${s1.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'CARD', card_number: '4000 0000 0000 0002' },
    });
    assert.equal(cardFail.data.status, 'FAILED');
    assert.equal(cardFail.data.instrument_label, 'Card •••• 0002');

    // Retry with valid dummy card -> SUCCESS, order created, cart cleared, NO full card stored!
    const success = await ctx.req(`/payments/sessions/${s1.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'CARD', card_number: '4242 4242 4242 4242' },
    });
    assert.equal(success.status, 200);
    assert.equal(success.data.status, 'SUCCESS');
    assert.equal(success.data.instrument_label, 'Card •••• 4242');
    assert.equal(success.data.order.status, 'PLACED');
    assert.equal(success.data.order.payment.status, 'SUCCESS');
    assert.equal(success.data.order.payment.method, 'CARD');
    assert.ok(!JSON.stringify(success.data).includes('4242 4242'));
    assert.equal((await ctx.req('/cart', { token: ctx.token })).data.items.length, 0);

    // Double-submit / refresh replay returns exact same single order & transaction.
    const replay = await ctx.req(`/payments/sessions/${s1.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'UPI', upi_id: 'success@demo' },
    });
    assert.equal(replay.data.order.id, success.data.order.id);
    assert.equal(replay.data.transaction_id, success.data.transaction_id);
    assert.equal((await ctx.req('/orders', { token: ctx.token })).data.orders.length, 1);

    // Invoice displays payment method, status, and transaction ID.
    const inv = await ctx.req(`/orders/${success.data.order.id}/invoice`, { token: ctx.token });
    assert.equal(inv.status, 200);
    assert.match(inv.data, /CARD \(Card •••• 4242\) · SUCCESS/);
    assert.ok(inv.data.includes(success.data.transaction_id));
  } finally {
    await ctx.close();
  }
});

test('cancellation keeps cart intact, blocks reprocessing, allows Pay on Delivery switch, and >₹2000 requires second check', async () => {
  const ctx = await setup();
  try {
    await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 10 } });
    const preview = await ctx.req('/orders/preview', { method: 'POST', token: ctx.token });
    assert.ok(preview.data.total > 2000);

    // High-value order (> ₹2,000) requires second confirmation before opening payment session.
    const first = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: preview.data.confirmation_id },
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.status, 'RECONFIRM_REQUIRED');

    const sess = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: first.data.confirmation_id },
    });
    assert.equal(sess.status, 201);

    // Cancel payment -> cart stays intact & reprocessing is blocked.
    const cancelled = await ctx.req(`/payments/sessions/${sess.data.session_id}/cancel`, { method: 'POST', token: ctx.token });
    assert.equal(cancelled.data.status, 'CANCELLED');
    assert.equal((await ctx.req('/cart', { token: ctx.token })).data.items.length, 1);

    const blocked = await ctx.req(`/payments/sessions/${sess.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'NET_BANKING', bank: 'HDFC Demo Bank' },
    });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.data.code, 'PAYMENT_CANCELLED');

    // Switch to Pay on Delivery using the intact cart & confirmation.
    const cod = await ctx.req('/orders', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: first.data.confirmation_id },
    });
    assert.equal(cod.status, 201);
    assert.equal(cod.data.order.payment.method, 'COD');
    assert.equal(cod.data.order.payment.status, 'PENDING');
    assert.equal((await ctx.req('/cart', { token: ctx.token })).data.items.length, 0);
  } finally {
    await ctx.close();
  }
});

test('Net Banking Fail Demo Bank fails cleanly and HDFC Demo Bank succeeds', async () => {
  const ctx = await setup();
  try {
    await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    const preview = await ctx.req('/orders/preview', { method: 'POST', token: ctx.token });
    const sess = await ctx.req('/payments/sessions', {
      method: 'POST', token: ctx.token,
      body: { confirmation_id: preview.data.confirmation_id },
    });

    const fail = await ctx.req(`/payments/sessions/${sess.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'NET_BANKING', bank: 'Fail Demo Bank' },
    });
    assert.equal(fail.data.status, 'FAILED');

    const ok = await ctx.req(`/payments/sessions/${sess.data.session_id}/process`, {
      method: 'POST', token: ctx.token,
      body: { method: 'NET_BANKING', bank: 'HDFC Demo Bank' },
    });
    assert.equal(ok.data.status, 'SUCCESS');
    assert.equal(ok.data.order.payment.instrument_label, 'HDFC Demo Bank');
  } finally {
    await ctx.close();
  }
});
