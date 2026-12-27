import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createOpenAICompatibleModel } from '../src/llm.js';
import { openStore } from '../src/store.js';

async function makeServer(t, options = {}) {
  let time = options.startTime ?? Date.now();
  const now = () => time;
  const store = openStore(':memory:', { now });
  const server = createApp(store, { now, enableEval: true, ...options }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    store.close();
  });
  const api = async (path, { method = 'GET', token, headers = {}, body } = {}) => {
    const res = await fetch(`${base}/api${path}`, {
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
  return {
    base, store, api,
    advance: ms => { time += ms; },
    signup: async (email, password = 'strong-password-123', profile) => {
      const r = await api('/auth/signup', { method: 'POST', body: { email, password, ...(profile && { profile }) } });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      return r.data.token;
    },
    evalToken: async (profile = { city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 800 }) => {
      const r = await api('/eval/token', { method: 'POST', body: profile });
      assert.equal(r.status, 200);
      return r.data.token;
    },
  };
}

test('share chat snapshots are immutable, replaceable, revocable, expiring, and public read-only', async t => {
  const srv = await makeServer(t);
  const host = await srv.evalToken();
  const { data: convo } = await srv.api('/genie/conversations', { method: 'POST', token: host });

  // Empty chat cannot be shared.
  const empty = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host });
  assert.equal(empty.status, 409);
  assert.equal(empty.data.code, 'EMPTY_CHAT');

  // Seed one saved turn.
  const turn1 = srv.store.beginTurn(srv.store.authenticate((await import('node:crypto')).createHash('sha256').update(host).digest('hex')), convo.id, 'First message');
  srv.store.finishTurn(convo.id, turn1.turnId, 'First reply', {});

  const first = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host });
  assert.equal(first.status, 200);
  assert.match(first.data.key, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(first.data.expires_at);

  // Add a second private turn AFTER sharing; old snapshot must NOT include it.
  const owner = srv.store.authenticate((await import('node:crypto')).createHash('sha256').update(host).digest('hex'));
  const turn2 = srv.store.beginTurn(owner, convo.id, 'Private follow-up');
  srv.store.finishTurn(convo.id, turn2.turnId, 'Private answer', {});

  const read1 = await srv.api('/shared', { headers: { 'X-Twiggy-Share': first.data.key } });
  assert.equal(read1.status, 200);
  assert.equal(read1.data.turns.length, 1);
  assert.equal(read1.data.turns[0].message, 'First message');
  assert.ok(read1.data.created_at && read1.data.expires_at);

  // Creating a new link replaces the old one immediately.
  const second = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host });
  assert.equal((await srv.api('/shared', { headers: { 'X-Twiggy-Share': first.data.key } })).status, 404);
  const read2 = await srv.api('/shared', { headers: { 'X-Twiggy-Share': second.data.key } });
  assert.equal(read2.status, 200);
  assert.equal(read2.data.turns.length, 2);

  // Revoke works cleanly.
  const third = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host });
  assert.equal((await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'DELETE', token: host })).status, 204);
  assert.equal((await srv.api('/shared', { headers: { 'X-Twiggy-Share': third.data.key } })).status, 404);

  // Expiry invalidates the link.
  const fourth = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host });
  srv.advance(24 * 60 * 60_000 + 1);
  assert.equal((await srv.api('/shared', { headers: { 'X-Twiggy-Share': fourth.data.key } })).status, 404);
});

test('group order shares sanitized cart summary, logs friend additions in chat, preserves added_by, and closes on checkout', async t => {
  const srv = await makeServer(t);
  const host = await srv.signup('host@example.com', 'password-123', {
    city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1500,
    address: { label: 'Secret Home 42', lat: 12.9716, lng: 77.5946 },
  });
  const guest = await srv.signup('rahul@example.com', 'password-123', {
    city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500,
    address: { label: 'Guest Addr', lat: 12.9716, lng: 77.5946 },
  });
  const outsiderCity = await srv.evalToken({ city: 'Mumbai', diet: 'veg', allergens: [], budget: 500 });

  await srv.api('/cart/items', { method: 'POST', token: host, body: { dish_id: 'D0001', quantity: 1, max_total: 1200 } });
  const preview = await srv.api('/orders/preview', { method: 'POST', token: host });
  const invite = await srv.api('/cart/group', { method: 'POST', token: host });
  assert.equal(invite.status, 200);
  assert.ok(invite.data.expires_at);

  // Cross-city guest is rejected.
  const wrongCity = await srv.api('/group', { token: outsiderCity, headers: { 'X-Twiggy-Group': invite.data.key } });
  assert.equal(wrongCity.status, 409);
  assert.equal(wrongCity.data.code, 'GROUP_CITY');

  // Guest sees sanitized summary (no host email/address!).
  const menu = await srv.api('/group', { token: guest, headers: { 'X-Twiggy-Group': invite.data.key } });
  assert.equal(menu.status, 200);
  assert.equal(menu.data.city, 'Bengaluru');
  assert.equal(menu.data.current_items.length, 1);
  assert.ok(menu.data.expires_at);
  assert.ok(!JSON.stringify(menu.data).includes('host@example.com'));
  assert.ok(!JSON.stringify(menu.data).includes('Secret Home 42'));

  // Guest adds 2 × D0005 with a note.
  const added = await srv.api('/group/items', {
    method: 'POST', token: guest, headers: { 'X-Twiggy-Group': invite.data.key },
    body: { dish_id: 'D0005', quantity: 2, note: 'less spicy' },
  });
  assert.equal(added.status, 200);

  // Host's previous confirmation is invalidated; host cart credits `rahul` and keeps note.
  assert.equal((await srv.api('/orders', { method: 'POST', token: host, body: { confirmation_id: preview.data.confirmation_id } })).status, 409);
  const hostCart = await srv.api('/cart', { token: host });
  const friendItem = hostCart.data.items.find(i => i.id === 'D0005');
  assert.equal(friendItem.added_by, 'rahul');
  assert.equal(friendItem.note, 'less spicy');

  // Host updating quantity MUST preserve original contributor `rahul`.
  const edited = await srv.api('/cart/items', { method: 'PUT', token: host, body: { dish_id: 'D0005', quantity: 1 } });
  assert.equal(edited.data.items.find(i => i.id === 'D0005').added_by, 'rahul');

  // Friend addition was automatically logged into host's conversation transcript.
  const convos = await srv.api('/genie/conversations', { token: host });
  assert.ok(convos.data.length >= 1);
  const transcript = await srv.api(`/genie/conversations/${convos.data[0].id}`, { token: host });
  assert.match(transcript.data.turns[0].message, /\[Group · rahul\] Added 2 × .*less spicy/);

  // Checkout closes the group invite automatically.
  const freshPreview = await srv.api('/orders/preview', { method: 'POST', token: host });
  const orderRes = await srv.api('/orders', { method: 'POST', token: host, body: { confirmation_id: freshPreview.data.confirmation_id } });
  assert.equal(orderRes.status, 201);
  assert.equal((await srv.api('/group', { token: guest, headers: { 'X-Twiggy-Group': invite.data.key } })).status, 404);
});

test('MCP clear_cart, get_profile/update_profile, and next_step error hints work end-to-end', async t => {
  const srv = await makeServer(t);
  const token = await srv.signup('fresh@example.com');
  const client = new Client({ name: 'coverage-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${srv.base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));

  // Fresh email+password account starts with preferences_set: false.
  const before = (await client.callTool({ name: 'get_profile', arguments: {} })).structuredContent;
  assert.equal(before.preferences_set, false);

  // update_profile sets preferences_set: true and clears cart on city change.
  await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001' } });
  const preview = (await client.callTool({ name: 'preview_order', arguments: {} })).structuredContent;
  assert.ok(preview.confirmation_id);

  // Find an open Bengaluru restaurant different from R001 to trigger RESTAURANT_MISMATCH.
  const openRests = (await client.callTool({ name: 'search_restaurants', arguments: {} })).structuredContent.restaurants;
  const otherRest = openRests.find(r => r.id !== 'R001');
  const otherDish = (await client.callTool({ name: 'get_menu', arguments: { restaurant_id: otherRest.id } })).structuredContent.dishes[0];
  const mismatch = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: otherDish.id } });
  assert.equal(mismatch.isError, true);
  const mismatchErr = JSON.parse(mismatch.content[0].text);
  assert.equal(mismatchErr.code, 'RESTAURANT_MISMATCH');
  assert.match(mismatchErr.next_step, /clear_cart/);

  // clear_cart empties cart and invalidates confirmation_id.
  const cleared = (await client.callTool({ name: 'clear_cart', arguments: {} })).structuredContent;
  assert.equal(cleared.items.length, 0);
  const stalePlace = await client.callTool({ name: 'place_order', arguments: { confirmation_id: preview.confirmation_id } });
  assert.equal(stalePlace.isError, true);
  assert.equal(JSON.parse(stalePlace.content[0].text).code, 'INVALID_CONFIRMATION');

  // Unlabelled allergen fails closed after update_profile.
  const updated = (await client.callTool({ name: 'update_profile', arguments: { allergens: ['mustard_seed'] } })).structuredContent;
  assert.equal(updated.preferences_set, true);
  const blocked = await client.callTool({ name: 'add_to_cart', arguments: { dish_id: 'D0001' } });
  assert.equal(blocked.isError, true);
  assert.equal(JSON.parse(blocked.content[0].text).code, 'UNVERIFIED_ALLERGEN');
});

test('invoice escapes untrusted HTML and is restricted to order owner', async t => {
  const srv = await makeServer(t);
  const owner = await srv.signup('xss@example.com', 'password-123', {
    city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500,
    address: { label: '<script>alert(1)</script>', lat: 12.9716, lng: 77.5946 },
  });
  const other = await srv.evalToken();
  await srv.api('/cart/items', { method: 'POST', token: owner, body: { dish_id: 'D0001' } });
  const preview = await srv.api('/orders/preview', { method: 'POST', token: owner });
  const placed = await srv.api('/orders', { method: 'POST', token: owner, body: { confirmation_id: preview.data.confirmation_id } });
  const orderId = placed.data.order.id;

  const inv = await srv.api(`/orders/${orderId}/invoice`, { token: owner });
  assert.equal(inv.status, 200);
  assert.ok(!inv.data.includes('<script>alert(1)</script>'));
  assert.ok(inv.data.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.equal((await srv.api(`/orders/${orderId}/invoice`, { token: other })).status, 404);

  // Plain <a target="_blank"> navigation sends the cookie without X-Twiggy-Client header.
  const tabNav = await fetch(`${srv.base}/api/orders/${orderId}/invoice`, {
    headers: { Cookie: `twiggy_session=${owner}`, 'Sec-Fetch-Site': 'same-origin' },
  });
  assert.equal(tabNav.status, 200);
  assert.match(await tabNav.text(), /Order Receipt/);
  const crossSite = await fetch(`${srv.base}/api/orders/${orderId}/invoice`, {
    headers: { Cookie: `twiggy_session=${owner}`, 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);
});

test('Google OAuth callback bypasses cross-origin guard while rejecting bad CSRF state', async t => {
  const prevId = process.env.GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  try {
    const srv = await makeServer(t);
    const res = await fetch(`${srv.base}/api/auth/google/callback?code=fake&state=wrong`, {
      redirect: 'manual',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
    });
    assert.equal(res.status, 302);
    assert.match(res.headers.get('location'), /auth_error=google_state/);
  } finally {
    if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID; else process.env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET; else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});

test('OpenAI-compatible LLM adapter handles markdown code-fenced JSON and missing args', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [{ message: { content: '```json\n{"action":"view_cart"}\n```' } }],
    }),
  });
  try {
    const model = createOpenAICompatibleModel({ name: 'Mock', endpoint: 'https://example.test/v1', apiKey: 'k', model: 'm' });
    const tools = [{ function: { name: 'view_cart', description: 'View cart', parameters: { type: 'object', properties: {} } } }];
    const result = await model([{ role: 'user', content: 'cart' }], tools, () => {}, AbortSignal.timeout(2000));
    assert.equal(result.tool_calls[0].function.name, 'view_cart');
    assert.deepEqual(result.tool_calls[0].function.arguments, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('collaborative shared chat lets friends message and add eligible dishes without signing up', async t => {
  const srv = await makeServer(t);
  const host = await srv.signup('owner@example.com', 'password-123', {
    city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 1500,
    address: { label: 'Private Villa 9', lat: 12.9716, lng: 77.5946 },
  });
  const { data: convo } = await srv.api('/genie/conversations', { method: 'POST', token: host });
  const ownerHash = (await import('node:crypto')).createHash('sha256').update(host).digest('hex');
  const turn = srv.store.beginTurn(srv.store.authenticate(ownerHash), convo.id, 'Let us order together');
  srv.store.finishTurn(convo.id, turn.turnId, 'Sure, share this chat with friends.', {});

  // Read-only link rejects guest writes.
  const ro = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host, body: { allow_group: false } });
  const roPost = await srv.api('/shared/messages', {
    method: 'POST', headers: { 'X-Twiggy-Share': ro.data.key },
    body: { name: 'Rahul', message: 'Hi!' },
  });
  assert.equal(roPost.status, 403);
  assert.equal(roPost.data.code, 'SHARE_READ_ONLY');

  // Seed host cart so the collaborative menu is active.
  await srv.api('/cart/items', { method: 'POST', token: host, body: { dish_id: 'D0001', quantity: 1 } });

  // Collaborative link works with ZERO auth token.
  const collab = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host, body: { allow_group: true } });
  assert.equal(collab.status, 200);
  assert.equal(collab.data.allow_group, true);

  const view = await srv.api('/shared', { headers: { 'X-Twiggy-Share': collab.data.key } });
  assert.equal(view.status, 200);
  assert.equal(view.data.allow_group, true);
  assert.ok(view.data.group?.dishes.length > 0);
  assert.ok(!JSON.stringify(view.data).includes('owner@example.com'));
  assert.ok(!JSON.stringify(view.data).includes('Private Villa 9'));

  // Interactive API docs & OpenAPI 3.1 JSON load publicly.
  const docsPage = await fetch(`${srv.base}/api-docs`);
  assert.equal(docsPage.status, 200);
  assert.match(await docsPage.text(), /API &amp; MCP Explorer/);
  const specRes = await fetch(`${srv.base}/api/openapi.json`);
  assert.equal(specRes.status, 200);
  const spec = await specRes.json();
  assert.equal(spec.openapi, '3.1.0');
  assert.ok(spec.paths['/mcp']);
  assert.ok(spec.paths['/api/cart/fulfillment']);

  // Friend posts a note in the shared chat without logging in.
  const msg = await srv.api('/shared/messages', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Rahul', message: 'Add something spicy too!' },
  });
  assert.equal(msg.status, 201);
  assert.equal(msg.data.guest_messages.length, 1);

  // Allergen-conflicting dish is still blocked server-side.
  const unsafe = await srv.api('/shared/items', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Rahul', dish_id: 'D0010', quantity: 1 },
  });
  assert.equal(unsafe.status, 409);

  // Eligible dish lands straight in host cart with added_by & note, and logs in host chat.
  const dishId = view.data.group.dishes.find(d => d.id !== 'D0001').id;
  const added = await srv.api('/shared/items', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Rahul', dish_id: dishId, quantity: 2, note: 'extra chutney' },
  });
  assert.equal(added.status, 201);
  assert.equal(added.data.guest_messages.length, 2);

  const hostCart = await srv.api('/cart', { token: host });
  const friendItem = hostCart.data.items.find(i => i.id === dishId);
  assert.equal(friendItem.quantity, 2);
  assert.equal(friendItem.added_by, 'Rahul');
  assert.equal(friendItem.note, 'extra chutney');

  const hostTranscript = await srv.api(`/genie/conversations/${convo.id}`, { token: host });
  assert.ok(hostTranscript.data.turns.some(t => t.message.includes('[Friend · Rahul] Add something spicy too!')));
  assert.ok(hostTranscript.data.turns.some(t => t.message.includes('[Group · Rahul] Added 2 ×')));

  // Revoking closes access cleanly.
  assert.equal((await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'DELETE', token: host })).status, 204);
  assert.equal((await srv.api('/shared', { headers: { 'X-Twiggy-Share': collab.data.key } })).status, 404);
});

test('shared chat ignores solo default budget so friends can add items when no explicit cart cap is set', async t => {
  const srv = await makeServer(t);
  const host = await srv.signup('group-solo@example.com', 'password-123', {
    city: 'Bengaluru', diet: 'veg', allergens: ['peanut'], budget: 500,
    address: { label: 'Center', lat: 12.9716, lng: 77.5946 },
  });
  const { data: convo } = await srv.api('/genie/conversations', { method: 'POST', token: host });
  const ownerHash = (await import('node:crypto')).createHash('sha256').update(host).digest('hex');
  const turn = srv.store.beginTurn(srv.store.authenticate(ownerHash), convo.id, 'Group lunch');
  srv.store.finishTurn(convo.id, turn.turnId, 'Share to order together.', {});

  await srv.api('/cart/items', { method: 'POST', token: host, body: { dish_id: 'D0001', quantity: 1 } });
  const collab = await srv.api(`/genie/conversations/${convo.id}/share`, { method: 'POST', token: host, body: { allow_group: true } });
  const view = await srv.api('/shared', { headers: { 'X-Twiggy-Share': collab.data.key } });
  assert.equal(view.status, 200);
  assert.equal(view.data.group.max_total, null);
  assert.ok(view.data.group.dishes.length > 0);

  const guestDish = view.data.group.dishes.find(d => d.id !== 'D0001');
  const added = await srv.api('/shared/items', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Aman', dish_id: guestDish.id, quantity: 1 },
  });
  assert.equal(added.status, 201);
  const cart = await srv.api('/cart', { token: host });
  assert.equal(cart.data.max_total, null);
  assert.ok(cart.data.total > 500);

  // Guest chat commands work safely: "add <qty> <dish>", "cart", and host-only block.
  const cmdAdd = await srv.api('/shared/messages', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Neha', message: `add 1 ${view.data.group.dishes[0].name}` },
  });
  assert.equal(cmdAdd.status, 201);
  assert.ok(cmdAdd.data.guest_messages.some(m => m.kind === 'cart' && m.name === 'Neha'));

  const cmdCart = await srv.api('/shared/messages', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Neha', message: 'cart' },
  });
  assert.ok(cmdCart.data.guest_messages.some(m => m.kind === 'bot' && /Shared cart/.test(m.message)));

  const cmdCheckout = await srv.api('/shared/messages', {
    method: 'POST', headers: { 'X-Twiggy-Share': collab.data.key },
    body: { name: 'Neha', message: 'place order' },
  });
  assert.ok(cmdCheckout.data.guest_messages.some(m => m.kind === 'bot' && /Only the host/.test(m.message)));
});
