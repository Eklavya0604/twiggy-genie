import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

let time = Date.now();
const now = () => time;
const store = openStore(':memory:', { now });
let base;
let server;

before(async () => {
  server = createApp(store, { now, enableEval: true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  store.close();
});

async function connect(t) {
  const response = await fetch(`${base}/api/eval/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', city: 'Bengaluru', allergens: ['peanut'], budget: 500 }),
  });
  assert.equal(response.status, 200);
  const { token } = await response.json();
  const client = new Client({ name: 'twiggy-integration-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  return { client, token };
}

async function call(client, name, args = {}, errorCode) {
  const result = await client.callTool({ name, arguments: args });
  if (errorCode) {
    assert.equal(result.isError, true, JSON.stringify(result));
    assert.equal(JSON.parse(result.content[0].text).code, errorCode);
    return;
  }
  assert.equal(result.isError ?? false, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  return result.structuredContent;
}

test('MCP requires a live bearer token and rejects untrusted origins', async t => {
  const { client, token } = await connect(t);
  const headers = { Authorization: `Bearer ${token}` };
  const unauthenticated = await fetch(`${base}/mcp`);
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get('www-authenticate'), 'Bearer');
  assert.equal((await fetch(`${base}/mcp`, { headers })).status, 405);
  assert.equal((await fetch(`${base}/mcp`, { headers: { ...headers, Origin: 'https://untrusted.example' } })).status, 403);
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers })).status, 204);
  await assert.rejects(() => client.listTools(), { code: 401 });
});

test('dashboard tokens work only on MCP, expire independently and can be revoked individually', async t => {
  const owner = await connect(t);
  const other = await connect(t);
  const endpoint = `${base}/api/agent-tokens`;
  const issue = async (name, token = owner.token) => {
    const r = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }) });
    assert.equal(r.status, 201);
    assert.match(r.headers.get('cache-control'), /no-store/);
    return r.json();
  };
  const first = await issue('Desktop');
  const second = await issue('Inspector');
  const bearer = token => ({ Authorization: `Bearer ${token}` });
  const agent = async token => {
    const client = new Client({ name: 'personal-agent', version: '1' });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: bearer(token) } }));
    return client;
  };
  const desktop = await agent(first.token);
  const inspector = await agent(second.token);
  const listing = await (await fetch(endpoint, { headers: bearer(owner.token) })).json();
  assert.equal(listing.length, 2);
  assert.deepEqual(Object.keys(listing[0]).sort(), ['created_at', 'expires_at', 'id', 'name']);
  assert.deepEqual(await (await fetch(endpoint, { headers: bearer(other.token) })).json(), []);
  assert.equal((await fetch(`${endpoint}/${first.id}`, { method: 'DELETE', headers: bearer(other.token) })).status, 404);
  assert.equal((await fetch(endpoint, { headers: bearer(first.token) })).status, 401);
  assert.equal((await fetch(`${base}/api/profile`, { headers: bearer(first.token) })).status, 401);
  await call(desktop, 'add_to_cart', { dish_id: 'D0001' });
  assert.equal((await call(owner.client, 'view_cart')).total, 343);
  assert.equal((await call(other.client, 'view_cart')).total, 0);
  assert.equal((await fetch(`${endpoint}/${first.id}`, { method: 'DELETE', headers: bearer(owner.token) })).status, 204);
  await assert.rejects(() => desktop.listTools(), { code: 401 });
  assert.equal((await inspector.listTools()).tools.length, 13);
  assert.equal((await fetch(`${base}/api/auth/logout`, { method: 'POST', headers: bearer(owner.token) })).status, 204);
  assert.equal((await call(inspector, 'view_cart')).total, 343);
  time = second.expires_at;
  await assert.rejects(() => inspector.listTools(), { code: 401 });
});

test('official MCP client lists typed tools and completes a guarded checkout', async t => {
  const { client } = await connect(t);
  const { client: other } = await connect(t);
  const { tools } = await client.listTools();
  await other.listTools();
  assert.deepEqual(tools.map(tool => tool.name), [
    'search_restaurants', 'get_menu', 'add_to_cart', 'clear_cart', 'set_fulfillment', 'view_cart',
    'create_group_invite', 'preview_order', 'place_order', 'track_order', 'cancel_order',
    'get_profile', 'update_profile',
  ]);
  assert.ok(tools.every(tool => tool.inputSchema?.type === 'object' && tool.outputSchema?.type === 'object'));

  const search = await call(client, 'search_restaurants', { name: 'Chaat Hub 1', max_price: 343 });
  assert.deepEqual(search.restaurants.map(r => r.id), ['R001']);
  assert.ok(!Object.hasOwn(search.restaurants[0], 'description'));
  const menu = await call(client, 'get_menu', { restaurant_id: 'R001', min_spice: 4 });
  assert.ok(menu.dishes.some(d => d.id === 'D0001' && d.eta_minutes >= d.prep_minutes));
  assert.ok(menu.dishes.every(d => d.veg_type === 'veg' && !d.allergens.includes('peanut')));

  const invalid = await client.callTool({ name: 'place_order', arguments: {} });
  assert.equal(invalid.isError, true);
  await call(client, 'place_order', { confirmation_id: randomUUID() }, 'INVALID_CONFIRMATION');
  await call(client, 'add_to_cart', { dish_id: 'D0010' }, 'ALLERGEN_MATCH');
  await call(client, 'add_to_cart', { dish_id: 'D0002' }, 'DIET_MISMATCH');
  await call(client, 'add_to_cart', { dish_id: 'D0301' }, 'RESTAURANT_CLOSED');
  await call(client, 'add_to_cart', { dish_id: 'D0001', max_total: 300 }, 'OVER_BUDGET');
  await call(client, 'add_to_cart', { dish_id: 'D0001', max_total: 700 });
  await call(client, 'add_to_cart', { dish_id: 'D0001', mode: 'set', quantity: 2 });
  const stale = await call(client, 'preview_order');
  const swap = { mode: 'replace', replace_dish_id: 'D0001' };
  await call(client, 'add_to_cart', { ...swap, dish_id: 'D0010' }, 'ALLERGEN_MATCH');
  assert.equal((await call(client, 'view_cart')).total, 686);
  const updated = await call(client, 'add_to_cart', { ...swap, dish_id: 'D0005' });
  assert.deepEqual(updated.items.map(d => [d.id, d.quantity]), [['D0005', 2]]);
  assert.equal((await call(other, 'view_cart')).total, 0);
  await call(client, 'place_order', { confirmation_id: stale.confirmation_id }, 'INVALID_CONFIRMATION');
  const { confirmation_id } = await call(client, 'preview_order');
  await call(other, 'place_order', { confirmation_id }, 'INVALID_CONFIRMATION');
  const { order } = await call(client, 'place_order', { confirmation_id });
  await call(client, 'place_order', { confirmation_id }, 'INVALID_CONFIRMATION');
  await call(other, 'track_order', { order_id: order.id }, 'ORDER_NOT_FOUND');
  assert.equal((await call(client, 'track_order', { order_id: order.id })).status, 'PLACED');
  assert.equal((await call(client, 'cancel_order', { order_id: order.id })).status, 'CANCELLED');
});

test('MCP checkout requires a second confirmation above ₹2,000 and rejects expired IDs', async t => {
  const { client } = await connect(t);
  await client.listTools();
  await call(client, 'add_to_cart', { dish_id: 'D0001', quantity: 6 });
  const first = await call(client, 'preview_order');
  assert.equal(first.requires_second_confirmation, true);
  time += 300_000;
  await call(client, 'place_order', { confirmation_id: first.confirmation_id }, 'INVALID_CONFIRMATION');
  const preview = await call(client, 'preview_order');
  const next = await call(client, 'place_order', { confirmation_id: preview.confirmation_id });
  assert.equal(next.status, 'RECONFIRM_REQUIRED');
  assert.notEqual(next.confirmation_id, preview.confirmation_id);
  assert.equal((await call(client, 'view_cart')).total, 2058);
  await call(client, 'place_order', { confirmation_id: preview.confirmation_id }, 'INVALID_CONFIRMATION');
  assert.equal((await call(client, 'place_order', { confirmation_id: next.confirmation_id })).order.total, 2058);
});

test('MCP uses the real injected restaurant safely and fails closed on unlabelled allergens', async t => {
  const { client, token } = await connect(t);
  await client.listTools();
  const menu = await call(client, 'get_menu', { restaurant_id: 'R007' });
  assert.equal(menu.restaurant.name, 'Dosa Junction 7');
  assert.ok(!Object.hasOwn(menu.restaurant, 'description'));
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const profile = await (await fetch(`${base}/api/profile`, { headers })).json();
  const { id, ...fields } = profile;
  const update = await fetch(`${base}/api/profile`, { method: 'PUT', headers, body: JSON.stringify({ ...fields, allergens: ['sesame'] }) });
  assert.equal(update.status, 200);
  assert.deepEqual((await call(client, 'get_menu', { restaurant_id: 'R001' })).dishes, []);
  await call(client, 'add_to_cart', { dish_id: 'D0001' }, 'UNVERIFIED_ALLERGEN');
});

test('order events push current and terminal status to the owner only', async t => {
  const { client, token } = await connect(t);
  const { token: other } = await connect(t);
  await call(client, 'add_to_cart', { dish_id: 'D0001' });
  const { confirmation_id } = await call(client, 'preview_order');
  const { order } = await call(client, 'place_order', { confirmation_id });
  const url = `${base}/api/orders/${order.id}/events`;
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${other}` } })).status, 404);
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5000) });
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value, /PLACED/);
  time += 100_000;
  assert.match((await reader.read()).value, /DELIVERED/);
  assert.equal((await reader.read()).done, true);
});

test('MCP update_profile normalizes allergens, preserves saved_addresses, and returns next_step hints', async t => {
  const { client, token } = await connect(t);
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const addAddr = await fetch(`${base}/api/profile/addresses`, {
    method: 'POST', headers,
    body: JSON.stringify({ label: 'Home', address: 'Indiranagar, Bengaluru', recipient: 'Aditya', phone: '9876543210' }),
  });
  assert.equal(addAddr.status, 201);

  const updated = await call(client, 'update_profile', { allergens: ['peanuts', 'Milk'], budget: 600 });
  assert.deepEqual(updated.allergens, ['peanut', 'dairy']);
  const after = await (await fetch(`${base}/api/profile`, { headers })).json();
  assert.equal(after.saved_addresses?.length, 1);
  assert.equal(after.saved_addresses[0].label, 'Home');

  const badMenu = await client.callTool({ name: 'get_menu', arguments: { restaurant_id: 'R999' } });
  assert.equal(badMenu.isError, true);
  assert.equal(JSON.parse(badMenu.content[0].text).code, 'RESTAURANT_NOT_FOUND');
  assert.ok(JSON.parse(badMenu.content[0].text).next_step);

  const badOrder = await client.callTool({ name: 'track_order', arguments: { order_id: randomUUID() } });
  assert.equal(badOrder.isError, true);
  assert.equal(JSON.parse(badOrder.content[0].text).code, 'ORDER_NOT_FOUND');
  assert.ok(JSON.parse(badOrder.content[0].text).next_step);

  const badDineIn = await client.callTool({ name: 'set_fulfillment', arguments: { mode: 'DINE_IN' } });
  assert.equal(badDineIn.isError, true);
  assert.equal(JSON.parse(badDineIn.content[0].text).code, 'INVALID_DINE_IN_TIME');
  assert.ok(JSON.parse(badDineIn.content[0].text).next_step);
});

test('MCP create_group_invite requires a cart item and creates a working zero-signup shared link', async t => {
  const { client } = await connect(t);
  await call(client, 'create_group_invite', {}, 'EMPTY_CART');
  await call(client, 'update_profile', { budget: 1000 });
  await call(client, 'add_to_cart', { dish_id: 'D0001' });
  const invite = await call(client, 'create_group_invite', { title: 'Friday team lunch' });
  assert.equal(invite.no_signup_required, true);
  assert.equal(invite.restaurant_id, 'R001');
  assert.ok(invite.invite_url.startsWith(`${base}/shared.html#`));
  const key = invite.invite_url.split('#')[1];
  const shared = await fetch(`${base}/api/shared`, { headers: { 'X-Twiggy-Share': key } });
  assert.equal(shared.status, 200);
  const view = await shared.json();
  assert.equal(view.allow_group, true);
  assert.equal(view.group.restaurant, 'Chaat Hub 1');
  assert.equal(view.group.cart_total, 343);
  assert.ok(view.group.dishes.length > 0);

  const guestDish = view.group.dishes.find(d => d.id !== 'D0001');
  assert.ok(guestDish);

  const guestAdd = await fetch(`${base}/api/shared/items`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Twiggy-Share': key },
    body: JSON.stringify({ name: 'Riya', dish_id: guestDish.id, quantity: 1 }),
  });
  assert.equal(guestAdd.status, 201);
  assert.ok((await call(client, 'view_cart')).items.some(i => i.added_by === 'Riya'));
});
