export function buildOpenApiSpec(origin = 'https://twiggy.adityavaish.dev') {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Twiggy Genie API & MCP Server',
      version: '0.1.0',
      description: 'AI-assisted food ordering REST API, Dine-In pre-order engine, demo online payment gateway, geo-matched Delivery Partner API, OAuth 2.1 PKCE server, and 13-tool Streamable HTTP MCP server.',
    },
    servers: [{ url: origin }],
    tags: [
      { name: 'System', description: 'Health check and city metadata' },
      { name: 'Auth', description: 'Customer authentication and Google OAuth 2.0' },
      { name: 'Profile & Addresses', description: 'Saved preferences and multi-address book' },
      { name: 'Discovery & Weather', description: 'City-bounded restaurants, menus, and Open-Meteo suggestions' },
      { name: 'Cart & Dine-In', description: 'Single-restaurant cart with optimistic locking and Dine-In scheduling' },
      { name: 'Orders & Invoices', description: 'Checkout preview, idempotent placement, SSE tracking, invoices, and cancel' },
      { name: 'Demo Payments', description: 'Mock online gateway (UPI / Card / Net Banking) via PaymentService' },
      { name: 'Genie & Sharing', description: 'SSE AI assistant and zero-signup collaborative shared chat/cart' },
      { name: 'Notifications', description: 'Web Push VAPID subscriptions and test alerts' },
      { name: 'Rider Portal', description: 'Isolated delivery partner auth and geo-matched pickup workflow (riderstwiggy)' },
      { name: 'MCP & OAuth 2.1', description: '13-tool Streamable HTTP MCP endpoint and PKCE authorization' },
    ],
    paths: {
      '/health': { get: { tags: ['System'], summary: 'Health check', security: [], responses: { 200: { description: '{ status: "ok" }' } } } },
      '/api/cities': { get: { tags: ['System'], summary: 'Supported cities & coordinates', security: [], responses: { 200: { description: 'City centers map and demo flag' } } } },
      '/api/openapi.json': { get: { tags: ['System'], summary: 'OpenAPI 3.1 specification', security: [], responses: { 200: { description: 'This specification' } } } },

      '/api/auth/signup': { post: { tags: ['Auth'], summary: 'Create customer account', security: [], responses: { 201: { description: 'Session cookie or bearer token' } } } },
      '/api/auth/login': { post: { tags: ['Auth'], summary: 'Sign in with email & password', security: [], responses: { 200: { description: 'Session cookie or bearer token' } } } },
      '/api/auth/logout': { post: { tags: ['Auth'], summary: 'Revoke active session', responses: { 204: { description: 'Signed out' } } } },
      '/api/auth/google/status': { get: { tags: ['Auth'], summary: 'Check if Google OAuth is enabled', security: [], responses: { 200: { description: '{ enabled: boolean }' } } } },
      '/api/auth/google': { get: { tags: ['Auth'], summary: 'Start Google OAuth 2.0 sign-in', security: [], responses: { 302: { description: 'Redirect to Google' } } } },

      '/api/profile': {
        get: { tags: ['Profile & Addresses'], summary: 'Get active user profile', responses: { 200: { description: 'User profile & saved addresses' } } },
        put: { tags: ['Profile & Addresses'], summary: 'Replace user profile', responses: { 200: { description: 'Updated profile' } } },
        patch: { tags: ['Profile & Addresses'], summary: 'Partially update profile (preserves saved addresses)', responses: { 200: { description: 'Updated profile' } } },
      },
      '/api/profile/addresses': {
        get: { tags: ['Profile & Addresses'], summary: 'List saved addresses', responses: { 200: { description: 'Saved address array' } } },
        post: { tags: ['Profile & Addresses'], summary: 'Add saved address (max 20)', responses: { 201: { description: 'Updated address book' } } },
      },
      '/api/profile/addresses/{index}': {
        put: { tags: ['Profile & Addresses'], summary: 'Edit saved address (syncs active label if matching)', responses: { 200: { description: 'Updated address book' } } },
        delete: { tags: ['Profile & Addresses'], summary: 'Remove saved address by index', responses: { 200: { description: 'Updated address book' } } },
      },
      '/api/agent-tokens': {
        get: { tags: ['Profile & Addresses'], summary: 'List active MCP/OAuth tokens', responses: { 200: { description: 'Token metadata (no secrets)' } } },
        post: { tags: ['Profile & Addresses'], summary: 'Create personal MCP Bearer token', responses: { 201: { description: 'Token value (shown once)' } } },
      },
      '/api/agent-tokens/{id}': { delete: { tags: ['Profile & Addresses'], summary: 'Revoke MCP/OAuth token', responses: { 204: { description: 'Revoked' } } } },

      '/api/restaurants/search': { post: { tags: ['Discovery & Weather'], summary: 'Search open restaurants (sort_by: eta | rating | distance)', responses: { 200: { description: 'Matching restaurants with distance_km' } } } },
      '/api/restaurants/{id}/menu': {
        get: { tags: ['Discovery & Weather'], summary: 'Get filtered eligible menu for restaurant', responses: { 200: { description: 'Eligible dishes with exact ETAs' } } },
        post: { tags: ['Discovery & Weather'], summary: 'Get filtered menu with JSON body filters', responses: { 200: { description: 'Eligible dishes with exact ETAs' } } },
      },
      '/api/weather': { get: { tags: ['Discovery & Weather'], summary: 'Live Open-Meteo weather & IST meal suggestion', responses: { 200: { description: 'Cuisine recommendation & temperature' } } } },

      '/api/cart': {
        get: { tags: ['Cart & Dine-In'], summary: 'Fetch current cart with version & fulfillment mode', responses: { 200: { description: 'Cart state' } } },
        delete: { tags: ['Cart & Dine-In'], summary: 'Clear all cart items atomically', responses: { 200: { description: 'Empty cart' } } },
      },
      '/api/cart/items': {
        post: { tags: ['Cart & Dine-In'], summary: 'Add item (enforces diet, allergen, closed & max_total)', responses: { 200: { description: 'Updated cart' } } },
        put: { tags: ['Cart & Dine-In'], summary: 'Set exact quantity (0 removes) with expected_version', responses: { 200: { description: 'Updated cart' }, 409: { description: 'CART_VERSION_CONFLICT' } } },
      },
      '/api/cart/fulfillment': {
        put: { tags: ['Cart & Dine-In'], summary: 'Switch DELIVERY / DINE_IN (dine_in_at >= 10m, party_size 1-20)', responses: { 200: { description: 'Updated cart' } } },
      },

      '/api/orders/preview': { post: { tags: ['Orders & Invoices'], summary: 'Generate preview & single-use 5-min confirmation_id', responses: { 200: { description: 'Checkout preview' } } } },
      '/api/orders': {
        get: { tags: ['Orders & Invoices'], summary: 'List user orders (latest 30)', responses: { 200: { description: 'Order list with payment & rider info' } } },
        post: { tags: ['Orders & Invoices'], summary: 'Place order (idempotency_key; 2nd check > ₹2,000)', responses: { 200: { description: 'PLACED or RECONFIRM_REQUIRED' } } },
      },
      '/api/orders/{id}': { get: { tags: ['Orders & Invoices'], summary: 'Track order status, payment, and delivery agent', responses: { 200: { description: 'Order view' } } } },
      '/api/orders/{id}/events': { get: { tags: ['Orders & Invoices'], summary: 'Live SSE order status stream', responses: { 200: { description: 'text/event-stream' } } } },
      '/api/orders/{id}/invoice': { get: { tags: ['Orders & Invoices'], summary: 'Printable HTML/PDF invoice (owner cookie or Bearer)', responses: { 200: { description: 'text/html invoice' } } } },
      '/api/orders/{id}/cancel': { post: { tags: ['Orders & Invoices'], summary: 'Cancel before OUT_FOR_DELIVERY', responses: { 200: { description: 'Cancelled order' } } } },

      '/api/payments/banks': { get: { tags: ['Demo Payments'], summary: 'List demo net-banking options', responses: { 200: { description: 'Bank list' } } } },
      '/api/payments/sessions': { post: { tags: ['Demo Payments'], summary: 'Create demo payment session (server-computed amount)', responses: { 200: { description: 'Payment session or RECONFIRM_REQUIRED' } } } },
      '/api/payments/sessions/{id}': { get: { tags: ['Demo Payments'], summary: 'Fetch payment session state', responses: { 200: { description: 'Payment session' } } } },
      '/api/payments/sessions/{id}/process': { post: { tags: ['Demo Payments'], summary: 'Process simulated UPI / Card / Net Banking payment', responses: { 200: { description: 'SUCCESS or FAILED session' } } } },
      '/api/payments/sessions/{id}/cancel': { post: { tags: ['Demo Payments'], summary: 'Cancel payment session (keeps cart intact)', responses: { 200: { description: 'CANCELLED session' } } } },

      '/api/genie/chat': { post: { tags: ['Genie & Sharing'], summary: 'Send chat turn to Genie (SSE stream)', responses: { 200: { description: 'text/event-stream' } } } },
      '/api/genie/conversations': {
        get: { tags: ['Genie & Sharing'], summary: 'List saved conversations', responses: { 200: { description: 'Conversation list' } } },
        post: { tags: ['Genie & Sharing'], summary: 'Start new conversation', responses: { 201: { description: 'Conversation record' } } },
      },
      '/api/genie/conversations/{id}/share': {
        post: { tags: ['Genie & Sharing'], summary: 'Create 24h read-only or collaborative share link', responses: { 200: { description: '{ key, expires_at, allow_group }' } } },
        delete: { tags: ['Genie & Sharing'], summary: 'Revoke share link', responses: { 204: { description: 'Revoked' } } },
      },
      '/api/shared': { get: { tags: ['Genie & Sharing'], summary: 'Read shared chat & live group cart (X-Twiggy-Share)', security: [], responses: { 200: { description: 'Snapshot & optional group menu' } } } },
      '/api/shared/messages': { post: { tags: ['Genie & Sharing'], summary: 'Post guest chat message (no signup)', security: [], responses: { 201: { description: 'Updated shared view' } } } },
      '/api/shared/items': { post: { tags: ['Genie & Sharing'], summary: 'Add eligible guest dish (enforces host guardrails)', security: [], responses: { 201: { description: 'Updated shared view' } } } },

      '/api/notifications/config': { get: { tags: ['Notifications'], summary: 'VAPID public key & subscription state', responses: { 200: { description: 'Push configuration' } } } },
      '/api/notifications/subscribe': {
        post: { tags: ['Notifications'], summary: 'Save HTTPS Web Push subscription', responses: { 200: { description: 'Device count' } } },
        delete: { tags: ['Notifications'], summary: 'Remove push subscription', responses: { 200: { description: 'Device count' } } },
      },
      '/api/notifications/test': { post: { tags: ['Notifications'], summary: 'Send test Web Push notification', responses: { 200: { description: '{ sent: number }' } } } },

      '/api/rider/signup': { post: { tags: ['Rider Portal'], summary: 'Register delivery partner (RIDER_HOST)', security: [], responses: { 201: { description: 'Isolated twiggy_rider_session cookie' } } } },
      '/api/rider/login': { post: { tags: ['Rider Portal'], summary: 'Sign in delivery partner', security: [], responses: { 200: { description: 'Isolated twiggy_rider_session cookie' } } } },
      '/api/rider/me': { get: { tags: ['Rider Portal'], summary: 'Get active rider profile & pickup zone', responses: { 200: { description: 'Rider record' } } } },
      '/api/rider/location': { patch: { tags: ['Rider Portal'], summary: 'Update GPS, city, radius & availability', responses: { 200: { description: 'Updated rider record' } } } },
      '/api/rider/orders/available': { get: { tags: ['Rider Portal'], summary: 'List unassigned delivery orders within GPS radius (skips Dine-In)', responses: { 200: { description: 'Closest-first order list' } } } },
      '/api/rider/orders/{id}/accept': { post: { tags: ['Rider Portal'], summary: 'Atomically claim order pickup', responses: { 200: { description: 'Assignment' }, 409: { description: 'ORDER_ALREADY_CLAIMED or DINE_IN_ORDER' } } } },
      '/api/rider/orders/{id}/status': { post: { tags: ['Rider Portal'], summary: 'Advance PICKED_UP -> OUT_FOR_DELIVERY -> DELIVERED', responses: { 200: { description: 'Updated assignment & customer push' } } } },

      '/mcp': {
        post: {
          tags: ['MCP & OAuth 2.1'],
          summary: 'Streamable HTTP MCP server (13 typed tools)',
          description: 'Tools: get_profile, update_profile, search_restaurants, get_menu, view_cart, add_to_cart, clear_cart, set_fulfillment, create_group_invite, preview_order, place_order, track_order, cancel_order.',
          responses: { 200: { description: 'JSON-RPC 2.0 MCP response' }, 401: { description: 'Bearer token required' } },
        },
      },
      '/.well-known/oauth-authorization-server': { get: { tags: ['MCP & OAuth 2.1'], summary: 'OAuth 2.1 metadata discovery', security: [], responses: { 200: { description: 'RFC 8414 metadata' } } } },
      '/oauth/register': { post: { tags: ['MCP & OAuth 2.1'], summary: 'Dynamic client registration (https/loopback http only)', security: [], responses: { 201: { description: 'Client record' } } } },
      '/oauth/authorize': { get: { tags: ['MCP & OAuth 2.1'], summary: 'PKCE S256 login / approval screen', security: [], responses: { 200: { description: 'HTML authorization page' } } } },
      '/oauth/token': { post: { tags: ['MCP & OAuth 2.1'], summary: 'Exchange auth code (supports body & Basic client_id)', security: [], responses: { 200: { description: 'Bearer access_token' } } } },
    },
  };
}
