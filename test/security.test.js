import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

const profile = { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 };
const web = { 'X-Twiggy-Client': 'web' };

async function service(t, model) {
  const store = openStore(':memory:');
  const server = createApp(store, { model, enableEval: true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  return (path, headers = {}, body, method = body ? 'POST' : 'GET') =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body),
    });
}

async function account(request) {
  const response = await request('/api/eval/token', {}, profile);
  const { token } = await response.json();
  return { Authorization: `Bearer ${token}` };
}

test('web cookies are HttpOnly and restricted to browser API calls, never MCP', async t => {
  const request = await service(t);
  const session = await request('/api/eval/token', web, profile);
  assert.deepEqual(await session.json(), { signed_in: true });
  const cookie = session.headers.get('set-cookie');
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  assert.match(cookie, /Path=\/api/);
  assert.equal(session.headers.get('cache-control'), 'no-store');
  const headers = { ...web, Cookie: cookie.split(';')[0] };
  assert.equal((await request('/api/profile', headers)).status, 200);
  assert.equal((await request('/api/profile', { Cookie: headers.Cookie })).status, 401);
  assert.equal((await request('/api/profile', { ...headers, 'X-Twiggy-Account': 'another-account' })).status, 409);
  assert.equal((await request('/mcp', headers)).status, 401);
  assert.equal((await request('/api/auth/logout', headers, {})).status, 204);
  assert.equal((await request('/api/profile', headers)).status, 401);
});

test('a model cannot rewrite a hard cap or mutate the cart during a read-only question', async t => {
  let rounds = 0;
  const request = await service(t, async (_messages, tools) => {
    assert.ok(!tools.some(t => ['place_order', 'cancel_order', 'add_to_cart', 'preview_order'].includes(t.function.name)));
    if (++rounds > 1) return { role: 'assistant', content: '' };
    return { role: 'assistant', content: '', tool_calls: [
      { function: { name: 'get_menu', arguments: { restaurant_id: 'R001' } } },
      { function: { name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 2 } } },
      { function: { name: 'place_order', arguments: {} } },
    ] };
  });
  const headers = await account(request);
  await request('/api/cart/items', headers, { dish_id: 'D0001', max_total: 400 });
  assert.equal((await request('/api/cart/items', headers, { dish_id: 'D0001', max_total: 900 })).status, 409);
  const response = await request('/api/genie/chat', headers, { message: 'What else is on the menu?' });
  const events = await response.text();
  assert.match(events, /get_menu/);
  assert.doesNotMatch(events, /add_to_cart|place_order|event: error/);
  assert.equal((await (await request('/api/cart', headers)).json()).total, 343);
});

test('model requests without fresh menu evidence cannot write; credentials are rejected before persistence', async t => {
  let rounds = 0;
  const request = await service(t, async () => {
    if (++rounds > 1) return { role: 'assistant', content: '' };
    return { role: 'assistant', content: '', tool_calls: [
      { function: { name: 'add_to_cart', arguments: { dish_id: 'D0001' } } },
    ] };
  });
  const headers = await account(request);
  const { id } = await (await request('/api/genie/conversations', headers, {})).json();
  const rejected = await request('/api/genie/chat', headers, { message: headers.Authorization, conversation_id: id });
  assert.equal(rejected.status, 400);
  assert.ok(!(await rejected.text()).includes(headers.Authorization));
  const history = await (await request(`/api/genie/conversations/${id}`, headers)).json();
  assert.deepEqual(history.turns, []);
  assert.equal(rounds, 0);
  const result = await request('/api/genie/chat', headers, { message: 'Please order something' });
  assert.doesNotMatch(await result.text(), /event: cart|event: preview/);
  assert.equal(rounds, 2);
  assert.equal((await (await request('/api/cart', headers)).json()).total, 0);
});

test('logout during inference invalidates pending model work before it can call tools', async t => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const request = await service(t, async () => {
    started.resolve();
    await gate.promise;
    return { role: 'assistant', content: '', tool_calls: [
      { function: { name: 'get_menu', arguments: { restaurant_id: 'R001' } } },
    ] };
  });
  const headers = await account(request);
  const response = await request('/api/genie/chat', headers, { message: 'Please order something tasty' });
  await started.promise;
  try { assert.equal((await request('/api/auth/logout', headers, {})).status, 204); }
  finally { gate.resolve(); }
  const events = await response.text();
  assert.match(events, /Session or profile changed/);
  assert.doesNotMatch(events, /event: tool/);
});

test('token issuance is rate limited independently per account', async t => {
  const request = await service(t);
  const owner = await account(request);
  const other = await account(request);
  for (let i = 0; i < 6; i++) {
    assert.equal((await request('/api/agent-tokens', owner, { name: `Connection ${i}` })).status, 201);
  }
  assert.equal((await request('/api/agent-tokens', owner, { name: 'Extra' })).status, 429);
  assert.equal((await request('/api/agent-tokens', other, { name: 'Another account' })).status, 201);
});

test('even a real menu result cannot authorize an invented quantity', async t => {
  const request = await service(t, async () => ({
    role: 'assistant', content: '', tool_calls: [
      { function: { name: 'get_menu', arguments: { restaurant_id: 'R001' } } },
      { function: { name: 'add_to_cart', arguments: { dish_id: 'D0001', quantity: 30 } } },
    ],
  }));
  const headers = await account(request);
  const response = await request('/api/genie/chat', headers, { message: 'Please order a dosa within 30 minutes' });
  assert.match(await response.text(), /Which dish and quantity/);
  assert.equal((await (await request('/api/cart', headers)).json()).total, 0);
});
