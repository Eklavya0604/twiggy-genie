import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';

const evalProfile = { diet: 'veg', allergens: ['Peanuts'], city: 'Bengaluru', budget: 500 };
const address = { label: 'Test address', lat: 13.04221, lng: 77.61355 };
let time = Date.now();
const now = () => time;
const store = openStore(':memory:', { now });
let server;
let base;

before(async () => {
  server = createApp(store, { now, enableEval: true }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  store.close();
});

async function request(path, { token, groupKey, body, method = body ? 'POST' : 'GET', status = 200 } = {}) {
  const headers = {};
  if (groupKey) headers['X-Twiggy-Group'] = groupKey;
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}/api${path}`, { method, headers, body: JSON.stringify(body) });
  const result = response.status === 204 ? null : await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

async function tokenFor(profile = evalProfile) {
  return (await request('/eval/token', { body: profile })).token;
}

function add(token, dish_id, quantity = 1, status = 200, max_total) {
  return request('/cart/items', { token, body: { dish_id, quantity, max_total }, status });
}

test('signup, login, profile and logout use separate revocable sessions', async () => {
  const credentials = { email: 'test@example.com', password: 'test-password' };
  const signup = await request('/auth/signup', {
    body: { ...credentials, profile: { ...evalProfile, address } }, status: 201,
  });
  assert.deepEqual(signup.profile.allergens, ['peanut']);
  assert.equal((await request('/auth/login', { body: { ...credentials, password: 'bad-password' }, status: 401 })).code, 'INVALID_CREDENTIALS');
  const login = await request('/auth/login', { body: credentials });
  assert.notEqual(login.token, signup.token);
  assert.equal((await request('/profile', { token: login.token })).id, signup.profile.id);
  await request('/auth/logout', { token: login.token, method: 'POST', status: 204 });
  await request('/profile', { token: login.token, status: 401 });
  await request('/profile', { token: signup.token });
});

test('catalogue filters use distance and never expose descriptions or unsafe dishes', async () => {
  const token = await tokenFor();
  await request('/profile', { token, method: 'PUT', body: { ...evalProfile, address } });
  const query = { name: 'Chaat Hub 1', cuisine: 'South Indian', dish: 'Mysore Masala Dosa', max_price: 343, max_eta: 10, min_rating: 4.7, min_spice: 4 };
  const results = await request('/restaurants/search', { token, body: query });
  assert.deepEqual(results.restaurants.map(r => [r.id, r.min_eta_minutes]), [['R001', 10]]);
  assert.ok(results.restaurants.every(r => !Object.hasOwn(r, 'description')));
  assert.deepEqual((await request('/restaurants/search', { token, body: { ...query, max_eta: 9 } })).restaurants, []);
  assert.deepEqual((await request('/restaurants/search', { token, body: { name: 'Spice Junction 13' } })).restaurants, []);
  const menu = await request('/restaurants/R001/menu', { token });
  assert.ok(menu.dishes.some(dish => dish.id === 'D0001'));
  assert.ok(menu.dishes.every(dish => dish.veg_type === 'veg' && !dish.allergens.includes('peanut')));
  assert.ok(!Object.hasOwn(menu.restaurant, 'description'));
  assert.equal((await request('/restaurants/R001/menu', { token: await tokenFor() })).dishes
    .find(dish => dish.id === 'D0001').eta_minutes > 10, true);
});

test('direct cart writes enforce dietary, allergen, closed and explicit budget constraints', async () => {
  const token = await tokenFor();
  assert.equal((await add(token, 'D0002', 1, 409)).code, 'DIET_MISMATCH');
  assert.equal((await add(token, 'D0010', 1, 409)).code, 'ALLERGEN_MATCH');
  assert.equal((await add(token, 'D0301', 1, 409)).code, 'RESTAURANT_CLOSED');
  assert.equal((await add(token, 'D0001', 1, 409, 300)).code, 'OVER_BUDGET');
  await add(token, 'D0001', 1, 200, 400);
  assert.equal((await add(token, 'D0001', 1, 409)).code, 'OVER_BUDGET');
  assert.equal((await request('/cart', { token })).total, 343);
  await request('/profile', { token, method: 'PUT', body: { ...evalProfile, diet: 'jain', address } });
  assert.equal((await request('/cart', { token })).total, 0);
});

test('checkout tokens are scoped, expiring, invalidated by edits and single-use', async () => {
  const token = await tokenFor();
  const other = await tokenFor();
  assert.notEqual((await request('/profile', { token })).id, (await request('/profile', { token: other })).id);
  await add(token, 'D0001');
  assert.equal((await request('/cart', { token: other })).total, 0);

  const preview = () => request('/orders/preview', { token, method: 'POST' });
  const place = (confirmation_id, status, owner = token) =>
    request('/orders', { token: owner, body: { confirmation_id }, status });
  await request('/orders', { token, body: {}, status: 400 });
  assert.equal((await place(randomUUID(), 409)).code, 'INVALID_CONFIRMATION');
  const expired = await preview();
  await place(expired.confirmation_id, 409, other);
  time += 300_000;
  await place(expired.confirmation_id, 409);

  const stale = await preview();
  await request('/cart/items', { token, method: 'PUT', body: { dish_id: 'D0001', quantity: 2 } });
  await place(stale.confirmation_id, 409);
  const fresh = await preview();
  const { order } = await place(fresh.confirmation_id, 201);
  await place(fresh.confirmation_id, 409);
  await request(`/orders/${order.id}`, { token: other, status: 404 });
  assert.equal((await request('/cart', { token })).total, 0);
  assert.equal(order.total, 686);
  assert.equal(order.status, 'PLACED');
  for (const status of ['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']) {
    time += 20_000;
    assert.equal((await request(`/orders/${order.id}`, { token })).status, status);
  }
  await request(`/orders/${order.id}/cancel`, { token, method: 'POST', status: 409 });
});

test('an above-₹2,000 cart requires a second confirmation and cancellation stays final', async () => {
  const token = await tokenFor();
  await add(token, 'D0001', 6);
  const preview = await request('/orders/preview', { token, method: 'POST' });
  assert.equal(preview.requires_second_confirmation, true);
  const first = await request('/orders', { token, body: { confirmation_id: preview.confirmation_id } });
  assert.equal(first.status, 'RECONFIRM_REQUIRED');
  assert.equal((await request('/cart', { token })).total, 2058);
  await request('/orders', { token, body: { confirmation_id: preview.confirmation_id }, status: 409 });
  const { order } = await request('/orders', { token, body: { confirmation_id: first.confirmation_id }, status: 201 });
  const cancel = await request(`/orders/${order.id}/cancel`, { token, method: 'POST' });
  assert.equal(cancel.status, 'CANCELLED');
  time += 100_000;
  assert.equal((await request(`/orders/${order.id}`, { token })).status, 'CANCELLED');
});

test('group guests can add only eligible dishes and cannot use the host preview', async () => {
  const host = await tokenFor();
  const guest = await tokenFor({ ...evalProfile, allergens: ['gluten'] });
  await add(host, 'D0001', 1, 200, 900);
  const preview = await request('/orders/preview', { token: host, method: 'POST' });
  const { key } = await request('/cart/group', { token: host, method: 'POST' });
  const access = { token: guest, groupKey: key };
  const menu = await request('/group', access);
  assert.ok(menu.dishes.length);
  assert.ok(menu.dishes.every(d => !d.allergens.includes('peanut') && !d.allergens.includes('gluten')));
  await request('/group/items', { ...access, body: { dish_id: 'D0003' }, status: 409 });
  await request('/group/items', { ...access, body: { dish_id: 'D0010' }, status: 409 });
  await request('/group/items', { ...access, body: { dish_id: 'D0005' } });
  await request('/orders', { token: host, body: { confirmation_id: preview.confirmation_id }, status: 409 });
  assert.equal((await request('/cart', { token: host })).total, 629);
  assert.equal((await request('/cart', { token: guest })).total, 0);
  await request('/cart/group', { token: host, method: 'DELETE', status: 204 });
  await request('/group', { ...access, status: 404 });
});
