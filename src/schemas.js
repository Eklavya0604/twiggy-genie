import { z } from 'zod';

export const cities = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const diet = z.enum(['any', 'veg', 'jain', 'eggetarian', 'nonveg']);
const allergenAliases = {
  peanuts: 'peanut', tree_nuts: 'tree_nut', eggs: 'egg', milk: 'dairy',
  soybeans: 'soy', soybean: 'soy',
};

const allergens = z.array(z.string().trim().min(1).max(50).transform(value => {
  const key = value.toLowerCase().replace(/[\s-]+/g, '_');
  return Object.hasOwn(allergenAliases, key) ? allergenAliases[key] : key;
})).max(30).transform(values => [...new Set(values)]);

const budget = z.number().int().positive();
export const address = z.strictObject({
  label: z.string().trim().min(1).max(250),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

export const evalProfile = z.strictObject({
  diet, allergens, city: z.enum(cities), budget: budget.nullable().default(500),
});
export const savedAddress = z.strictObject({
  label: z.string().trim().min(1).max(60),
  address: z.string().trim().min(1).max(250),
  recipient: z.string().trim().max(80).optional(),
  phone: z.string().trim().max(20).optional(),
});
export const profile = evalProfile.extend({
  address,
  saved_addresses: z.array(savedAddress).max(20).optional(),
});
export const profilePatch = z.strictObject({
  diet: diet.optional(),
  allergens: allergens.optional(),
  city: z.enum(cities).optional(),
  budget: budget.nullable().optional(),
  address: address.optional(),
  saved_addresses: z.array(savedAddress).max(20).optional(),
});
export const credentials = z.strictObject({
  email: z.email().max(254).transform(value => value.toLowerCase()),
  password: z.string().min(8).max(128),
});
export const signup = credentials.extend({ profile: profile.optional() });
export const forgotPassword = z.strictObject({
  email: z.email().max(254).transform(value => value.toLowerCase()),
});
export const resetPassword = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  password: z.string().min(8).max(128),
});

export const restaurantId = z.string().regex(/^R\d{3}$/);
export const dishId = z.string().regex(/^D\d{4}$/);
export const orderId = z.uuid();
export const agentTokenId = z.uuid();
export const capability = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const agentTokenInput = z.strictObject({ name: z.string().trim().min(1).max(80) });
export const dishFilters = z.strictObject({
  dish: z.string().trim().min(1).max(100).optional(),
  diet: diet.optional(),
  exclude_allergens: allergens.optional(),
  max_price: budget.optional(),
  max_eta: z.number().int().positive().optional(),
  min_spice: z.number().int().min(0).max(5).optional(),
  max_spice: z.number().int().min(0).max(5).optional(),
});
export const search = dishFilters.extend({
  name: z.string().trim().min(1).max(100).optional(),
  cuisine: z.string().trim().min(1).max(100).optional(),
  min_rating: z.number().min(0).max(5).optional(),
  sort_by: z.enum(['eta', 'rating', 'distance']).optional(),
});
export const fulfillment = z.strictObject({
  mode: z.enum(['DELIVERY', 'DINE_IN']),
  dine_in_at: z.iso.datetime().optional(),
  party_size: z.number().int().min(1).max(20).optional(),
});
export const addItem = z.strictObject({
  dish_id: dishId,
  quantity: z.number().int().min(1).max(99).default(1),
  max_total: budget.optional(),
  expected_version: z.number().int().positive().optional(),
  note: z.string().trim().max(160).optional(),
});
export const editItem = addItem.extend({ quantity: z.number().int().min(0).max(99) });
export const place = z.strictObject({
  confirmation_id: z.uuid(),
  idempotency_key: z.string().trim().min(1).max(128).optional(),
});
export const pushSubscription = z.strictObject({
  endpoint: z.string().url().max(2048).refine(value => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === 'https:' && !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  }, 'Push endpoint must be a valid HTTPS URL.'),
  expirationTime: z.number().nullable().optional(),
  keys: z.strictObject({
    p256dh: z.string().trim().min(16).max(256),
    auth: z.string().trim().min(8).max(128),
  }),
});
export const pushUnsubscribe = z.strictObject({
  endpoint: z.string().url().max(2048).optional(),
});
export const shareOptions = z.strictObject({
  allow_group: z.boolean().optional(),
});
const guestName = z.string().trim().min(1).max(40);
export const sharedGuestMessage = z.strictObject({
  name: guestName,
  message: z.string().trim().min(1).max(500).refine(
    text => !/\bBearer\s+\S+|\b(?:sk-|gh[pousr]_)[a-z0-9_-]{16,}/i.test(text),
    'Remove any token or secret before sending.',
  ),
});
export const sharedGuestItem = z.strictObject({
  name: guestName,
  dish_id: dishId,
  quantity: z.number().int().min(1).max(5).default(1),
  note: z.string().trim().max(160).optional(),
});
export const paymentSessionInput = z.strictObject({
  confirmation_id: z.uuid(),
  idempotency_key: z.string().trim().min(1).max(128).optional(),
});
export const processPaymentInput = z.strictObject({
  method: z.enum(['UPI', 'CARD', 'NET_BANKING']),
  upi_id: z.string().trim().max(100).optional(),
  card_number: z.string().trim().max(32).optional(),
  bank: z.string().trim().max(64).optional(),
  idempotency_key: z.string().trim().min(1).max(128).optional(),
});
export const riderSignup = credentials.extend({
  name: z.string().trim().min(2).max(80),
  phone: z.string().trim().min(6).max(20).optional(),
  city: z.enum(cities),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  service_radius_km: z.number().min(1).max(50).default(8),
});
export const riderLocation = z.strictObject({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  city: z.enum(cities).optional(),
  service_radius_km: z.number().min(1).max(50).optional(),
  available: z.boolean().optional(),
});
export const riderOrderStatus = z.strictObject({
  status: z.enum(['PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});
