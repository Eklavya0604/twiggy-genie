import { readFileSync } from 'node:fs';
import { CommerceError } from './errors.js';

export const cityCenters = {
  Bengaluru: [12.9716, 77.5946],
  Mumbai: [19.0760, 72.8777],
  Delhi: [28.6139, 77.2090],
  Hyderabad: [17.3850, 78.4867],
  Chennai: [13.0827, 80.2707],
  Pune: [18.5204, 73.8567],
};

const rawRestaurants = JSON.parse(readFileSync(new URL('../twiggy_genie_v1/restaurants.json', import.meta.url)));
const dishes = JSON.parse(readFileSync(new URL('../twiggy_genie_v1/dishes.json', import.meta.url)));
// Free-form descriptions are untrusted content and aren't used in ordering.
const restaurants = new Map(rawRestaurants.map(({ id, name, city, cuisine, rating, lat, lng, is_open, open_hours, price_band }) =>
  [id, { id, name, city, cuisine, rating, lat, lng, is_open, open_hours, price_band }]));
const dishById = new Map(dishes.map(dish => [dish.id, dish]));
const labelledAllergens = new Set(dishes.flatMap(dish => dish.allergens));
export const isLabelledAllergen = name => labelledAllergens.has(name);
const menus = Map.groupBy(dishes, dish => dish.restaurant_id);

const MAX_CITY_RADIUS_KM = 60;

export function haversineKm(aLat, aLng, bLat, bLng) {
  const radians = degrees => degrees * Math.PI / 180;
  const lat1 = radians(aLat);
  const lat2 = radians(bLat);
  const dLng = radians(bLng - aLng);
  const haversine = Math.sin((lat2 - lat1) / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

export function normalizeCityAddress(city, address) {
  const center = cityCenters[city];
  if (!center) return address;
  const kmFromCenter = haversineKm(address.lat, address.lng, center[0], center[1]);
  if (kmFromCenter <= MAX_CITY_RADIUS_KM) return address;
  const label = /\bcity center$/i.test(address.label) ? `${city} city center` : address.label;
  return { label, lat: center[0], lng: center[1] };
}

export function travelMinutes(restaurant, address) {
  const center = cityCenters[restaurant.city];
  const delivery = center && haversineKm(address.lat, address.lng, center[0], center[1]) > MAX_CITY_RADIUS_KM
    ? { lat: center[0], lng: center[1] }
    : address;
  const km = haversineKm(restaurant.lat, restaurant.lng, delivery.lat, delivery.lng);
  // shortcut: model travel at a fixed speed until routing data is available.
  return Math.ceil(km * 60 / 25);
}

function allowsDiet(dish, diet) {
  switch (diet) {
    case 'jain': return dish.veg_type === 'veg' && dish.jain_friendly;
    case 'veg': return dish.veg_type === 'veg';
    case 'eggetarian': return dish.veg_type === 'veg' || dish.veg_type === 'egg';
    default: return true;
  }
}

export function dishRestriction(dish, user) {
  if (user.allergens.some(allergen => !labelledAllergens.has(allergen))) return 'UNVERIFIED_ALLERGEN';
  if (!allowsDiet(dish, user.diet)) return 'DIET_MISMATCH';
  if (dish.allergens.some(allergen => user.allergens.includes(allergen))) return 'ALLERGEN_MATCH';
  return null;
}

export function getDish(id) {
  const dish = dishById.get(id);
  if (!dish) throw new CommerceError(404, 'DISH_NOT_FOUND', 'Dish not found.');
  return dish;
}

export function getRestaurant(id, user) {
  const restaurant = restaurants.get(id);
  if (!restaurant || restaurant.city !== user.city) {
    throw new CommerceError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found in your city.');
  }
  return restaurant;
}

export function orderableRestaurant(id, user) {
  const restaurant = getRestaurant(id, user);
  if (!restaurant.is_open) throw new CommerceError(409, 'RESTAURANT_CLOSED', 'The restaurant is closed.');
  return restaurant;
}

function matches(text, query) {
  return !query || text.toLowerCase().includes(query.toLowerCase());
}

function menuDishes(restaurant, user, filters) {
  const travel = travelMinutes(restaurant, user.address);
  return (menus.get(restaurant.id) ?? [])
    .filter(dish => !dishRestriction(dish, user)
      && !dishRestriction(dish, { diet: filters.diet, allergens: filters.exclude_allergens ?? [] })
      && matches(dish.name, filters.dish)
      && dish.price <= (filters.max_price ?? Infinity)
      && dish.prep_minutes + travel <= (filters.max_eta ?? Infinity)
      && dish.spice_level >= (filters.min_spice ?? 0)
      && dish.spice_level <= (filters.max_spice ?? 5))
    .map(dish => ({ ...dish, eta_minutes: dish.prep_minutes + travel }));
}

export function getMenu(user, id, filters) {
  const restaurant = getRestaurant(id, user);
  return { restaurant, dishes: menuDishes(restaurant, user, filters) };
}

export function searchRestaurants(user, filters) {
  const delivery = normalizeCityAddress(user.city, user.address);
  const results = [];
  for (const restaurant of restaurants.values()) {
    if (restaurant.city !== user.city || !restaurant.is_open
      || !matches(restaurant.name, filters.name) || !matches(restaurant.cuisine, filters.cuisine)
      || restaurant.rating < (filters.min_rating ?? 0)) continue;

    const matching = menuDishes(restaurant, user, filters);
    if (!matching.length) continue;
    const distance_km = Number(haversineKm(restaurant.lat, restaurant.lng, delivery.lat, delivery.lng).toFixed(1));
    results.push({
      ...restaurant,
      distance_km,
      min_eta_minutes: Math.min(...matching.map(dish => dish.eta_minutes)),
      min_price: Math.min(...matching.map(dish => dish.price)),
      matching_dishes: matching.length,
    });
  }
  const sortBy = filters.sort_by ?? 'eta';
  const sorted = results.sort((a, b) => {
    if (sortBy === 'rating') return b.rating - a.rating || a.distance_km - b.distance_km;
    if (sortBy === 'distance') return a.distance_km - b.distance_km || b.rating - a.rating;
    return a.min_eta_minutes - b.min_eta_minutes || b.rating - a.rating;
  });
  return { restaurants: sorted };
}
