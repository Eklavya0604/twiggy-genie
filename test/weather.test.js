import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { openStore } from '../src/store.js';
import { createWeatherService } from '../src/weather.js';

test('weather service maps rain, hot, cool, caches per city, and falls back to IST time when offline', async () => {
  let calls = 0;
  let clock = Date.UTC(2026, 11, 27, 4, 30, 0); // 10:00 IST -> breakfast South Indian
  const responses = [
    { current: { temperature_2m: 22.4, weather_code: 63 } }, // Rainy -> Street Food
    { current: { temperature_2m: 36.2, weather_code: 0 } },  // Hot -> Healthy
    { current: { temperature_2m: 15.1, weather_code: 0 } },  // Cool -> North Indian
    { current: { temperature_2m: 26.0, weather_code: 1 } },  // Cloudy pleasant -> time slot
  ];
  const ws = createWeatherService({
    now: () => clock,
    cacheTtlMs: 60_000,
    fetchImpl: async () => {
      const next = responses[calls++];
      if (!next) throw new Error('network down');
      return new Response(JSON.stringify(next), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  const rain = await ws.getSuggestion('Bengaluru');
  assert.equal(rain.available, true);
  assert.equal(rain.condition, 'Rainy');
  assert.equal(rain.cuisine, 'Street Food');
  assert.equal(rain.temperature_c, 22);

  // Cached hit does not trigger another fetch.
  const cached = await ws.getSuggestion('Bengaluru');
  assert.equal(calls, 1);
  assert.equal(cached.cuisine, 'Street Food');

  const hot = await ws.getSuggestion('Delhi');
  assert.equal(hot.condition, 'Hot');
  assert.equal(hot.cuisine, 'Healthy');

  const cool = await ws.getSuggestion('Pune');
  assert.equal(cool.condition, 'Cool');
  assert.equal(cool.cuisine, 'North Indian');

  const mild = await ws.getSuggestion('Chennai');
  assert.equal(mild.condition, 'Cloudy');
  assert.equal(mild.source, 'weather+time');
  assert.equal(mild.cuisine, 'South Indian');

  // Offline fallback returns time-of-day without throwing.
  const offline = await ws.getSuggestion('Mumbai');
  assert.equal(offline.available, false);
  assert.equal(offline.source, 'time');
  assert.equal(offline.cuisine, 'South Indian');
});

test('GET /api/weather and Genie weather suggestion use live weather safely', async () => {
  const store = openStore(':memory:');
  const weatherService = createWeatherService({
    fetchImpl: async () => new Response(JSON.stringify({
      current: { temperature_2m: 21, weather_code: 61 },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const server = createApp(store, { enableEval: true, weatherService }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const { token } = await (await fetch(`${origin}/api/eval/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ city: 'Bengaluru', diet: 'veg', allergens: [], budget: 500 }),
    })).json();

    const weather = await (await fetch(`${origin}/api/weather`, {
      headers: { Authorization: `Bearer ${token}` },
    })).json();
    assert.equal(weather.available, true);
    assert.equal(weather.condition, 'Rainy');
    assert.equal(weather.cuisine, 'Street Food');

    const chatText = await (await fetch(`${origin}/api/genie/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ message: 'Suggest a meal for right now' }),
    })).text();
    assert.match(chatText, /rainy in Bengaluru/i);
    assert.match(chatText, /Street Food/i);
  } finally {
    await new Promise(r => server.close(() => { store.close(); r(); }));
  }
});
