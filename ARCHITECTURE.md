# Twiggy Genie — Architecture

This document describes the system architecture, data model, security boundaries, and engineering trade-offs of **Twiggy Genie**. For MCP client setup instructions (`agy`, Claude Desktop, OpenCode, Cursor, MCP Inspector), see [MCP_SETUP.md](MCP_SETUP.md).

## 1. High-Level System Architecture

![Twiggy Genie System Architecture](docs/images/architecture-diagram.jpg)

## 2. Core Modules

- **`src/catalogue.js`** — Loads `restaurants.json` (120) and `dishes.json` (3,000), strips untrusted `description` fields at startup so prompt-injection payloads never enter LLM or MCP context, enforces diet (`any`, `veg`, `jain`, `eggetarian`, `nonveg`) and allergen checks (failing closed on unlabelled allergens with `UNVERIFIED_ALLERGEN`), supports `sort_by: 'eta' | 'rating' | 'distance'` with `distance_km`, and computes ETA (`prep_minutes + Haversine travel at 25 km/h`) with a `60 km` city-bounds guard (`normalizeCityAddress`).
- **`src/store.js`** — Single transactional SQLite boundary (`BEGIN IMMEDIATE ... COMMIT`). Enforces single-restaurant carts, optimistic locking (`carts.version` + `expected_version`), Delivery & Dine-In pre-orders (`fulfillment_mode`, `dine_in_at`, `party_size`), idempotent order placement (`orders.idempotency_key`), separate `payments` tracking, zero-signup collaborative shared chat/cart (`shared_chats` + `createCollaborativeInvite`), isolated rider accounts & atomic claims (`rider_assignments`), persisted OAuth 2.1 state (`oauth_clients`, `oauth_codes`), Web Push subscriptions, and simulated order progression every `20 s`.
- **`src/mcp.js`** — Stateless Streamable HTTP MCP server exposing **13 typed tools** with strict Zod input/output schemas, `next_step` error recovery hints, allergen alias normalization via `schemas.profilePatch`, `saved_addresses` preservation, and zero exposure of friend phone numbers or payment credentials.
- **`src/oauth.js`** — OAuth 2.1 PKCE (`S256`) authorization server with dynamic client registration (restricted to `https:` or loopback `http:`), rate limiting (`30 req/min`), `Origin`/`Sec-Fetch-Site` CSRF checks, and RFC 6749 `Authorization: Basic` + trimmed-code support for Go `oauth2` clients (`agy` CLI).
- **`src/rider-auth.js`** — Completely isolated delivery partner auth (`twiggy_rider_session`, `HttpOnly; SameSite=Strict; Path=/api/rider`), `X-Twiggy-Rider-Account` tab-mismatch protection (`409 ACCOUNT_CHANGED`), strict city + service-radius Haversine matching, atomic pickup claim, and live GPS propagation into customer SSE timelines and Web Push alerts.
- **`src/genie.js` + `src/genie-limits.js`** — Deterministic fast-paths (cart clear, preview, proceed, budget update/clear, Dine-In clickable card, compare meals, alternatives, Hinglish dictionary, weather/time-of-day suggestions) paired with an in-process MCP client and multi-provider LLM loop (`src/llm.js`).
- **`src/llm.js`** — Failover across `Gemini → Groq → OpenAI → OpenRouter → Ollama` with balanced JSON extraction, adjacent-turn merging for Gemini, sanitized HTTP error details, `25 s` per-provider timeout, and one transient retry pass (`429`/`5xx`).
- **`src/payments.js`** — Clean `PaymentService` adapter (`createSession`, `processPayment`, `verifyPayment`) implemented by `createDemoPaymentService()` (UPI, Card, Net Banking). Stores masked labels only (`Card •••• 4242`); rejects `amount`, `cvv`, and `pin`.
- **`src/weather.js`** — Open-Meteo current weather per city center (`15 min` cache, `3.5 s` timeout, zero API key) with IST time-of-day fallback.
- **`src/notifications.js`** — Background Web Push dispatcher (`web-push`) with env or SQLite-persisted VAPID keys (`app_settings`), deduplicating per `(order_id, status:riderId:riderStatus)` and pruning `404`/`410` endpoints.
- **`src/neon-sync.js`** — Restores SQLite from Neon PostgreSQL on startup (`twiggy_snapshots`) and uploads WAL-checkpointed snapshots every `30 s` only when SHA-256 changes (plus on `SIGTERM`/`SIGINT`).

## 3. Data Model (20 SQLite Tables)

![Twiggy Genie Data Model](docs/images/data-model-diagram.svg)

| Table | Purpose |
| --- | --- |
| `users` | Account credentials (`email`, salted `scrypt` `password_hash`) and JSON `profile` (`city`, `diet`, `allergens`, nullable `budget`, `address`, `saved_addresses`, `preferences_set`). |
| `sessions` | Hashed customer web/eval bearer tokens with expiry (revoked on sign-out). |
| `agent_tokens` | Hashed personal & OAuth MCP-only access tokens (`name`, `created_at`, `expires_at`). |
| `oauth_clients` / `oauth_codes` | Persisted OAuth 2.1 dynamic client registrations and single-use PKCE authorization codes. |
| `carts` / `cart_items` | Single-restaurant cart with `version`, `max_total`, `fulfillment_mode`, `dine_in_at`, `party_size`, `added_by`, and `note`. |
| `confirmations` | Single-use 5-minute `confirmation_id` per user (`second_confirmation` flag for `> ₹2,000`). |
| `orders` | Immutable JSON receipt snapshot, `placed_at`, `cancelled_at`, unique `(user_id, idempotency_key)`. |
| `payments` | Decoupled payment record (`PENDING`/`SUCCESS`/`FAILED`/`CANCELLED`), `transaction_id`, `method`, masked `instrument_label`, server-computed `amount`, `failure_reason`, `cart_snapshot`. |
| `conversations` / `chat_turns` | Saved chat history + non-secret context (`limits`, `lastOrder`, `alternatives`, `budgetCleared`). |
| `shared_chats` | Expiring 256-bit hashed capability link (`allow_group` flag, snapshot `turns`, live `guest_messages`). |
| `group_invites` | Legacy 1-hour add-only invite capability for signed-in guests (cascades on cart delete). |
| `riders` / `rider_sessions` / `rider_assignments` | Isolated Delivery Partner profiles, sessions, geo-matched atomic order claims, and live GPS coordinates. |
| `push_subscriptions` / `order_notification_state` / `app_settings` | Web Push endpoints, deduplicated notification state, and auto-generated VAPID keys. |

## 4. Security & Safety Boundaries

- **Why `confirmation_id` lives in code:** The LLM never sees `place_order`, `confirmation_id`, or `create_group_invite`. Only clicking **Yes, confirm** (bound to a server-issued `reply_to` UUID) or calling `place_order` from an authenticated MCP client with a live SQLite `confirmation_id` can place an order. Cart or profile edits immediately invalidate pending confirmations; orders `> ₹2,000` require a second distinct confirmation.
- **How the agent decides to ask vs act:** Vague requests prompt one short clarifying question without touching the cart; explicit dish/filter requests search and add when unambiguous; cart edits require `cartIntent` in the current turn plus fresh `get_menu`/`view_cart` evidence from that same turn.
- **Unverified allergens fail closed:** Unknown allergens not present in dataset labels return `UNVERIFIED_ALLERGEN` — even when `diet` is `'any'` and `budget` is `null`.
- **Prompt-injection hardening:** Restaurant free-form `description` is dropped during catalogue load; tool output is explicitly tagged as untrusted facts.
- **Bidirectional host & cookie isolation:**
  - `twiggy_session` (`Path=/api`, `HttpOnly`, `SameSite=Strict`) and `twiggy_rider_session` (`Path=/api/rider`, `HttpOnly`, `SameSite=Strict`) are strictly host-only and non-interchangeable.
  - `RIDER_HOST` (`riderstwiggy.adityavaish.dev`) serves only rider routes/assets and returns `404` for customer & `/mcp` endpoints.
  - `CUSTOMER_HOST` (`twiggy.adityavaish.dev`) returns `404` for `/rider`, `/rider.html`, `/rider.js`, and `/api/rider/*`.
  - Global `Cross-Origin-Opener-Policy: same-origin` plus `Sec-Fetch-Site` and `Origin` host-match CSRF checks block cross-subdomain API calls (`403 CROSS_ORIGIN`).
- **Zero sensitive payment storage:** `schemas.processPaymentInput` rejects `cvv`, `pin`, and `amount`; `PaymentService` persists only masked labels (`Card •••• 4242`).

## 5. Key Trade-Offs

| Decision | Trade-off | Rationale |
| --- | --- | --- |
| **SQLite (WAL) + Neon Postgres snapshot sync** | Single-writer instance | Keeps transactional integrity (`BEGIN IMMEDIATE`), zero-latency local reads, and full persistence on Render Free tier without rewriting every query for Postgres. |
| **SSE for order tracking & Genie chat** | Unidirectional server → client | Works natively through HTTP/HTTPS proxies with zero WebSocket fragility and re-checks session auth on every tick. |
| **Capability-scoped zero-signup shared chat** | Anyone with the 256-bit link can read chat, post notes, and add eligible dishes | Removes friction for friends while keeping checkout, payment, cancellation, email, and address private to the host; revocable and expires in 24 h. |
| **`PaymentService` adapter + separate `payments` table** | One extra join on `orderView` | Decouples `payment.status` from `order.status` and lets a real provider (Razorpay/Stripe) swap in cleanly. |
| **Deterministic fast-paths + LLM failover** | Regex maintenance for common phrases | Sub-100ms reliable handling for high-frequency actions (`preview`, `proceed`, `raise budget`, `clear cart`, Hinglish shortcuts, Dine-In) while LLMs handle open-ended queries. |
| **Open-Meteo weather with 15-min cache** | City-center resolution | Free, zero API key, fast IST time-of-day fallback, never blocks UI loading if offline. |
| **60 km city-bounds ETA guard** | Clamps cross-city coordinates to active city center | Prevents stale cross-city coordinates from producing `2760 min` ETAs while preserving realistic Haversine ETAs within the city. |
| **Prep-only Dine-In ETA & rider exclusion** | Requires exact future arrival timestamp (`≥ 10 min`) | Lets kitchens prepare for arrival without dispatching a delivery partner (`409 DINE_IN_ORDER`). |
