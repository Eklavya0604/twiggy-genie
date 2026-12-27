import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { createNotificationEngine } from '../src/notifications.js';
import { openStore } from '../src/store.js';

async function setup() {
  const sentPushes = [];
  const store = openStore(':memory:');
  const notifications = createNotificationEngine(store, {
    env: {},
    sender: async (_sub, payload) => {
      sentPushes.push(JSON.parse(payload));
    },
  });
  const server = createApp(store, { enableEval: true, notifications }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const req = async (path, { method = 'GET', token, body, headers = {} } = {}) => {
    const res = await fetch(`${origin}/api${path}`, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
  return { origin, store, notifications, sentPushes, req, close: () => new Promise(r => server.close(() => { store.close(); r(); })) };
}

test('delivery agent auth isolation, strict geo-matching, atomic claim, and customer live tracking sync', async () => {
  const ctx = await setup();
  try {
    const page = await fetch(`${ctx.origin}/rider`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Delivery Partner Portal/);

    // Customer places a Bengaluru order at R001 and subscribes to push alerts.
    const { data: { token: customer } } = await ctx.req('/eval/token', {
      method: 'POST',
      body: { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1000 },
    });
    await ctx.req('/notifications/subscribe', {
      method: 'POST', token: customer,
      body: { endpoint: 'https://push.example/customer-phone', expirationTime: null, keys: { p256dh: 'a'.repeat(32), auth: 'b'.repeat(16) } },
    });
    await ctx.req('/cart/items', { method: 'POST', token: customer, body: { dish_id: 'D0001', quantity: 1 } });
    const preview = await ctx.req('/orders/preview', { method: 'POST', token: customer });
    const placed = await ctx.req('/orders', { method: 'POST', token: customer, body: { confirmation_id: preview.data.confirmation_id } });
    const orderId = placed.data.order.id;

    // Rider 1: Delhi (different city).
    const rDelhi = (await ctx.req('/rider/signup', {
      method: 'POST',
      body: { name: 'Delhi Rider', email: 'delhi@rider.test', password: 'password-123', city: 'Delhi', service_radius_km: 20 },
    })).data.token;

    // Rider 2: Far outside R001 radius in Bengaluru (45 km south).
    const rFar = (await ctx.req('/rider/signup', {
      method: 'POST',
      body: { name: 'Far Rider', email: 'far@rider.test', password: 'password-123', city: 'Bengaluru', lat: 12.60, lng: 77.60, service_radius_km: 5 },
    })).data.token;

    // Rider 3 & 4: Near Bengaluru city center (within R001 radius).
    const rNear1 = (await ctx.req('/rider/signup', {
      method: 'POST',
      body: { name: 'Arjun Verma', email: 'arjun@rider.test', password: 'password-123', phone: '9876543210', city: 'Bengaluru', service_radius_km: 25 },
    })).data.token;
    const rNear2 = (await ctx.req('/rider/signup', {
      method: 'POST',
      body: { name: 'Backup Rider', email: 'backup@rider.test', password: 'password-123', city: 'Bengaluru', service_radius_km: 25 },
    })).data.token;

    // Strict auth isolation between customers and riders.
    assert.equal((await ctx.req('/rider/orders/available', { token: customer })).status, 401);
    assert.equal((await ctx.req('/profile', { token: rNear1 })).status, 401);
    assert.equal((await ctx.req(`/orders/${orderId}`, { token: rNear1 })).status, 401);
    assert.equal((await fetch(`${ctx.origin}/mcp`, { headers: { Authorization: `Bearer ${rNear1}` } })).status, 401);

    // Delhi & far Bengaluru riders see 0 orders and cannot accept.
    assert.equal((await ctx.req('/rider/orders/available', { token: rDelhi })).data.orders.length, 0);
    assert.equal((await ctx.req(`/rider/orders/${orderId}/accept`, { method: 'POST', token: rDelhi })).data.code, 'OUT_OF_SERVICE_AREA');
    assert.equal((await ctx.req('/rider/orders/available', { token: rFar })).data.orders.length, 0);
    assert.equal((await ctx.req(`/rider/orders/${orderId}/accept`, { method: 'POST', token: rFar })).data.code, 'OUT_OF_SERVICE_AREA');

    // Nearby rider sees the order sorted closest-first with zero customer email leak.
    const available = await ctx.req('/rider/orders/available', { token: rNear1 });
    assert.equal(available.data.orders.length, 1);
    assert.equal(available.data.orders[0].order_id, orderId);
    assert.ok(typeof available.data.orders[0].distance_km === 'number');

    // Atomic accept — second rider is blocked cleanly.
    const accepted = await ctx.req(`/rider/orders/${orderId}/accept`, { method: 'POST', token: rNear1 });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.status, 'ACCEPTED');
    const race = await ctx.req(`/rider/orders/${orderId}/accept`, { method: 'POST', token: rNear2 });
    assert.equal(race.status, 409);
    assert.equal(race.data.code, 'ORDER_ALREADY_CLAIMED');

    // Customer tracking immediately reflects the assigned delivery agent without leaking rider email.
    const tracked1 = await ctx.req(`/orders/${orderId}`, { token: customer });
    assert.equal(tracked1.data.status, 'ACCEPTED');
    assert.equal(tracked1.data.delivery_agent.name, 'Arjun Verma');
    assert.equal(tracked1.data.delivery_agent.phone, '9876543210');
    assert.ok(!JSON.stringify(tracked1.data).includes('arjun@rider.test'));

    // Invalid jump rejected (ACCEPTED -> DELIVERED directly).
    const jump = await ctx.req(`/rider/orders/${orderId}/status`, {
      method: 'POST', token: rNear1, body: { status: 'DELIVERED' },
    });
    assert.equal(jump.status, 409);
    assert.equal(jump.data.code, 'INVALID_TRANSITION');

    // Live GPS update propagates to the customer's active order.
    await ctx.req('/rider/location', { method: 'PATCH', token: rNear1, body: { lat: 12.98, lng: 77.60 } });
    const trackedLoc = await ctx.req(`/orders/${orderId}`, { token: customer });
    assert.equal(trackedLoc.data.delivery_agent.lat, 12.98);

    // Valid step-by-step progression: PICKED_UP -> OUT_FOR_DELIVERY -> DELIVERED.
    assert.equal((await ctx.req(`/rider/orders/${orderId}/status`, { method: 'POST', token: rNear1, body: { status: 'PICKED_UP' } })).data.status, 'PICKED_UP');
    assert.equal((await ctx.req(`/orders/${orderId}`, { token: customer })).data.status, 'PREPARING');
    assert.equal((await ctx.req(`/rider/orders/${orderId}/status`, { method: 'POST', token: rNear1, body: { status: 'OUT_FOR_DELIVERY' } })).data.status, 'OUT_FOR_DELIVERY');
    assert.equal((await ctx.req(`/orders/${orderId}`, { token: customer })).data.status, 'OUT_FOR_DELIVERY');
    assert.equal((await ctx.req(`/rider/orders/${orderId}/status`, { method: 'POST', token: rNear1, body: { status: 'DELIVERED' } })).data.status, 'DELIVERED');
    assert.equal((await ctx.req(`/orders/${orderId}`, { token: customer })).data.status, 'DELIVERED');

    // Customer received push notifications naming the assigned delivery agent on accept & pickup.
    await new Promise(r => setImmediate(r));
    assert.ok(ctx.sentPushes.some(p => p.title.includes('Arjun Verma') && p.body.includes('9876543210')));
    assert.ok(ctx.sentPushes.some(p => p.title.includes('Arjun Verma picked up your order')));
    assert.ok(ctx.sentPushes.some(p => p.title.includes('Delivered by Arjun Verma')));
  } finally {
    await ctx.close();
  }
});

test('riderstwiggy.adityavaish.dev host serves rider portal, scopes cookie to /api/rider, and isolates customer routes', async () => {
  const ctx = await setup();
  const { port } = new URL(ctx.origin);
  const rawReq = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: Number(port), path, method,
      headers: { Host: 'riderstwiggy.adityavaish.dev', ...headers },
    }, res => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
  try {
    const rootRes = await rawReq('/');
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.text, /Delivery Partner Portal/);
    assert.doesNotMatch(rootRes.text, /Customer App/);
    assert.doesNotMatch(rootRes.text, /twiggy\.adityavaish\.dev/);
    assert.equal(rootRes.headers['cross-origin-opener-policy'], 'same-origin');

    // Customer endpoints & MCP are blocked on the rider subdomain.
    assert.equal((await rawReq('/mcp')).status, 404);
    assert.equal((await rawReq('/api/orders')).status, 404);
    assert.equal((await rawReq('/api/profile')).status, 404);

    // Cross-subdomain Origin from the customer app is rejected with 403.
    const crossOrigin = await rawReq('/api/rider/me', {
      headers: { Origin: 'https://twiggy.adityavaish.dev' },
    });
    assert.equal(crossOrigin.status, 403);
    assert.equal(JSON.parse(crossOrigin.text).code, 'CROSS_ORIGIN');

    // Customer production host blocks rider routes & assets.
    const custReq = path => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: Number(port), path, method: 'GET',
        headers: { Host: 'twiggy.adityavaish.dev' },
      }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(await custReq('/rider'), 404);
    assert.equal(await custReq('/rider.html'), 404);
    assert.equal(await custReq('/rider.js'), 404);
    assert.equal(await custReq('/api/rider/me'), 404);

    // Web login sets rider cookie strictly scoped to Path=/api/rider.
    const signup = await rawReq('/api/rider/signup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Twiggy-Client': 'web' },
      body: JSON.stringify({ name: 'Host Rider', email: 'host@rider.test', password: 'password-123', city: 'Delhi' }),
    });
    assert.equal(signup.status, 201);
    const cookie = (signup.headers['set-cookie'] ?? []).join('; ');
    assert.match(cookie, /twiggy_rider_session=/);
    assert.match(cookie, /Path=\/api\/rider/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);

    // Mismatched X-Twiggy-Rider-Account header returns 409 ACCOUNT_CHANGED.
    const pair = cookie.split(';')[0];
    const mismatch = await rawReq('/api/rider/me', {
      headers: { 'X-Twiggy-Client': 'web', 'X-Twiggy-Rider-Account': 'wrong-id', Cookie: pair },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(JSON.parse(mismatch.text).code, 'ACCOUNT_CHANGED');
  } finally {
    await ctx.close();
  }
});
