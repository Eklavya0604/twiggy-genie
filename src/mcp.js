import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { cityCenters, getMenu, searchRestaurants } from './catalogue.js';
import { CommerceError } from './errors.js';
import * as schemas from './schemas.js';

const empty = z.strictObject({});
const orderIdInput = z.strictObject({ order_id: schemas.orderId });
const restaurant = z.strictObject({
  id: schemas.restaurantId, name: z.string(), city: z.enum(schemas.cities), cuisine: z.string(),
  rating: z.number(), lat: z.number(), lng: z.number(),
  is_open: z.boolean(), open_hours: z.string(), price_band: z.number().int(),
});
const restaurantMatch = restaurant.extend({
  min_eta_minutes: z.number().int(), min_price: z.number().int(), matching_dishes: z.number().int(),
});
const dish = z.strictObject({
  id: schemas.dishId, restaurant_id: schemas.restaurantId, name: z.string(),
  veg_type: z.enum(['veg', 'egg', 'nonveg']), jain_friendly: z.boolean(),
  spice_level: z.number().int(), allergens: z.array(z.string()), price: z.number().int(),
  prep_minutes: z.number().int(), rating: z.number(),
});
const cart = z.strictObject({
  restaurant_id: schemas.restaurantId.nullable(),
  items: z.array(dish.extend({ quantity: z.number().int(), subtotal: z.number().int() })),
  total: z.number().int(),
  max_total: z.number().int().nullable(),
  currency: z.literal('INR'),
});
const checkout = cart.extend({ address: schemas.address, eta_minutes: z.number().int() });
const confirmation = {
  confirmation_id: z.uuid(),
  expires_at: z.iso.datetime(),
};
const preview = checkout.extend({ ...confirmation, requires_second_confirmation: z.boolean() });
const order = checkout.extend({
  id: schemas.orderId,
  placed_at: z.iso.datetime(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
});
// MCP expects a top-level object schema, including when success has two shapes.
const placeResult = checkout.extend(confirmation).partial().extend({
  status: z.enum(['PLACED', 'RECONFIRM_REQUIRED']),
  order: order.optional(),
});

const changeCartInput = schemas.editItem.extend({
  ...schemas.dishFilters.pick({ diet: true, exclude_allergens: true, max_eta: true, min_spice: true, max_spice: true }).shape,
  mode: z.enum(['add', 'set', 'replace']).default('add'),
  quantity: schemas.editItem.shape.quantity.optional(),
  replace_dish_id: schemas.dishId.optional(),
}).superRefine(({ mode, quantity, replace_dish_id }, ctx) => {
  if (mode === 'set' && quantity === undefined) {
    ctx.addIssue({ code: 'custom', path: ['quantity'], message: 'Set mode requires a quantity.' });
  }
  if (mode !== 'set' && quantity === 0) {
    ctx.addIssue({ code: 'custom', path: ['quantity'], message: 'Use set mode to remove a dish.' });
  }
  if ((mode === 'replace') !== Boolean(replace_dish_id)) {
    ctx.addIssue({ code: 'custom', path: ['replace_dish_id'], message: 'Only replace mode takes replace_dish_id, and it is required there.' });
  }
});

const tools = [
  {
    name: 'search_restaurants',
    description: 'Find open restaurants in your city with dishes matching your diet, allergens, cuisine, spice, price and delivery time. max_price is per dish; max_eta is in minutes.',
    inputSchema: schemas.search,
    outputSchema: z.strictObject({ restaurants: z.array(restaurantMatch) }),
    annotations: { readOnlyHint: true },
    run: (_store, user, args) => searchRestaurants(user, args),
  },
  {
    name: 'get_menu',
    description: 'List eligible dishes and delivery ETAs for a restaurant. Use an ID from search_restaurants. Include the same dish filters to narrow results.',
    inputSchema: schemas.dishFilters.extend({ restaurant_id: schemas.restaurantId }),
    outputSchema: z.strictObject({
      restaurant,
      dishes: z.array(dish.extend({ eta_minutes: z.number().int() })),
    }),
    annotations: { readOnlyHint: true },
    run: (_store, user, { restaurant_id, ...filters }) => getMenu(user, restaurant_id, filters),
  },
  {
    name: 'add_to_cart',
    description: 'Add one dish by default. Set mode changes the total quantity (zero removes). Replace mode swaps a cart item atomically; omit quantity to keep the swapped quantity. Pass max_total in rupees and any explicit diet, exclude_allergens, max_eta, min_spice or max_spice constraints.',
    inputSchema: changeCartInput,
    outputSchema: cart,
    run: (store, user, { mode, ...args }) => store.changeCart(user, args, mode),
  },
  {
    name: 'view_cart',
    description: 'Show your current cart. Optionally include the most frequently ordered eligible dish from your own non-cancelled orders.',
    inputSchema: z.strictObject({ include_usual: z.boolean().optional(), restaurant: z.string().trim().max(100).optional() }),
    outputSchema: cart.extend({ usual: z.strictObject({
      dish_id: schemas.dishId, name: z.string(), restaurant: z.string(), order_count: z.number().int(), price: z.number().int(),
    }).nullable().optional() }),
    annotations: { readOnlyHint: true },
    run: (store, user, args) => ({
      ...store.loadCart(user), ...(args.include_usual && { usual: store.usualDish(user, args.restaurant) }),
    }),
  },
  {
    name: 'preview_order',
    description: 'Produce an itemized checkout preview with delivery ETA and a five-minute confirmation ID. Show the preview and ask the user to explicitly confirm it before placing.',
    inputSchema: empty,
    outputSchema: preview,
    run: (store, user) => store.previewOrder(user),
  },
  {
    name: 'place_order',
    description: 'Place the previewed order only after the user explicitly confirms the current preview. If RECONFIRM_REQUIRED, show the total, ask the user again, and use the returned confirmation ID only after a new yes.',
    inputSchema: schemas.place,
    outputSchema: placeResult,
    annotations: { destructiveHint: true },
    run: (store, user, args) => store.placeOrder(user, args.confirmation_id),
  },
  {
    name: 'track_order',
    description: 'Get the status of one of your orders.',
    inputSchema: orderIdInput,
    outputSchema: order,
    annotations: { readOnlyHint: true },
    run: (store, user, args) => store.trackOrder(user, args.order_id),
  },
  {
    name: 'cancel_order',
    description: 'Cancel one of your orders before it goes out for delivery.',
    inputSchema: orderIdInput,
    outputSchema: order,
    annotations: { destructiveHint: true, idempotentHint: true },
    run: (store, user, args) => store.cancelOrder(user, args.order_id),
  },
  {
    name: 'get_profile',
    description: 'Read the user’s saved city, diet, allergens, budget, address, and whether preferences_set is true. Ask the user to confirm or update preferences if preferences_set is false.',
    inputSchema: empty,
    outputSchema: z.strictObject({
      city: z.enum(schemas.cities),
      diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
      allergens: z.array(z.string()),
      budget: z.number().int(),
      address: schemas.address,
      preferences_set: z.boolean(),
    }),
    annotations: { readOnlyHint: true },
    run: (_store, user) => ({
      city: user.city, diet: user.diet, allergens: user.allergens,
      budget: user.budget, address: user.address,
      preferences_set: user.preferences_set !== false,
    }),
  },
  {
    name: 'update_profile',
    description: 'Save or update the user’s city, diet, allergens, budget, or delivery address. Clears incompatible cart items.',
    inputSchema: z.strictObject({
      city: z.enum(schemas.cities).optional(),
      diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional(),
      allergens: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
      budget: z.number().int().positive().optional(),
      address: schemas.address.optional(),
    }),
    outputSchema: z.strictObject({
      city: z.enum(schemas.cities),
      diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
      allergens: z.array(z.string()),
      budget: z.number().int(),
      address: schemas.address,
      preferences_set: z.boolean(),
    }),
    run: (store, user, args) => {
      const city = args.city ?? user.city;
      const [lat, lng] = cityCenters[city];
      const next = {
        city,
        diet: args.diet ?? user.diet,
        allergens: args.allergens ?? user.allergens,
        budget: args.budget ?? user.budget,
        address: args.address ?? (city !== user.city ? { label: `${city} city center`, lat, lng } : user.address),
        preferences_set: true,
      };
      const updated = store.updateProfile(user, next);
      return {
        city: updated.city, diet: updated.diet, allergens: updated.allergens,
        budget: updated.budget, address: updated.address, preferences_set: true,
      };
    },
  },
];

export function createMcpServer(store, user) {
  const server = new McpServer({ name: 'twiggy', version: '0.1.0' });
  for (const { name, run, ...config } of tools) {
    server.registerTool(name, config, args => {
      let result;
      let isError = false;
      try {
        result = run(store, user, args);
      } catch (error) {
        isError = true;
        if (error instanceof CommerceError) result = { code: error.code, message: error.message };
        else {
          console.error('Unexpected MCP tool failure:', name);
          result = { code: 'INTERNAL_ERROR', message: 'Something went wrong.' };
        }
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        ...(isError ? { isError } : { structuredContent: result }),
      };
    });
  }
  return server;
}

export function mcpHandler(store, allowedOrigins) {
  const origins = new Set(allowedOrigins);
  return async (req, res) => {
    const origin = req.get('origin');
    res.set('Cache-Control', 'no-store');
    if (origin !== undefined && !origins.has(origin)) {
      return res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Origin not allowed.' }, id: null });
    }
    if (req.method !== 'POST') {
      return res.set('Allow', 'POST').status(405)
        .json({ jsonrpc: '2.0', error: { code: -32000, message: 'This endpoint accepts POST only.' }, id: null });
    }
    const server = createMcpServer(store, req.user);
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true, sessionIdGenerator: undefined });
    res.on('close', () => server.close().catch(() => console.error('MCP transport close failed')));
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
