# Twiggy Genie

Twiggy Genie is an AI-assisted food ordering web app and MCP server seeded with **120 restaurants and 3,000 dishes across 6 Indian cities** (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune). It ships with a Commerce REST API, a Streamable HTTP **MCP server** (12 typed tools) with **OAuth 2.1 (PKCE)** and **Continue with Google**, **Dine-In advance pre-orders**, a dedicated **Delivery Partner (Rider) portal** (`riderstwiggy.adityavaish.dev`), a **multi-provider LLM fallback chain**, a **Demo Online Payment Gateway** alongside **Pay on Delivery**, **zero-signup collaborative shared chat & group cart**, **live weather + IST time-of-day suggestions**, **Web Push mobile alerts**, and **Neon PostgreSQL snapshot sync**.

## Live Deployment

- **Web App:** `https://twiggy.adityavaish.dev` (works in incognito with signup, Google Sign-In, or `Try a local demo` when enabled)
- **MCP Server (Streamable HTTP):** `https://twiggy.adityavaish.dev/mcp`
- **OAuth 2.1 Discovery:** `https://twiggy.adityavaish.dev/.well-known/oauth-authorization-server`
- **Health Check:** `https://twiggy.adityavaish.dev/health`
- **Architecture & Data Model:** see [ARCHITECTURE.md](ARCHITECTURE.md)
- **MCP Client Setup Guide:** see [MCP_SETUP.md](MCP_SETUP.md)

## Quick Start (Local)

Requires **Node.js 24+**. Cloud LLM keys are optional — deterministic routing, the Commerce API, MCP tools, Demo Payments, Shared Chat, Weather, and tests all run without any paid key.

```powershell
npm ci
Copy-Item .env.example .env
$env:ENABLE_EVAL_TOKEN = 'true'
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) and run the automated suite with:

```powershell
npm test
```

### Environment Variables (`.env.example`)

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | No | Server listener (`3000` / `127.0.0.1`; set `HOST=0.0.0.0` in containers). |
| `DATABASE_PATH` | No | SQLite path (default `data/twiggy.sqlite`). |
| `DATABASE_URL` | No | Optional Neon PostgreSQL URL for automatic snapshot restore & 30s backup sync. |
| `ENABLE_EVAL_TOKEN` | No | Set `true` only on isolated test/eval instances to enable `POST /api/eval/token` and **Try a local demo**. |
| `TRUST_PROXY_HOPS` | No | Set `1` behind Render / reverse proxies so `req.secure` & rate limits work accurately. |
| `MCP_ALLOWED_ORIGINS` | No | Comma-separated browser origins allowed to call `/mcp`. |
| `LLM_PROVIDERS` | No | Failover order: `gemini,groq,openai,openrouter,ollama`. |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | No | Default `gemini-flash-lite-latest`. |
| `GROQ_API_KEY` / `GROQ_MODEL` | No | Default `openai/gpt-oss-120b`. |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | No | Default `gpt-4o-mini`. |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | No | Default `openrouter/free`. |
| `OLLAMA_URL` / `OLLAMA_MODEL` | No | Optional local fallback (`qwen2.5-coder:3b`). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | No | Enables **Continue with Google** (also auto-completes MCP OAuth redirects). |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | No | Optional Web Push VAPID keys. If omitted, keys auto-generate and persist in SQLite (`app_settings`). |

## Test Logins & Demo Payment Values

No hard-coded shared password is stored in the repo. To test immediately:

- **UI:** Choose **Try a local demo** (creates a fresh isolated Bengaluru vegetarian, peanut-free account for 1 hour), **Continue with Google**, or **Create an account** with any email + password (`>= 8` chars).
- **API / MCP eval token** (when `ENABLE_EVAL_TOKEN=true`):
  ```powershell
  $profile = @{ diet = 'veg'; allergens = @('peanut'); city = 'Bengaluru'; budget = 500 } | ConvertTo-Json
  $token = (Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token -ContentType application/json -Body $profile).token
  ```
- **Demo Online Payment test values** (`/pay` — no real money charged; CVV/PIN never collected):

| Method | Succeeds | Fails |
| --- | --- | --- |
| **UPI** | `success@demo` | `fail@demo` |
| **Card** | `4242 4242 4242 4242` | `4000 0000 0000 0002` |
| **Net Banking** | `HDFC Demo Bank`, `SBI Demo Bank`, `ICICI Demo Bank` | `Fail Demo Bank` |

## Feature Status

| Area | Status | Details |
| --- | --- | --- |
| **M1–M2 Commerce API** | Done | Auth, editable profile (`any`/`veg`/`jain`/`eggetarian`/`nonveg`, nullable `Any` budget), city-bounded Haversine ETA (60 km guard), open/closed filtering, cart optimistic locking (`version`), idempotent checkout, 5-stage order simulator, cancellation, printable HTML/PDF invoice. |
| **M3 MCP Server (12 tools)** | Done | Stateless Streamable HTTP at `/mcp`, OAuth 2.1 PKCE + dynamic client registration + personal Bearer tokens, SQLite-persisted `oauth_clients`/`oauth_codes`. |
| **M4 Genie Chat** | Done | In-process MCP client, multi-provider LLM failover (`Gemini → Groq → OpenAI → OpenRouter → Ollama`), prose/fenced JSON extraction, transient retry, saved threads, deterministic fast-paths for cart/preview/budget/proceed/comparisons, Hinglish support, clickable dish cards, inline Cart checkout. |
| **M5 Safety & Guardrails** | Done | Server-enforced diet & allergen checks, unlabelled allergens fail closed (`UNVERIFIED_ALLERGEN`), restaurant `description` stripped against prompt injection, `place_order` excluded from LLM actions, single-use 5-min `confirmation_id` with 2nd check above `₹2,000`. |
| **G1–G3 Streaming & Alerts** | Done | Streamed SSE tool/chat events, **My usual** order memory, live SSE 5-step timeline in chat cards, and **Web Push Notification Engine + PWA** (`/sw.js`, `/manifest.webmanifest`) for mobile lock-screen alerts. |
| **Demo Online Payments** | Done | `PaymentService` abstraction (`src/payments.js`), **UPI / Card / Net Banking**, `/pay` + `/payment-success`, separate `payments` table (`PENDING`/`SUCCESS`/`FAILED`/`CANCELLED`), idempotent replay, retry or switch to **Pay on Delivery**, zero card/CVV/PIN storage. |
| **Shared Chat & Group Cart** | Done | Unified zero-signup `/shared.html#<key>` link (friend enters name once, chats live, adds eligible dishes enforcing host guardrails; host-only checkout). Read-only snapshots stay supported. |
| **Dedicated Profile Page** | Done | Standalone `/profile` page (no blurry popup), `PATCH /api/profile`, `GET/POST/DELETE /api/profile/addresses`, Order History, Phone Alerts, Help & Support, session boot loader (no login flash on reload). |
| **Weather & Time-of-Day** | Done | Live **Open-Meteo** weather per city (`GET /api/weather`, no API key, 15-min cache) with IST time-of-day fallback, shown in the Menu city banner and Genie’s **For right now** suggestions. |
| **Persistence & Reliability** | Done | SQLite WAL + Neon PostgreSQL snapshot sync (`src/neon-sync.js`), graceful `SIGTERM`/`SIGINT` shutdown, startup pruning of expired rows. |
| **Dine-In Pre-Orders** | Done | Choose restaurants by rating or distance (`distance_km`), build order, set arrival time (`≥ 10 min` to `7 days`) & party size via Genie clickable card, Cart tab, `PUT /api/cart/fulfillment`, or MCP `set_fulfillment`. Prep-only ETA; excluded from rider pickup queue. |
| **Delivery Partner (Rider)** | Done | Separate auth (`twiggy_rider_session`, `Path=/api/rider`), city + service-radius Haversine matching, atomic claim, live GPS & Web Push alerts to customer (`RIDER_HOST=riderstwiggy.adityavaish.dev`). |
| **Bonus Voice & Hinglish** | Done | Browser Web Speech dictation + read-aloud where supported; Hinglish dictionary & limit parsing (`300 ke andar`, `bina peanut`, `teekha`, `meetha`, `cart khali karo`, `budget hata do`). |

## Required Endpoints (REST)

All `/api` routes use `Authorization: Bearer <token>` or the `HttpOnly; SameSite=Strict` web session cookie (`X-Twiggy-Client: web`), except public routes (`GET /health`, `GET /api/cities`, `GET/POST /api/shared*`, OAuth/Google auth).

| Method & Path | Purpose |
| --- | --- |
| `POST /api/auth/signup`, `POST /api/auth/login`, `POST /api/auth/logout` | Account signup, login, session revocation |
| `GET /api/auth/google/status`, `GET /api/auth/google`, `GET /api/auth/google/callback` | Google OAuth 2.0 sign-in |
| `GET/PUT/PATCH /api/profile`, `GET/POST /api/profile/addresses`, `DELETE /api/profile/addresses/:index` | Profile (`diet: 'any'`, nullable `budget`) and saved addresses |
| `GET /api/agent-tokens`, `POST /api/agent-tokens`, `DELETE /api/agent-tokens/:id` | Personal MCP Bearer tokens |
| `POST /api/restaurants/search`, `GET/POST /api/restaurants/:id/menu` | City-filtered restaurant & dish discovery |
| `GET /api/weather` | Live weather & IST time-of-day meal suggestion |
| `GET/DELETE /api/cart`, `POST/PUT /api/cart/items`, `PUT /api/cart/fulfillment` | Live cart with optimistic locking (`expected_version`) & Delivery/Dine-In mode |
| `POST/DELETE /api/cart/group`, `GET /api/group`, `POST /api/group/items` | Legacy signed-in group invite endpoints |
| `POST/DELETE /api/genie/conversations/:id/share`, `GET /api/shared`, `POST /api/shared/messages`, `POST /api/shared/items` | Unified zero-signup collaborative shared chat & cart |
| `POST /api/genie/chat`, `GET/POST /api/genie/conversations`, `GET /api/genie/conversations/:id` | Genie SSE chat & thread history |
| `POST /api/orders/preview`, `GET/POST /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/events`, `GET /api/orders/:id/invoice`, `POST /api/orders/:id/cancel` | Order lifecycle, SSE tracking, printable invoice, cancellation |
| `GET /api/payments/banks`, `POST /api/payments/sessions`, `GET /api/payments/sessions/:id`, `POST /api/payments/sessions/:id/process`, `POST /api/payments/sessions/:id/cancel` | Demo Online Payment Gateway (`PaymentService`) |
| `GET /api/notifications/config`, `POST/DELETE /api/notifications/subscribe`, `POST /api/notifications/test` | Web Push subscriptions & test alerts |
| `POST /api/rider/auth/*`, `GET /api/rider/orders/available`, `POST /api/rider/orders/:id/accept`, `POST /api/rider/orders/:id/status` | Isolated delivery-partner portal (also served at `/` on `RIDER_HOST`) |

## MCP Tools (12, exact names)

Endpoint: `/mcp` (Streamable HTTP, `Authorization: Bearer <token>` or OAuth 2.1 PKCE).

| Tool | Type | Purpose |
| --- | --- | --- |
| `search_restaurants` | Read | Find open restaurants in the user's city (`sort_by`: `eta`/`rating`/`distance`, returns `distance_km`) |
| `get_menu` | Read | List eligible dishes and exact ETAs for a `restaurant_id` |
| `add_to_cart` | Write | `add`, `set` (`0` removes), or atomic `replace`; supports `max_total`, `expected_version`, `note` |
| `clear_cart` | Write | Remove all cart items atomically |
| `set_fulfillment` | Write | Switch cart between `DELIVERY` and `DINE_IN` (`dine_in_at` ISO time, `party_size` 1–20) |
| `view_cart` | Read | Return items, total, `max_total`, `version`, and optional `include_usual` dish |
| `preview_order` | Write | Return itemized preview and single-use 5-min `confirmation_id` |
| `place_order` | Write | Place order after user approval (`idempotency_key`; 2nd check above `₹2,000`) |
| `track_order` | Read | Check live order status & payment summary |
| `cancel_order` | Write | Cancel before `OUT_FOR_DELIVERY` |
| `get_profile` | Read | Read saved city, diet, allergens, budget (`null` = Any), address, `preferences_set` |
| `update_profile` | Write | Update profile (`diet: 'any'`, nullable `budget`); removes incompatible cart items |

## Measured Intent Evals

Historical local baseline (`npm run eval`, intents 1–25, `qwen2.5-coder:3b`):

| Run | Task success | Violations | Mean tool calls | Mean latency |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 15/25 (60%) | 0 | 2.80 | 20.46 s |
| Security retry (Ollama online) | **22/25 (88%)** | **0** | **2.64** | **0.78 s** |

## AI Usage Log

- **Development assistance:** OpenCode and Antigravity assisted with backend endpoints, MCP server & OAuth 2.1 integration, multi-provider LLM failover, Demo Online Payment Gateway, Web Push notification engine, zero-signup collaborative shared chat, live weather integration, responsive UI/CSS polish, automated tests, and documentation (`README.md`, `ARCHITECTURE.md`, `MCP_SETUP.md`).
- **Runtime AI usage:** Genie uses the configured LLM failover chain (`Gemini → Groq → OpenAI → OpenRouter → Ollama`) solely for natural-language understanding and tool selection. All ranking, pricing, budget math, diet/allergen enforcement, unverified-allergen blocking, `confirmation_id` checkout gating, payment verification, and share-link permissions execute deterministically in application code.
- **Verification:** `npm test` verifies REST, MCP, OAuth 2.1, LLM failover, Genie guardrails, Demo Payments, Web Push, collaborative sharing, weather fallback, invoice escaping, and city-bounded ETA handling.
