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
  distance_km: z.number().optional(),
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
  items: z.array(dish.extend({
    quantity: z.number().int(),
    subtotal: z.number().int(),
    added_by: z.string().optional(),
    note: z.string().optional(),
  })),
  total: z.number().int(),
  max_total: z.number().int().nullable(),
  currency: z.literal('INR'),
  version: z.number().int().optional(),
  fulfillment_mode: z.enum(['DELIVERY', 'DINE_IN']).optional(),
  dine_in_at: z.string().nullable().optional(),
  party_size: z.number().int().nullable().optional(),
});
const checkout = cart.extend({ address: schemas.address, eta_minutes: z.number().int() });
const confirmation = {
  confirmation_id: z.uuid(),
  expires_at: z.iso.datetime(),
};
const preview = checkout.extend({ ...confirmation, requires_second_confirmation: z.boolean() });
const paymentSummary = z.strictObject({
  transaction_id: z.string(),
  method: z.enum(['COD', 'UPI', 'CARD', 'NET_BANKING']),
  status: z.enum(['PENDING', 'SUCCESS', 'FAILED', 'CANCELLED']),
  amount: z.number().int(),
  instrument_label: z.string().nullable().optional(),
  updated_at: z.iso.datetime().optional(),
});
const deliveryAgentSummary = z.strictObject({
  id: z.string(),
  name: z.string(),
  phone: z.string().nullable().optional(),
  city: z.string(),
  lat: z.number(),
  lng: z.number(),
  distance_km: z.number(),
  status: z.enum(['ACCEPTED', 'PICKED_UP', 'OUT_FOR_DELIVERY', 'DELIVERED']),
  updated_at: z.iso.datetime(),
});
const order = checkout.extend({
  id: schemas.orderId,
  placed_at: z.iso.datetime(),
  status: z.enum(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED', 'CANCELLED']),
  payment: paymentSummary.optional(),
  delivery_agent: deliveryAgentSummary.optional(),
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
    description: 'Step 1 for discovery: find open restaurants in the user’s active city with dishes matching their saved diet/allergens plus optional cuisine, spice (0-5), max_price (per dish in INR), max_eta (minutes), and sort_by ("eta", "rating", or "distance" — ideal for Dine-In). Returns distance_km too. Next, call get_menu with a returned restaurant id.',
    inputSchema: schemas.search,
    outputSchema: z.strictObject({ restaurants: z.array(restaurantMatch) }),
    annotations: { readOnlyHint: true },
    run: (_store, user, args) => searchRestaurants(user, args),
  },
  {
    name: 'get_menu',
    description: 'Step 2 for discovery: list eligible dishes and exact ETAs for a restaurant ID from search_restaurants. Reuse the same dish/diet/allergen/spice/price/ETA filters to stay focused. Use returned dish ids (Dxxxx) with add_to_cart.',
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
    description: 'Modify the cart (single restaurant per cart). mode="add" increments quantity; mode="set" sets exact quantity (0 removes); mode="replace" swaps replace_dish_id atomically. Pass max_total for a hard cart budget (INR), expected_version from view_cart for safe concurrent edits, and explicit diet/allergen/ETA/spice filters. Call preview_order after edits.',
    inputSchema: changeCartInput,
    outputSchema: cart,
    run: (store, user, { mode, ...args }) => store.changeCart(user, args, mode),
  },
  {
    name: 'clear_cart',
    description: 'Remove all items from the user’s current cart atomically in one call (useful before switching restaurants or starting over). Invalidates any pending checkout preview.',
    inputSchema: empty,
    outputSchema: cart,
    annotations: { destructiveHint: true, idempotentHint: true },
    run: (store, user) => store.clearCart(user),
  },
  {
    name: 'set_fulfillment',
    description: 'Switch the cart between DELIVERY and DINE_IN pre-order. For DINE_IN, provide an exact future ISO dine_in_at timestamp (at least 10 minutes ahead, within 7 days) and optional party_size (1–20). Invalidates any pending preview.',
    inputSchema: schemas.fulfillment,
    outputSchema: cart,
    annotations: { idempotentHint: true },
    run: (store, user, args) => store.setCartFulfillment(user, args),
  },
  {
    name: 'view_cart',
    description: 'Inspect the current cart (items, total, max_total, version, fulfillment_mode, dine_in_at, party_size) before making relative edits or answering cart questions. Set include_usual=true to also fetch the user’s most frequently ordered eligible dish from past non-cancelled orders.',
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
    name: 'create_group_invite',
    description: 'Create a shareable zero-signup group chat & cart invite link (valid 24 hours) for the restaurant currently in the cart. Friends open the link, enter their name once, chat live, and add eligible dishes enforcing the host’s diet, allergen, and budget guardrails. Only the host can place the order. Call add_to_cart first if the cart is empty.',
    inputSchema: z.strictObject({
      title: z.string().trim().min(1).max(80).optional(),
    }),
    outputSchema: z.strictObject({
      invite_url: z.string(),
      expires_at: z.iso.datetime(),
      restaurant_id: schemas.restaurantId,
      restaurant: z.string(),
      city: z.enum(schemas.cities),
      conversation_id: schemas.orderId,
      no_signup_required: z.literal(true),
    }),
    run: (store, user, args, ctx) => {
      const invite = store.createCollaborativeInvite(user, args.title);
      const origin = (ctx?.baseUrl || process.env.PUBLIC_URL || 'https://twiggy.adityavaish.dev').replace(/\/$/, '');
      return {
        invite_url: `${origin}/shared.html#${invite.key}`,
        expires_at: invite.expires_at,
        restaurant_id: invite.restaurant_id,
        restaurant: invite.restaurant,
        city: invite.city,
        conversation_id: invite.conversation_id,
        no_signup_required: true,
      };
    },
  },
  {
    name: 'preview_order',
    description: 'Generate an itemized checkout preview with total (INR), delivery or Dine-In prep-only ETA, and a single-use 5-minute confirmation_id. Always show this preview clearly and wait for explicit user approval before calling place_order.',
    inputSchema: empty,
    outputSchema: preview,
    run: (store, user) => store.previewOrder(user),
  },
  {
    name: 'place_order',
    description: 'Place the previewed order ONLY after the user explicitly confirms the current preview. Pass an idempotency_key to prevent duplicate orders on retry. If status="RECONFIRM_REQUIRED" (orders > ₹2,000), show the total, ask for a second yes, and call again with the new confirmation_id.',
    inputSchema: schemas.place,
    outputSchema: placeResult,
    annotations: { destructiveHint: true },
    run: (store, user, args) => store.placeOrder(user, args.confirmation_id, args.idempotency_key ?? null),
  },
  {
    name: 'track_order',
    description: 'Get live status, payment summary (method, status, transaction_id), Dine-In schedule (if any), and assigned delivery_agent GPS/name/phone/distance for one of your orders.',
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
    description: 'Read the user’s saved city, diet, allergens, budget (null means Any / no default limit), address, and whether preferences_set is true. Ask the user to confirm or update preferences if preferences_set is false.',
    inputSchema: empty,
    outputSchema: z.strictObject({
      city: z.enum(schemas.cities),
      diet: z.enum(['any', 'veg', 'jain', 'eggetarian', 'nonveg']),
      allergens: z.array(z.string()),
      budget: z.number().int().nullable(),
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
    description: 'Save or update the user’s city, diet ("any", "veg", "jain", "eggetarian", or "nonveg"), allergens (aliases like peanuts/milk normalized), budget (positive INR integer or null for Any), or delivery address. Preserves saved addresses and clears incompatible cart items.',
    inputSchema: schemas.profilePatch.pick({ city: true, diet: true, allergens: true, budget: true, address: true }),
    outputSchema: z.strictObject({
      city: z.enum(schemas.cities),
      diet: z.enum(['any', 'veg', 'jain', 'eggetarian', 'nonveg']),
      allergens: z.array(z.string()),
      budget: z.number().int().nullable(),
      address: schemas.address,
      preferences_set: z.boolean(),
    }),
    annotations: { idempotentHint: true },
    run: (store, user, args) => {
      const city = args.city ?? user.city;
      const [lat, lng] = cityCenters[city];
      const next = {
        city,
        diet: args.diet ?? user.diet,
        allergens: args.allergens ?? user.allergens,
        budget: args.budget === undefined ? user.budget : args.budget,
        address: args.address ?? (city !== user.city ? { label: `${city} city center`, lat, lng } : user.address),
        ...(user.saved_addresses && { saved_addresses: user.saved_addresses }),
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

const errorHints = {
  EMPTY_CART: 'Search restaurants and add at least one dish before calling preview_order.',
  OVER_BUDGET: 'Suggest a lower-priced dish, reduce quantity, or ask the user if they want to raise their budget.',
  RESTAURANT_MISMATCH: 'A cart holds one restaurant only. Ask whether to call clear_cart first or pick from the current restaurant.',
  CART_VERSION_CONFLICT: 'Call view_cart to get the latest cart version, then retry the edit once.',
  INVALID_CONFIRMATION: 'Call preview_order to generate a fresh confirmation_id, show it to the user, and ask for confirmation.',
  INVALID_DINE_IN_TIME: 'Call set_fulfillment with a valid ISO dine_in_at timestamp at least 10 minutes ahead and within 7 days, or switch mode to DELIVERY.',
  DIET_MISMATCH: 'Explain the conflict and search for eligible alternatives matching the user’s diet.',
  ALLERGEN_MATCH: 'Do not add this dish. Offer allergen-safe alternatives from get_menu.',
  UNVERIFIED_ALLERGEN: 'Never assume unlabelled dishes are safe. Inform the user and offer a verified alternative.',
  RESTAURANT_CLOSED: 'Search for open restaurants with search_restaurants instead.',
  RESTAURANT_NOT_FOUND: 'Use search_restaurants first to get a valid open restaurant_id in the user’s active city.',
  ORDER_NOT_FOUND: 'Check the order_id from the placed order response; only orders belonging to this account can be accessed.',
  TOO_LATE_TO_CANCEL: 'Explain that the order has already left for delivery and cannot be cancelled.',
};

export function createMcpServer(store, user, ctx = {}) {
  const server = new McpServer(
    { name: 'twiggy', version: '0.1.0' },
    {
      instructions: 'Twiggy food-ordering assistant. Recommended flow: check get_profile if preferences may be unset -> search_restaurants -> get_menu -> add_to_cart -> preview_order -> wait for explicit user approval -> place_order. Use create_group_invite when the user wants a shareable link so friends can add items to the cart without signing up. Never invent dish IDs, prices, or order IDs. Always respect next_step hints on errors.',
    },
  );
  for (const { name, run, ...config } of tools) {
    server.registerTool(name, config, args => {
      let result;
      let isError = false;
      try {
        result = run(store, user, args, ctx);
      } catch (error) {
        isError = true;
        if (error instanceof CommerceError) {
          result = {
            code: error.code,
            message: error.message,
            ...(errorHints[error.code] && { next_step: errorHints[error.code] }),
          };
        } else {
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
    const baseUrl = (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    const server = createMcpServer(store, req.user, { baseUrl });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true, sessionIdGenerator: undefined });
    res.on('close', () => server.close().catch(() => console.error('MCP transport close failed')));
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
}
