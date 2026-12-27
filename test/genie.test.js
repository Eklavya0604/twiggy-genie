import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';
import { namedOrder, requestsRecommendation, updateLimits } from '../src/genie-limits.js';
import { compareMeals } from '../src/compare-meals.js';

test('explicit chat limits distinguish rupees from minutes and carry allergens through edits', () => {
  const limits = updateLimits({}, 'Something under ₹300 within 30 minutes, no peanuts, I am vegetarian');
  assert.deepEqual(limits, { max_total: 299, max_eta: 30, diet: 'veg', exclude_allergens: ['peanut'] });
  assert.deepEqual(updateLimits(limits, 'make it two'), limits);
  assert.deepEqual(updateLimits({}, 'Anything under 20 minutes without milk'), {
    max_eta: 20, exclude_allergens: ['dairy'],
  });
  assert.deepEqual(updateLimits({}, 'Order under ₹300, no peanuts, soy or milk'), {
    max_total: 299, exclude_allergens: ['peanut', 'dairy', 'soy'],
  });
  const broad = 'Order a vegetarian dinner without dairy under 350';
  assert.equal(requestsRecommendation(broad, updateLimits({}, broad)), true);
  const specific = 'Order paneer under 350';
  assert.equal(requestsRecommendation(specific, updateLimits({}, specific)), false);
  assert.deepEqual(namedOrder('Order an Idli Sambar under ₹300, no peanuts'), { dish: 'idli sambar', quantity: 1 });
  assert.deepEqual(namedOrder('Order chicken biryani for two'), { dish: 'chicken biryani', quantity: 2 });
});

async function setup(t, plannedCalls) {
  const model = async (messages, tools, onText) => {
    assert.ok(!tools.some(tool => tool.function.name === 'place_order'));
    assert.ok(messages.filter(message => message.role === 'tool').every(message => !message.content.includes('"confirmation_id"')));
    const calls = plannedCalls.shift();
    if (calls?.length) {
      return { role: 'assistant', content: '', tool_calls: calls.map(([name, args]) => ({
        function: { name, arguments: args },
      })) };
    }
    onText('I checked the cart.');
    return { role: 'assistant', content: 'I checked the cart.' };
  };
  const store = openStore(':memory:');
  const server = createApp(store, { enableEval: true, model }).listen(0, '127.0.0.1');
  t.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    store.close();
  });
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const headers = { 'Content-Type': 'application/json' };
  const tokenResponse = await fetch(`${base}/eval/token`, {
    method: 'POST', headers,
    body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', budget: 500, allergens: [] }),
  });
  assert.equal(tokenResponse.status, 200);
  headers.Authorization = `Bearer ${(await tokenResponse.json()).token}`;
  return async (message, reply_to) => {
    const response = await fetch(`${base}/genie/chat`, {
      method: 'POST', headers, body: JSON.stringify({ message, reply_to }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const events = (await response.text()).trim().split('\n\n').map(frame => {
      const [name, data] = frame.split('\n');
      return { name: name.slice(7), data: JSON.parse(data.slice(6)) };
    });
    assert.equal(events.at(-1).name, 'done');
    assert.ok(!events.some(event => event.name === 'error'), JSON.stringify(events));
    assert.ok(!JSON.stringify(events).includes('confirmation_id'));
    return events;
  };
}

test('Genie streams real tool events, applies typed limits, and gates checkout on the newest preview', async t => {
  const chat = await setup(t, [[
    ['get_menu', { restaurant_id: 'R001' }],
    ['add_to_cart', { dish_id: 'D0010' }],
    ['add_to_cart', { dish_id: 'D0001', max_total: 9999 }],
    ['add_to_cart', { dish_id: 'D0005' }],
    ['place_order', { confirmation_id: randomUUID() }],
  ], [
    ['view_cart', {}],
    ['get_menu', { restaurant_id: 'R001' }],
    ['add_to_cart', { dish_id: 'D0005', mode: 'replace', replace_dish_id: 'D0005' }],
    ['add_to_cart', { dish_id: 'D0013', mode: 'replace', replace_dish_id: 'D0005' }],
  ], []]);
  const events = await chat('Please order Idli Sambar under ₹300, no peanuts');
  const preview = events.find(event => event.name === 'preview').data;
  assert.deepEqual(preview.items.map(item => item.id), ['D0005']);
  assert.equal(preview.total, 286);
  assert.ok(!events.some(event => event.name === 'cart' && event.data.total !== 286));
  assert.ok(!events.some(event => event.name === 'order' || event.data.name === 'place_order'));
  assert.ok(!(await chat('yes')).some(event => event.name === 'order'));

  const edit = await chat('Yes, but swap it for another dish', preview.reply_to);
  const refreshed = edit.find(event => event.name === 'preview');
  assert.ok(refreshed, JSON.stringify(edit));
  const updated = refreshed.data;
  assert.equal(updated.items[0].id, 'D0013');
  assert.ok(!(await chat('yes', preview.reply_to)).some(event => event.name === 'order'));
  assert.ok((await chat('yes', updated.reply_to)).some(event => event.name === 'order'));
  assert.ok(!(await chat('yes', updated.reply_to)).some(event => event.name === 'order'));
});

test('Genie cannot reuse a yes to approve the second high-value confirmation', async t => {
  const chat = await setup(t, []);
  const preview = (await chat('Order ten dosas')).find(event => event.name === 'preview').data;
  assert.equal(preview.items[0].quantity, 10);
  assert.ok(preview.total > 2000);
  const first = await chat('yes', preview.reply_to);
  assert.ok(!first.some(event => event.name === 'order'));
  const second = first.find(event => event.name === 'preview').data;
  assert.equal(second.reconfirm, true);
  assert.ok(!(await chat('yes', preview.reply_to)).some(event => event.name === 'order'));
  assert.equal((await chat('yes', second.reply_to)).find(event => event.name === 'order').data.total, preview.total);
});

test('Genie asks which dish without context and can edit quantity and swap across turns', async t => {
  const chat = await setup(t, [[['get_menu', { restaurant_id: 'R001' }], ['add_to_cart', { dish_id: 'D0001' }]], []]);
  const ambiguous = await chat('make it two');
  assert.equal(ambiguous.find(event => event.name === 'delta').data.text, 'Which dish would you like to add first?');
  await chat('I’d like a Mysore Masala Dosa');
  const quantity = (await chat('make it two')).find(event => event.name === 'preview').data;
  assert.equal(quantity.items[0].quantity, 2);
  const swapped = (await chat('swap the dosa for something less spicy')).find(event => event.name === 'preview').data;
  assert.equal(swapped.items.length, 1);
  assert.equal(swapped.items[0].quantity, 2);
  assert.ok(swapped.items[0].spice_level < quantity.items[0].spice_level);
});

test('comparison ranks qualifying dishes across menus, merges shared winners and respects the cart budget', async () => {
  const entries = [
    { id: 'A', price: 60, rating: 4, eta_minutes: 15 },
    { id: 'B', price: 85, rating: 4.9, eta_minutes: 8 },
  ];
  const call = async (name, args) => {
    if (name === 'view_cart') return { result: { total: 90, max_total: 200, restaurant_id: null } };
    if (name === 'search_restaurants') return { result: { restaurants: [{ id: 'R1', name: 'One' }, { id: 'R2', name: 'Two' }] } };
    assert.equal(args.max_price, 90);
    assert.equal(args.max_eta, 20);
    return { result: { dishes: [entries[args.restaurant_id === 'R1' ? 0 : 1]] } };
  };
  const choice = await compareMeals(call, { budget: 500, allergens: ['peanut'] }, { max_total: 180, max_eta: 20 }, {});
  assert.equal(choice.dish_count, 2);
  assert.deepEqual(choice.options.map(option => [option.id, option.reasons]), [
    ['A', ['Lowest price']], ['B', ['Fastest delivery', 'Highest dish rating']],
  ]);
});

test('compare is read-only, selection is bound to its card, and cancellation needs separate approval', async t => {
  const chat = await setup(t, []);
  const events = await chat('Compare spicy meals under ₹300 within 30 minutes, no peanuts');
  assert.ok(!events.some(e => ['add_to_cart', 'place_order', 'preview_order'].includes(e.data.name)));
  const card = events.find(e => e.name === 'comparison').data;
  assert.ok(card.options.length > 0 && card.options.length <= 3);
  assert.ok(card.options.every(d => d.price < 300 && d.eta_minutes <= 30 && d.spice_level >= 4
    && d.veg_type === 'veg' && !d.allergens.includes('peanut')));
  const stale = await chat('Choose option 1', randomUUID());
  assert.ok(!stale.some(e => e.data.name === 'add_to_cart'));
  const selected = await chat('Choose option 1', card.reply_to);
  const preview = selected.find(e => e.name === 'preview').data;
  assert.equal(preview.items[0].id, card.options[0].id);
  const placed = (await chat('yes', preview.reply_to)).find(e => e.name === 'order').data;
  const cancel = await chat('Cancel my last order');
  const prompt = cancel.find(e => e.name === 'cancel_preview').data;
  assert.equal(prompt.order_id, placed.id);
  assert.ok(!cancel.some(e => e.data.name === 'cancel_order'));
  assert.ok(!(await chat('yes', preview.reply_to)).some(e => e.data.name === 'cancel_order'));
  assert.ok((await chat('yes', prompt.reply_to)).some(e => e.data.name === 'cancel_order'));
  assert.match((await chat('Where is my order?')).find(e => e.name === 'delta').data.text, /cancelled/);
});

test('a burger search after asking for alternatives does not hide the dosa already in the cart', async t => {
  const chat = await setup(t, []);
  const comparison = (await chat('Compare meals under ₹300, no peanuts')).find(e => e.name === 'comparison').data;
  const index = comparison.options.findIndex(d => d.name.includes('Dosa'));
  assert.notEqual(index, -1);
  const chosen = await chat(`Choose option ${index + 1}`, comparison.reply_to);
  const original = chosen.find(e => e.name === 'preview').data;
  const alternatives = (await chat('any other option')).find(e => e.name === 'comparison').data;
  assert.equal(alternatives.replacing.id, original.items[0].id);
  assert.equal(alternatives.remaining, 299);
  const burger = await chat('burger');
  assert.match(burger.find(e => e.name === 'delta').data.text, /no burger.*cart is unchanged/i);
  const dosa = await chat('Dosa');
  assert.match(dosa.find(e => e.name === 'delta').data.text, /Already in your cart: 1 × Masala Dosa/i);
  const current = dosa.find(e => e.name === 'preview').data;
  assert.deepEqual(current.items, original.items);
  assert.notEqual(current.reply_to, original.reply_to);
  assert.ok(!dosa.some(e => e.data.name === 'place_order' || e.data.name === 'add_to_cart'));
  const swaps = (await chat('any other option')).find(e => e.name === 'comparison').data;
  const swapped = await chat('Choose option 1', swaps.reply_to);
  assert.deepEqual(swapped.find(e => e.name === 'preview').data.items.map(d => d.id), [swaps.options[0].id]);
});

test('saved conversations isolate user history and restore context without checkout credentials', () => {
  const store = openStore(':memory:');
  try {
    const user = store.createUser({}, { hash: 'one', expiresAt: Date.now() + 1000 });
    const other = store.createUser({}, { hash: 'two', expiresAt: Date.now() + 1000 });
    const first = store.newConversation(user);
    const second = store.newConversation(user);
    const turn = store.beginTurn(user, first.id, 'Compare dosa');
    store.finishTurn(first.id, turn.turnId, 'Masala Dosa · ₹272', { limits: { max_total: 299 } });
    assert.deepEqual(store.conversations(other), []);
    assert.throws(() => store.transcript(other, first.id), /not found/);
    assert.throws(() => store.beginTurn(other, first.id, 'yes'), /not found/);
    assert.deepEqual(store.transcript(user, second.id).turns, []);
    const restored = store.beginTurn(user, first.id, 'Any other option?');
    assert.deepEqual(restored.context, { limits: { max_total: 299 } });
    assert.deepEqual(restored.recent.map(row => [row.message, row.answer]), [['Compare dosa', 'Masala Dosa · ₹272']]);
    assert.equal(store.transcript(user, first.id).title, 'Compare dosa');
    assert.throws(() => store.shareChat(other, first.id), /not found/);
    const link = store.shareChat(user, first.id);
    const snapshot = store.readShare(link.key);
    assert.deepEqual(Object.keys(snapshot), ['title', 'turns', 'created_at', 'expires_at']);
    store.finishTurn(first.id, restored.turnId, 'New private response', {});
    assert.ok(!JSON.stringify(store.readShare(link.key)).includes('New private response'));
    assert.throws(() => store.revokeShare(other, first.id), /not found/);
    const replacement = store.shareChat(user, first.id);
    assert.throws(() => store.readShare(link.key), /revoked/);
    store.revokeShare(user, first.id);
    assert.throws(() => store.readShare(replacement.key), /revoked/);
  } finally { store.close(); }
});

test('usual learns only from placed orders and repeats through a fresh preview', async t => {
  const chat = await setup(t, []);
  assert.match((await chat('my usual?')).find(e => e.name === 'delta').data.text, /no eligible dish/);
  const first = (await chat('Order a Masala Dosa')).find(e => e.name === 'preview').data;
  await chat('yes', first.reply_to);
  const usual = await chat('What’s my usual?');
  assert.match(usual.find(e => e.name === 'delta').data.text, /dosa/i);
  assert.ok(!usual.some(e => e.data.name === 'add_to_cart'));
  const repeat = await chat('order my usual');
  assert.equal(repeat.find(e => e.name === 'preview').data.items[0].id, first.items[0].id);
  assert.ok(!repeat.some(e => e.name === 'order'));
});
