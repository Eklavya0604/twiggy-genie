import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

async function setup() {
  let clock = Date.UTC(2026, 11, 27, 10, 0, 0);
  const store = openStore(':memory:', { now: () => clock });
  const server = createApp(store, { now: () => clock, enableEval: true }).listen(0, '127.0.0.1');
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
  return { origin, store, now: () => clock, req, close: () => new Promise(r => server.close(() => { store.close(); r(); })) };
}

test('Dine-In pre-order sorts by rating/distance, validates exact arrival time, skips riders, works via Genie & MCP', async () => {
  const ctx = await setup();
  try {
    const { data: { token } } = await ctx.req('/eval/token', {
      method: 'POST',
      body: { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 1500 },
    });

    // Restaurant sorting by rating vs distance returns distance_km accurately.
    const byRating = await ctx.req('/restaurants/search', { method: 'POST', token, body: { sort_by: 'rating' } });
    assert.ok(byRating.data.restaurants.length >= 2);
    assert.ok(typeof byRating.data.restaurants[0].distance_km === 'number');
    assert.ok(byRating.data.restaurants[0].rating >= byRating.data.restaurants[1].rating);

    const byDist = await ctx.req('/restaurants/search', { method: 'POST', token, body: { sort_by: 'distance' } });
    assert.ok(byDist.data.restaurants[0].distance_km <= byDist.data.restaurants[1].distance_km);

    // Genie chat emits interactive dine_in_options event.
    const chatText = await (await fetch(`${ctx.origin}/api/genie/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'I want dine in sorted by rating' }),
    })).text();
    assert.match(chatText, /event: dine_in_options/);
    assert.match(chatText, /"sort_by":"rating"/);

    // Past time rejected cleanly.
    const past = await ctx.req('/cart/fulfillment', {
      method: 'PUT', token,
      body: { mode: 'DINE_IN', dine_in_at: new Date(ctx.now() + 2 * 60_000).toISOString(), party_size: 4 },
    });
    assert.equal(past.status, 409);
    assert.equal(past.data.code, 'INVALID_DINE_IN_TIME');

    // Valid Dine-In via MCP tool `set_fulfillment` + full checkout.
    const client = new Client({ name: 'dinein-test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${ctx.origin}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    try {
      await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 1 } });
      const arrivalIso = new Date(ctx.now() + 45 * 60_000).toISOString();
      const setRes = await client.callTool({
        name: 'set_fulfillment',
        arguments: { mode: 'DINE_IN', dine_in_at: arrivalIso, party_size: 4 },
      });
      assert.equal(setRes.isError, undefined);
      assert.equal(setRes.structuredContent.fulfillment_mode, 'DINE_IN');
      assert.equal(setRes.structuredContent.party_size, 4);

      const previewRes = await client.callTool({ name: 'preview_order', arguments: {} });
      // Dine-In ETA equals kitchen prep time only (no delivery travel time!).
      assert.equal(previewRes.structuredContent.eta_minutes, previewRes.structuredContent.items[0].prep_minutes);

      const placedRes = await client.callTool({
        name: 'place_order',
        arguments: { confirmation_id: previewRes.structuredContent.confirmation_id },
      });
      const orderId = placedRes.structuredContent.order.id;
      assert.equal(placedRes.structuredContent.order.fulfillment_mode, 'DINE_IN');

      // Invoice mentions Dine-In + party size.
      const inv = await ctx.req(`/orders/${orderId}/invoice`, { token });
      assert.match(inv.data, /Dine-In Pre-Order · Table for 4/);

      // Delivery riders do NOT receive or claim Dine-In orders!
      const rider = (await ctx.req('/rider/signup', {
        method: 'POST',
        body: { name: 'Rider', email: 'r@dinein.test', password: 'password-123', city: 'Bengaluru', service_radius_km: 30 },
      })).data.token;
      assert.equal((await ctx.req('/rider/orders/available', { token: rider })).data.orders.length, 0);
      const claim = await ctx.req(`/rider/orders/${orderId}/accept`, { method: 'POST', token: rider });
      assert.equal(claim.status, 409);
      assert.equal(claim.data.code, 'DINE_IN_ORDER');
    } finally {
      await client.close();
    }
  } finally {
    await ctx.close();
  }
});
