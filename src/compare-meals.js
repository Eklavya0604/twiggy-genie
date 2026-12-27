import { guardedArgs } from './genie-limits.js';

const rankings = [
  ['Lowest price', (a, b) => a.price - b.price],
  ['Fastest delivery', (a, b) => a.eta_minutes - b.eta_minutes],
  ['Highest dish rating', (a, b) => b.rating - a.rating],
];

export async function compareMeals(call, user, limits, subject, alternatives = false, budgetCleared = false) {
  const { result: cart, error } = await call('view_cart');
  if (error) return { message: error.message };
  if (alternatives && cart.items.length > 1) {
    return { message: 'Your cart has several dishes. Which one would you like to swap?' };
  }
  const replacing = alternatives ? cart.items[0] : null;
  const cap = Math.min(limits.max_total ?? Infinity, cart.max_total ?? Infinity);
  const unlimited = (budgetCleared || user.budget == null) && !Number.isFinite(cap);
  const maxTotal = Number.isFinite(cap) ? cap : unlimited ? null : Math.max(user.budget, cart.total);
  const remaining = maxTotal === null ? null : maxTotal - cart.total + (replacing?.subtotal ?? 0);
  if (remaining !== null && remaining < 1) return { message: 'There’s no room left in your cart budget. Would you like to change the cart first?' };

  const filters = guardedArgs('get_menu', {}, limits);
  if (remaining !== null) filters.max_price = Math.floor(remaining / (replacing?.quantity ?? 1));
  const search = await call('search_restaurants', { ...filters, ...subject });
  if (search.error) return { message: search.error.message };
  const restaurants = search.result.restaurants.filter(r => replacing || !cart.restaurant_id || r.id === cart.restaurant_id);
  const candidates = [];
  for (const restaurant of restaurants) {
    const menu = await call('get_menu', {
      ...filters, ...(subject.dish && { dish: subject.dish }), restaurant_id: restaurant.id,
    });
    if (menu.error) return { message: menu.error.message };
    for (const dish of menu.result.dishes) {
      if (dish.id === replacing?.id) continue;
      candidates.push({ ...dish, restaurant: restaurant.name });
    }
  }
  if (!candidates.length) {
    if (replacing) {
      return {
        message: remaining === null
          ? `I found no ${subject.dish || 'other dish'} to replace ${replacing.name} for your current filters. Your cart is unchanged.`
          : `I found no ${subject.dish || 'other dish'} to replace ${replacing.name} within ₹${remaining} for ${replacing.quantity} serving(s) and your current filters. Your cart is unchanged.`,
      };
    }
    return {
      message: remaining === null
        ? `No matching dish found${cart.restaurant_id ? ' at your cart’s restaurant' : ''} for your current filters. Would you like to try a different dish or clear your cart?`
        : `No matching dish fits the ₹${remaining} remaining${cart.restaurant_id ? ' at your cart’s restaurant' : ''}. Would you like to change the dish or budget?`,
    };
  }

  const winners = new Map();
  for (const [label, rank] of rankings) {
    const winner = candidates.reduce((best, dish) => {
      const difference = rank(dish, best) || dish.price - best.price
        || dish.eta_minutes - best.eta_minutes || best.rating - dish.rating || dish.id.localeCompare(best.id);
      return difference < 0 ? dish : best;
    });
    if (!winners.has(winner.id)) winners.set(winner.id, { ...winner, reasons: [] });
    winners.get(winner.id).reasons.push(label);
  }
  return {
    options: [...winners.values()], dish_count: candidates.length, restaurant_count: restaurants.length,
    remaining, max_total: maxTotal, cart_total: cart.total, city: user.city,
    ...(replacing && { replacing: { id: replacing.id, name: replacing.name, quantity: replacing.quantity } }),
    diet: user.diet, requested_diet: limits.diet,
    excluded_allergens: [...new Set([...user.allergens, ...(limits.exclude_allergens ?? [])])],
  };
}
