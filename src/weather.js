import { cityCenters } from './catalogue.js';

const CACHE_TTL_MS = 15 * 60_000;
const WEATHER_TIMEOUT_MS = 3_500;

function mealSlotForIst(timestamp) {
  const hour = Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata', hour: '2-digit', hourCycle: 'h23',
  }).format(timestamp));
  if (hour < 11) return { slot: 'breakfast', cuisine: 'South Indian', reason: 'Morning fuel' };
  if (hour < 16) return { slot: 'lunch', cuisine: 'Healthy', reason: 'Balanced midday pick' };
  if (hour < 19) return { slot: 'an evening snack', cuisine: 'Street Food', reason: 'Evening craving time' };
  return { slot: 'dinner', cuisine: 'North Indian', reason: 'Hearty dinner pick' };
}

function classifyWeather(code, temperatureC) {
  const rainCodes = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99]);
  if (rainCodes.has(code)) {
    return {
      condition: code >= 95 ? 'Stormy' : 'Rainy',
      emoji: '🌧️',
      cuisine: 'Street Food',
      reason: 'Perfect weather for hot snacks',
    };
  }
  if (temperatureC >= 34) {
    return {
      condition: 'Hot',
      emoji: '☀️',
      cuisine: 'Healthy',
      reason: 'Warm outside — something light & fresh',
    };
  }
  if (temperatureC <= 18) {
    return {
      condition: 'Cool',
      emoji: '🧥',
      cuisine: 'North Indian',
      reason: 'Cool weather — cozy comfort food',
    };
  }
  if ([1, 2, 3, 45, 48].includes(code)) {
    return { condition: 'Cloudy', emoji: '⛅', cuisine: null, reason: null };
  }
  return { condition: 'Clear', emoji: '🌤️', cuisine: null, reason: null };
}

export function createWeatherService({
  now = Date.now,
  fetchImpl = globalThis.fetch,
  enabled = true,
  cacheTtlMs = CACHE_TTL_MS,
} = {}) {
  const cache = new Map();

  async function getSuggestion(city) {
    const time = now();
    const slot = mealSlotForIst(time);
    const coords = cityCenters[city];
    if (!enabled || !coords || typeof fetchImpl !== 'function') {
      return {
        city,
        available: false,
        temperature_c: null,
        condition: null,
        emoji: '🍽️',
        meal_slot: slot.slot,
        cuisine: slot.cuisine,
        reason: slot.reason,
        source: 'time',
      };
    }

    const cached = cache.get(city);
    if (cached && cached.expiresAt > time) {
      return { ...cached.data, meal_slot: slot.slot, ...(cached.data.source === 'time' && { cuisine: slot.cuisine, reason: slot.reason }) };
    }

    try {
      const [lat, lng] = coords;
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code`;
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(WEATHER_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      const temp = Number(payload?.current?.temperature_2m);
      const code = Number(payload?.current?.weather_code);
      if (!Number.isFinite(temp) || !Number.isFinite(code)) throw new Error('Malformed weather payload');
      const temperature_c = Math.round(temp);
      const classified = classifyWeather(code, temperature_c);
      const data = {
        city,
        available: true,
        temperature_c,
        condition: classified.condition,
        emoji: classified.emoji,
        meal_slot: slot.slot,
        cuisine: classified.cuisine ?? slot.cuisine,
        reason: classified.reason ?? `${classified.condition} · ${slot.reason}`,
        source: classified.cuisine ? 'weather' : 'weather+time',
      };
      cache.set(city, { data, expiresAt: time + cacheTtlMs });
      return data;
    } catch {
      const fallback = {
        city,
        available: false,
        temperature_c: null,
        condition: null,
        emoji: '🍽️',
        meal_slot: slot.slot,
        cuisine: slot.cuisine,
        reason: slot.reason,
        source: 'time',
      };
      cache.set(city, { data: fallback, expiresAt: time + 2 * 60_000 });
      return fallback;
    }
  }

  return { getSuggestion };
}
