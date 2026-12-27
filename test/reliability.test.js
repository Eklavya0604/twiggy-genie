import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { updateLimits } from '../src/genie-limits.js';
import { openStore } from '../src/store.js';

async function setup() {
  const store = openStore(':memory:');
  const server = createApp(store, { enableEval: true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const req = async (path, { method = 'GET', token, body, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(body && { 'Content-Type': 'application/json' }),
        ...(token && { Authorization: `Bearer ${token}` }),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    const data = res.status === 204 ? null : await res.json();
    return { status: res.status, data };
  };
  const { data: { token } } = await req('/eval/token', {
    method: 'POST',
    body: { city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 },
  });
  return { store, server, req, token, close: () => new Promise(r => server.close(() => { store.close(); r(); })) };
}

test('cart optimistic locking rejects stale expected_version with 409', async () => {
  const ctx = await setup();
  try {
    const first = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1, expected_version: 1 } });
    assert.equal(first.status, 200);
    const v1 = first.data.version;
    assert.ok(v1 >= 1);

    const second = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1, expected_version: v1 } });
    assert.equal(second.status, 200);
    assert.equal(second.data.version, v1 + 1);

    const stale = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1, expected_version: v1 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'CART_VERSION_CONFLICT');
  } finally {
    await ctx.close();
  }
});

test('order placement with idempotency_key returns the same single order on replay', async () => {
  const ctx = await setup();
  try {
    await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    const preview = await ctx.req('/orders/preview', { method: 'POST', token: ctx.token });
    assert.equal(preview.status, 200);

    const body = { confirmation_id: preview.data.confirmation_id, idempotency_key: 'double-tap-key-1' };
    const placed1 = await ctx.req('/orders', { method: 'POST', token: ctx.token, body });
    assert.equal(placed1.status, 201);
    assert.equal(placed1.data.status, 'PLACED');

    const placed2 = await ctx.req('/orders', { method: 'POST', token: ctx.token, body });
    assert.equal(placed2.status, 201);
    assert.equal(placed2.data.order.id, placed1.data.order.id);

    const list = await ctx.req('/orders', { token: ctx.token });
    assert.equal(list.data.orders.length, 1);
  } finally {
    await ctx.close();
  }
});

test('PUT /api/profile persists saved_addresses cleanly and rejects unknown id key', async () => {
  const ctx = await setup();
  try {
    const { data: current } = await ctx.req('/profile', { token: ctx.token });
    const payload = {
      city: current.city,
      diet: current.diet,
      allergens: current.allergens,
      budget: current.budget,
      address: current.address,
      saved_addresses: [{ label: 'Friend - Rahul', recipient: 'Rahul', phone: '9999999999', address: 'Indiranagar, Bengaluru' }],
    };
    const ok = await ctx.req('/profile', { method: 'PUT', token: ctx.token, body: payload });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.saved_addresses.length, 1);

    const bad = await ctx.req('/profile', { method: 'PUT', token: ctx.token, body: { ...current, saved_addresses: [] } });
    assert.equal(bad.status, 400);
  } finally {
    await ctx.close();
  }
});

test('DELETE /api/cart clears items and cart items preserve note and added_by', async () => {
  const ctx = await setup();
  try {
    const added = await ctx.req('/cart/items', {
      method: 'POST', token: ctx.token,
      body: { dish_id: 'D0001', quantity: 1, note: 'less oil' },
    });
    assert.equal(added.status, 200);
    assert.equal(added.data.items[0].note, 'less oil');
    assert.equal(added.data.items[0].added_by, 'You');

    const cleared = await ctx.req('/cart', { method: 'DELETE', token: ctx.token });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.items.length, 0);
    assert.equal(cleared.data.total, 0);
  } finally {
    await ctx.close();
  }
});

test('Hinglish safety limits parse budget, spice, sweet reset, and allergen exclusions', () => {
  const spicy = updateLimits({}, 'bhai 300 ke andar kuch teekha, peanut mat dalna, shakahari');
  assert.equal(spicy.max_total, 300);
  assert.equal(spicy.min_spice, 4);
  assert.equal(spicy.diet, 'veg');
  assert.deepEqual(spicy.exclude_allergens, ['peanut']);

  const sweet = updateLimits(spicy, 'ab kuch meetha dikhao, 200 se kam');
  assert.equal(sweet.min_spice, undefined);
  assert.equal(sweet.max_total, 199);
  assert.equal(sweet.diet, 'veg');
  assert.deepEqual(sweet.exclude_allergens, ['peanut']);

  const lifted = updateLimits(sweet, 'above the Cart value');
  assert.equal(lifted.max_total, undefined);
  assert.equal(lifted.diet, 'veg');
  assert.deepEqual(lifted.exclude_allergens, ['peanut']);
});

test('clearing budget in Genie also clears persisted cart max_total and removes ₹remaining cap in follow-up search', async () => {
  const ctx = await setup();
  try {
    const first = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    const itemPrice = first.data.total;
    const capped = await ctx.req('/cart/items', {
      method: 'PUT', token: ctx.token,
      body: { dish_id: 'D0001', quantity: 1, max_total: itemPrice + 27 },
    });
    assert.equal(capped.status, 200);
    assert.equal(capped.data.max_total, itemPrice + 27);

    const chat = async message => {
      const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/api/genie/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.token}` },
        body: JSON.stringify({ message }),
      });
      assert.equal(res.status, 200);
      return await res.text();
    };

    const clearText = await chat('suggest something above cart value');
    assert.match(clearText, /cleared your budget limit/i);

    const afterClear = await ctx.req('/cart', { token: ctx.token });
    assert.equal(afterClear.data.max_total, null);

    const followUp = await chat('desserts');
    assert.doesNotMatch(followUp, /₹27 remaining/i);
    assert.doesNotMatch(followUp, /fits the ₹/i);
  } finally {
    await ctx.close();
  }
});

test('dedicated /profile page and PATCH /api/profile + /api/profile/addresses routes preserve saved addresses', async () => {
  const ctx = await setup();
  try {
    const page = await fetch(`http://127.0.0.1:${ctx.server.address().port}/profile`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /My Profile · Twiggy Genie/);

    const added = await ctx.req('/profile/addresses', {
      method: 'POST', token: ctx.token,
      body: { label: 'Office', address: 'MG Road, Bengaluru', recipient: 'Aditya', phone: '9876543210' },
    });
    assert.equal(added.status, 201);
    assert.equal(added.data.addresses.length, 1);

    const patched = await ctx.req('/profile', {
      method: 'PATCH', token: ctx.token,
      body: { city: 'Delhi', budget: 750 },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.data.city, 'Delhi');
    assert.equal(patched.data.budget, 750);
    assert.equal(patched.data.address.label, 'Delhi city center');
    assert.equal(patched.data.saved_addresses.length, 1);

    const list = await ctx.req('/profile/addresses', { token: ctx.token });
    assert.equal(list.data.addresses[0].label, 'Office');

    const setActive = await ctx.req('/profile', {
      method: 'PATCH', token: ctx.token,
      body: { address: { label: 'MG Road, Bengaluru', lat: patched.data.address.lat, lng: patched.data.address.lng } },
    });
    assert.equal(setActive.status, 200);

    const edited = await ctx.req('/profile/addresses/0', {
      method: 'PUT', token: ctx.token,
      body: { label: 'HQ', address: 'Connaught Place, Delhi', recipient: 'Arvind', phone: '9936677230' },
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.data.addresses[0].label, 'HQ');
    assert.equal(edited.data.addresses[0].recipient, 'Arvind');
    assert.equal(edited.data.addresses[0].phone, '9936677230');
    assert.equal(edited.data.addresses[0].address, 'Connaught Place, Delhi');
    assert.equal(edited.data.profile.address.label, 'Connaught Place, Delhi');

    const editMissing = await ctx.req('/profile/addresses/99', {
      method: 'PUT', token: ctx.token,
      body: { label: 'Ghost', address: 'Nowhere' },
    });
    assert.equal(editMissing.status, 404);

    const editBadIdx = await ctx.req('/profile/addresses/abc', {
      method: 'PUT', token: ctx.token,
      body: { label: 'Bad', address: 'Nowhere' },
    });
    assert.equal(editBadIdx.status, 400);

    const removed = await ctx.req('/profile/addresses/0', { method: 'DELETE', token: ctx.token });
    assert.equal(removed.status, 200);
    assert.equal(removed.data.addresses.length, 0);

    const missing = await ctx.req('/profile/addresses/0', { method: 'DELETE', token: ctx.token });
    assert.equal(missing.status, 404);
  } finally {
    await ctx.close();
  }
});

test('Any diet and null budget keep allergen, unverified allergen, and explicit cart budget guardrails active', async () => {
  const ctx = await setup();
  try {
    const updated = await ctx.req('/profile', {
      method: 'PATCH', token: ctx.token,
      body: { diet: 'any', budget: null, allergens: ['sesame'] },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.diet, 'any');
    assert.equal(updated.data.budget, null);

    // Unlabelled allergen still fails closed even with diet='any' and budget=null.
    const unverified = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    assert.equal(unverified.status, 409);
    assert.equal(unverified.data.code, 'UNVERIFIED_ALLERGEN');

    // Clear allergens, keep diet='any' & budget=null -> explicit max_total on add_to_cart still enforces hard cap.
    await ctx.req('/profile', { method: 'PATCH', token: ctx.token, body: { allergens: [] } });
    const over = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1, max_total: 1 } });
    assert.equal(over.status, 409);
    assert.equal(over.data.code, 'OVER_BUDGET');

    // Group order menu handles null host budget without turning remaining into 0.
    const added = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    assert.equal(added.status, 200);
    const invite = await ctx.req('/cart/group', { method: 'POST', token: ctx.token });
    const group = await ctx.req('/group', { token: ctx.token, headers: { 'X-Twiggy-Group': invite.data.key } });
    assert.equal(group.status, 200);
    assert.equal(group.data.max_total, null);
    assert.equal(group.data.remaining, null);
    assert.ok(group.data.dishes.length > 0);
  } finally {
    await ctx.close();
  }
});

test('cross-city stale coordinates snap back to active city center so ETAs stay realistic', async () => {
  const ctx = await setup();
  try {
    // Save Delhi city with Mumbai coordinates (simulates stale cross-city address).
    const updated = await ctx.req('/profile', {
      method: 'PUT', token: ctx.token,
      body: {
        city: 'Delhi', diet: 'any', allergens: [], budget: null,
        address: { label: 'Mumbai city center', lat: 19.0760, lng: 72.8777 },
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.city, 'Delhi');
    assert.equal(updated.data.address.label, 'Delhi city center');
    assert.equal(updated.data.address.lat, 28.6139);

    const search = await ctx.req('/restaurants/search', { method: 'POST', token: ctx.token, body: {} });
    assert.equal(search.status, 200);
    assert.ok(search.data.restaurants.length > 0);
    assert.ok(search.data.restaurants.every(r => r.city === 'Delhi'));
    assert.ok(search.data.restaurants.every(r => r.min_eta_minutes < 180));
  } finally {
    await ctx.close();
  }
});

test('Genie handles increase/set budget, proceed, and place the order without dead-end loops', async () => {
  const ctx = await setup();
  try {
    const added = await ctx.req('/cart/items', { method: 'POST', token: ctx.token, body: { dish_id: 'D0001', quantity: 1 } });
    assert.equal(added.status, 200);
    const total = added.data.total;

    const chat = async (message, reply_to) => {
      const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/api/genie/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ctx.token}` },
        body: JSON.stringify({ message, ...(reply_to && { reply_to }) }),
      });
      assert.equal(res.status, 200);
      return await res.text();
    };

    const capped = await chat('budget 200');
    assert.match(capped, /exceeds ₹200.*raise budget/i);
    assert.doesNotMatch(capped, /event: preview/);

    const raised = await chat('increase the Budget Accordingly then');
    assert.match(raised, /cleared your budget limit/i);
    assert.match(raised, /event: preview/);
    assert.equal((await ctx.req('/cart', { token: ctx.token })).data.max_total, null);

    const setCap = await chat(`set budget to ₹${total + 100}`);
    assert.match(setCap, /updated your budget limit/i);
    assert.match(setCap, /event: preview/);
    assert.equal((await ctx.req('/cart', { token: ctx.token })).data.max_total, total + 100);

    const proceed = await chat('proceed');
    assert.match(proceed, /event: preview/);
    assert.doesNotMatch(proceed, /event: order/);

    const placeNoPreview = await chat('place the order');
    assert.match(placeNoPreview, /event: preview/);
    assert.doesNotMatch(placeNoPreview, /event: order/);

    const etaCleared = updateLimits({ diet: 'veg', exclude_allergens: ['peanut'], max_eta: 20, min_spice: 4 }, 'ignore delivery time, any spice');
    assert.equal(etaCleared.max_eta, undefined);
    assert.equal(etaCleared.min_spice, undefined);
    assert.equal(etaCleared.diet, 'veg');
    assert.deepEqual(etaCleared.exclude_allergens, ['peanut']);
  } finally {
    await ctx.close();
  }
});
