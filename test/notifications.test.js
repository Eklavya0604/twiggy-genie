import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createNotificationEngine } from '../src/notifications.js';
import { openStore } from '../src/store.js';

test('notification engine persists VAPID keys, pushes stage changes without duplicates, and removes 410 subscriptions', async () => {
  let clock = 1_000_000;
  const store = openStore(':memory:', { now: () => clock, stageMs: 20_000 });
  const sent = [];
  const engine1 = createNotificationEngine(store, {
    env: {},
    sender: async (sub, payload) => {
      sent.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      if (sub.endpoint.includes('dead')) {
        const err = new Error('Gone');
        err.statusCode = 410;
        throw err;
      }
    },
  });
  const engine2 = createNotificationEngine(store, { env: {} });
  assert.equal(engine1.enabled, true);
  assert.equal(engine1.publicKey, engine2.publicKey);

  const server = createApp(store, { now: () => clock, enableEval: true, notifications: engine1 }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const req = async (path, { method = 'GET', token, body } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: `Bearer ${token}` }),
      },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };

  try {
    const { data: { token } } = await req('/eval/token', {
      method: 'POST',
      body: { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 },
    });

    // Rejects insecure HTTP endpoint (SSRF guard).
    const bad = await req('/notifications/subscribe', {
      method: 'POST', token,
      body: { endpoint: 'http://127.0.0.1/push', keys: { p256dh: 'a'.repeat(32), auth: 'b'.repeat(16) } },
    });
    assert.equal(bad.status, 400);

    // Subscribe one active (with browser expirationTime: null) and one expired endpoint.
    const liveSub = { endpoint: 'https://push.example/live', expirationTime: null, keys: { p256dh: 'a'.repeat(32), auth: 'b'.repeat(16) } };
    const deadSub = { endpoint: 'https://push.example/dead', expirationTime: Date.now() + 86_400_000, keys: { p256dh: 'c'.repeat(32), auth: 'd'.repeat(16) } };
    assert.equal((await req('/notifications/subscribe', { method: 'POST', token, body: liveSub })).status, 201);
    assert.equal((await req('/notifications/subscribe', { method: 'POST', token, body: deadSub })).data.deviceCount, 2);

    const cfg = await req('/notifications/config', { token });
    assert.equal(cfg.data.publicKey, engine1.publicKey);
    assert.equal(cfg.data.subscribed, true);
    assert.equal(cfg.data.deviceCount, 2);

    // Place order -> triggers immediate PLACED push and prunes the 410 endpoint.
    await req('/cart/items', { method: 'POST', token, body: { dish_id: 'D0001', quantity: 1 } });
    const preview = await req('/orders/preview', { method: 'POST', token });
    const placed = await req('/orders', { method: 'POST', token, body: { confirmation_id: preview.data.confirmation_id } });
    assert.equal(placed.status, 201);
    await new Promise(r => setImmediate(r));
    await engine1.tick();
    assert.equal(sent.filter(item => item.payload.data?.status === 'PLACED').length, 2); // live + dead attempted once
    assert.equal((await req('/notifications/config', { token })).data.deviceCount, 1);

    // Re-running tick at the same stage sends no duplicate.
    const before = sent.length;
    await engine1.tick();
    assert.equal(sent.length, before);

    // Advance to DELIVERED -> sends DELIVERED notification once.
    clock += 80_000;
    await engine1.tick();
    await engine1.tick();
    const delivered = sent.filter(item => item.payload.data?.status === 'DELIVERED');
    assert.equal(delivered.length, 1);
    assert.match(delivered[0].payload.title, /Delivered/i);

    // Test alert endpoint works.
    const testAlert = await req('/notifications/test', { method: 'POST', token });
    assert.equal(testAlert.status, 200);
    assert.equal(testAlert.data.sent, 1);

    // Unsubscribe cleans up.
    const unsub = await req('/notifications/subscribe', { method: 'DELETE', token, body: { endpoint: liveSub.endpoint } });
    assert.equal(unsub.data.subscribed, false);
    assert.equal(unsub.data.deviceCount, 0);
  } finally {
    engine1.stop();
    await new Promise(r => server.close(() => { store.close(); r(); }));
  }
});
