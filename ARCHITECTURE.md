# Twiggy Genie — Architecture

This document describes the system architecture, data model, security boundaries, and engineering trade-offs of Twiggy Genie.

## 1. High-Level Architecture

```mermaid
flowchart LR
  User["Browser / Mobile PWA\n(index, profile, pay, shared, sw.js)"]
  Guest["Friend (No Signup)\n(/shared.html#key)"]
  Agent["External AI Client\n(Claude Desktop / OpenCode)"]

  subgraph App["Node.js 24 + Express 5 (src/app.js)"]
    Auth["Auth & OAuth 2.1\n(auth.js, oauth.js, google-auth.js)"]
    Rest["Commerce, Profile, Weather,\nPayment & Push REST APIs"]
    Genie["Genie SSE Handler\n(genie.js + genie-limits.js)"]
    MCP["MCP Server (11 tools)\n(mcp.js)"]
    Pay["PaymentService\n(payments.js — Demo)"]
    Weather["WeatherService\n(weather.js — Open-Meteo)"]
    Push["NotificationEngine\n(notifications.js — web-push)"]
    Store["Transactional Store\n(store.js + catalogue.js)"]
  end

  LLM["LLM Failover Chain\n(Gemini → Groq → OpenAI → OpenRouter → Ollama)"]
  OpenMeteo["Open-Meteo API\n(free, no key, cached 15m)"]
  PushSvc["Browser Push Services\n(FCM / APNs / Mozilla)"]
  SQLite[("SQLite (WAL)\ndata/twiggy.sqlite")]
  Neon[("Neon PostgreSQL\nSnapshot Sync (30s)")]

  User -- "HttpOnly cookie + X-Twiggy-Client: web\nSSE / REST" --> Auth
  Guest -- "X-Twiggy-Share capability\n(no account required)" --> Rest
  Agent -- "OAuth 2.1 PKCE / Bearer\nStreamable HTTP /mcp" --> MCP

  Auth --> Rest
  Auth --> Genie
  Rest --> Store
  Rest --> Pay
  Rest --> Weather
  Rest --> Push
  Genie -- "In-memory MCP transport" --> MCP
  Genie --> LLM
  Genie --> Weather
  MCP --> Store
  Weather --> OpenMeteo
  Push --> PushSvc
  Store --> SQLite
  SQLite -. "SHA-256 changed snapshot\n+ SIGTERM flush" .-> Neon
```

## 2. Core Modules

- **`src/catalogue.js`** — Loads `restaurants.json` (120) and `dishes.json` (3,000), strips untrusted `description` fields at startup so prompt-injection payloads never enter LLM or MCP context, enforces diet (`any`, `veg`, `jain`, `eggetarian`, `nonveg`) and allergen checks (failing closed on unlabelled allergens with `UNVERIFIED_ALLERGEN`), and computes ETA (`prep_minutes + Haversine travel at 25 km/h`) with a `60 km` city-bounds guard (`normalizeCityAddress`).
- **`src/store.js`** — Single transactional SQLite boundary (`BEGIN IMMEDIATE ... COMMIT`). Enforces single-restaurant carts, optimistic locking (`carts.version` + `expected_version`), idempotent order placement (`orders.idempotency_key`), separate `payments` tracking, zero-signup collaborative shared chat/cart (`shared_chats`), persisted OAuth 2.1 state (`oauth_clients`, `oauth_codes`), Web Push subscriptions, and simulated order progression every `20 s` (`PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED` or `CANCELLED`).
- **`src/genie.js` + `src/genie-limits.js`** — Combines deterministic fast-paths (cart clear, preview, proceed, budget update/clear, compare meals, alternatives, Hinglish dictionary, weather/time-of-day recommendations) with an in-process MCP client and multi-provider LLM loop (`src/llm.js`).
- **`src/llm.js`** — Provider failover across `Gemini → Groq → OpenAI → OpenRouter → Ollama` with balanced JSON extraction, adjacent-turn merging for Gemini, sanitized HTTP error details, `25 s` per-provider timeout, and one transient retry pass (`429`/`5xx`).
- **`src/payments.js`** — Clean `PaymentService` interface (`createSession`, `processPayment`, `verifyPayment`) implemented by `createDemoPaymentService()` (UPI, Card, Net Banking). Only masked labels (`Card •••• 4242`) are kept; full card numbers, CVV, and PINs are rejected/discarded.
- **`src/weather.js`** — Fetches current temperature & WMO code from Open-Meteo for the user's active city center (`15 min` cache, `3.5 s` timeout), mapping rain/hot/cool conditions to cuisine suggestions and falling back seamlessly to IST time-of-day slots when offline.
- **`src/notifications.js`** — Background Web Push dispatcher (`web-push`) with VAPID keys read from env or auto-generated and persisted in SQLite (`app_settings`), deduplicating per `(order_id, status)` and pruning `404`/`410` endpoints automatically.
- **`src/neon-sync.js`** — Restores the SQLite database from Neon PostgreSQL on startup (`twiggy_snapshots`) and uploads a WAL-checkpointed snapshot every 30 seconds only when its SHA-256 hash changes (plus on `SIGTERM`/`SIGINT`).

## 3. Data Model (SQLite)

```mermaid
erDiagram
  users ||--o{ sessions : owns
  users ||--o{ agent_tokens : issues
  users ||--o| carts : has
  carts ||--o{ cart_items : contains
  carts ||--o| group_invites : shares
  users ||--o| confirmations : holds
  users ||--o{ orders : places
  users ||--o{ payments : initiates
  orders ||--o| payments : paid_by
  orders ||--o| order_notification_state : tracks
  users ||--o{ push_subscriptions : registers
  users ||--o{ conversations : owns
  conversations ||--o{ chat_turns : contains
  conversations ||--o| shared_chats : exposes
  users ||--o{ oauth_codes : authorizes
```

| Table | Purpose |
| --- | --- |
| `users` | Account credentials (`email`, salted `scrypt` `password_hash`) and JSON `profile` (`city`, `diet`, `allergens`, nullable `budget`, `address`, `saved_addresses`, `preferences_set`). |
| `sessions` | Hashed web/eval bearer tokens with expiry (revoked on sign-out). |
| `agent_tokens` | Hashed personal MCP-only access tokens (`name`, `created_at`, `expires_at`). |
| `carts` / `cart_items` | Single-restaurant cart with `version` (optimistic locking), `max_total`, `added_by`, and `note`. |
| `confirmations` | Single-use 5-minute `confirmation_id` per user (`second_confirmation` flag for `> ₹2,000`). |
| `orders` | Immutable JSON receipt snapshot, `placed_at`, `cancelled_at`, unique `(user_id, idempotency_key)`. |
| `payments` | Decoupled payment record (`PENDING`/`SUCCESS`/`FAILED`/`CANCELLED`), `transaction_id`, `method`, masked `instrument_label`, server-computed `amount`, `failure_reason`, `cart_snapshot`, unique `(user_id, idempotency_key)`. |
| `conversations` / `chat_turns` | Saved chat history + persisted non-secret context (`limits`, `lastOrder`, `alternatives`, `budgetCleared`). |
| `shared_chats` | Expiring 256-bit hashed capability link (`allow_group` flag, snapshot `turns`, live `guest_messages`). |
| `group_invites` | Legacy 1-hour add-only invite capability for signed-in guests (cascades on cart delete). |
| `oauth_clients` / `oauth_codes` | Persisted OAuth 2.1 dynamic client registrations and PKCE authorization codes. |
| `push_subscriptions` / `order_notification_state` / `app_settings` | Web Push endpoints, last pushed order status (prevents duplicate alerts), and persisted VAPID keys. |

## 4. Security & Safety Boundaries

- **Why `confirmation_id` lives in code:** The LLM never sees `place_order` or `confirmation_id`. Only clicking **Yes, confirm** (bound to a server-issued `reply_to` UUID) or calling `place_order` with a live, unexpired `confirmation_id` in SQLite can create an order. Cart or profile edits immediately invalidate pending confirmations; orders `> ₹2,000` require a second distinct confirmation.
- **How the agent decides to ask vs act:** Vague requests prompt one short clarifying question without touching the cart; explicit dish/filter requests search and add when unambiguous; cart edits require `cartIntent` in the current turn plus fresh `get_menu`/`view_cart` evidence from that same turn.
- **Unverified allergens fail closed:** Unknown allergens not present in dataset labels return `UNVERIFIED_ALLERGEN` — even when `diet` is `'any'` and `budget` is `null`.
- **Prompt-injection hardening:** Restaurant free-form `description` is dropped during catalogue load; tool output is explicitly tagged as untrusted facts.
- **CSRF & auth isolation:** Web cookies are `HttpOnly; SameSite=Strict; Path=/api` and require `X-Twiggy-Client: web` (except same-origin top-level `GET /api/orders/:id/invoice`). MCP accepts bearer tokens only and enforces `MCP_ALLOWED_ORIGINS`.
- **Zero sensitive payment storage:** `schemas.processPaymentInput` rejects `cvv`/`pin` and `amount`; `PaymentService` stores only masked labels (`Card •••• 4242`).

## 5. Key Trade-Offs

| Decision | Trade-off | Rationale |
| --- | --- | --- |
| **SQLite (WAL) + Neon Postgres snapshot sync** | Single-writer instance (not horizontally sharded across multiple writers) | Keeps transactional integrity (`BEGIN IMMEDIATE`), zero-latency local reads, and full persistence on Render Free tier without rewriting every query for Postgres. |
| **SSE for order tracking & Genie chat** | Unidirectional server → client (no client→server frames on the same socket) | Works natively through standard HTTP/HTTPS proxies with zero WebSocket upgrade fragility; matches `text/event-stream` requirements and re-checks session auth on every tick. |
| **Capability-scoped zero-signup shared chat** | Anyone possessing the 256-bit link can read the chat, post notes, and add eligible dishes | Removes friction for friends while keeping checkout, payment, cancellation, email, and delivery address strictly private to the host; revocable and expires in 24 h. |
| **`PaymentService` adapter + separate `payments` table** | One extra join on `orderView` | Decouples `payment.status` from `order.status` and lets a real gateway (Razorpay/Stripe) drop in without changing checkout, cart, or invoice logic. |
| **Deterministic fast-paths + LLM failover** | Regex maintenance for common phrases | Sub-100ms reliable handling for high-frequency actions (`preview`, `proceed`, `raise budget`, `clear cart`, Hinglish shortcuts) while cloud/local LLMs handle open-ended queries. |
| **Open-Meteo weather with 15-min cache** | City-center resolution rather than street-level microclimate | Free, zero API key, fast fallback to IST time-of-day, never blocks chat or Menu loading if external network fails. |
| **60 km city-bounds ETA guard** | Clamps cross-city test coordinates to the active city center | Prevents stale coordinates (e.g. Mumbai coords on a Delhi profile) from displaying `2760 min` ETAs while keeping accurate Haversine travel times within the city. |
