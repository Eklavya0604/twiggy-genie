# Twiggy Genie

**AI-assisted food ordering web app, Dine-In pre-order platform, geo-matched Delivery Partner portal, and 13-tool MCP server** — seeded with **120 restaurants and 3,000 dishes across 6 Indian cities** (Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, Pune).

- **Customer Web App & PWA:** [https://twiggy.adityavaish.dev](https://twiggy.adityavaish.dev)
- **Delivery Partner Portal (Isolated Auth):** [https://riderstwiggy.adityavaish.dev](https://riderstwiggy.adityavaish.dev)
- **MCP Server (Streamable HTTP):** `https://twiggy.adityavaish.dev/mcp`
- **OAuth 2.1 Discovery:** `https://twiggy.adityavaish.dev/.well-known/oauth-authorization-server`
- **Health Check:** `https://twiggy.adityavaish.dev/health`
- **Documentation:** **[MCP Setup Guide (`MCP_SETUP.md`)](MCP_SETUP.md)** · **[Architecture & Trade-Offs (`ARCHITECTURE.md`)](ARCHITECTURE.md)**

---

## System Architecture

![Twiggy Genie System Architecture](docs/images/architecture-diagram.jpg)

---

## Data Model (20 Tables — SQLite WAL + Neon PostgreSQL Sync)

![Twiggy Genie Data Model](docs/images/data-model-diagram.svg)

> Detailed module breakdown, security boundaries, and engineering trade-offs are documented in [ARCHITECTURE.md](ARCHITECTURE.md).

---

## Complete Feature Guide

| Feature | What It Does |
| --- | --- |
| **Genie AI Chat + Hinglish** | Natural-language ordering over SSE using an in-process MCP client and multi-provider LLM failover (`Gemini → Groq → OpenAI → OpenRouter → Ollama`). Supports Hinglish (`300 ke andar`, `bina peanut`, `teekha`, `meetha`, `cart khali karo`, `budget hata do`), clickable dish cards, comparisons, alternatives, **My usual** memory, and deterministic fast-paths for cart/preview/proceed/budget edits. |
| **Explore Menu & Live Weather** | City-bounded restaurant browsing (60 km Haversine ETA guard), dietary/spice/price/rating filters, live `− qty +` steppers on menus & carts, plus real-time **Open-Meteo** weather suggestions (15-min cache, IST time-of-day fallback, no API key required). |
| **Dine-In Advance Pre-Orders** | Order before arriving at the restaurant via the Genie **`🍽️ Dine in`** clickable 3-step card, Cart tab, `PUT /api/cart/fulfillment`, or MCP `set_fulfillment`. Sort restaurants by **Nearest (`distance_km`)** or **Highest rated**, pick dishes, set arrival time (**≥ 10 min** ahead to **7 days**) and guests (`1–20`). Prep-only ETA; excluded from rider pickup queues. |
| **Delivery Partner Portal (`riderstwiggy`)** | Standalone Delivery Agent web app on `riderstwiggy.adityavaish.dev` with completely isolated auth (`twiggy_rider_session`, `Path=/api/rider`), city + service-radius Haversine matching (never randomized), atomic order claim (`409 ORDER_ALREADY_CLAIMED`), live GPS sync to the customer’s SSE timeline & Web Push alerts, and bidirectional host isolation (`404` for customer/`/mcp` routes on rider host and vice versa). |
| **13-Tool MCP Server & OAuth 2.1** | Stateless Streamable HTTP endpoint at `/mcp` with OAuth 2.1 PKCE (`S256`), dynamic client registration, **Continue with Google**, and personal Bearer tokens. Works with **Google Antigravity (`agy`)**, **Claude Desktop**, **OpenCode**, **Cursor/VS Code**, and **MCP Inspector** — full guide in **[MCP_SETUP.md](MCP_SETUP.md)**. |
| **Zero-Signup Shared Chat & Group Cart** | Generate a 24-hour `/shared.html#<key>` link from the web app or MCP (`create_group_invite`). Friends enter their name once (no signup), read the chat, post live notes, and add eligible dishes enforcing the host’s diet, allergen, and budget guardrails. Only the host can place the order. |
| **Demo Online Payment Gateway + Pay on Delivery** | `PaymentService` adapter (`src/payments.js`) offering simulated **UPI**, **Card**, and **Net Banking** (`/pay` + `/payment-success`) alongside **Pay on Delivery**. Decoupled `payments` table (`PENDING`/`SUCCESS`/`FAILED`/`CANCELLED`), server-computed amount, idempotent replay, retry or switch to Pay on Delivery on failure/cancel, zero card/CVV/PIN storage. |
| **Dedicated Profile & Address Book** | Standalone `/profile` page (no blurry popup) with `Any` diet and nullable `Any` default budget, multiple named addresses (Home, Work, Friend + recipient name & phone) with inline **Add**, **Edit**, **Use active**, and **Remove**, Order History, printable HTML/PDF invoices, Phone & Browser Alerts, and Help & Support. Also includes a **Delivering to** dropdown in the main header and a pre-login location picker. |
| **Web Push Notifications & PWA** | Background lock-screen alerts via `web-push` (`/sw.js`, `/manifest.webmanifest`), auto-persisted VAPID keys in SQLite (`app_settings`), deduplicated stage updates (including assigned rider name/phone and Dine-In confirmation copy), and automatic pruning of stale `404`/`410` subscriptions. |
| **Safety & Security Guardrails** | Restaurant `description` stripped against prompt injection; unlabelled allergens fail closed (`UNVERIFIED_ALLERGEN`) even with `diet: 'any'` and `budget: null`; allergen aliases normalized (`peanuts` → `peanut`, `milk` → `dairy`); `place_order` excluded from Genie’s LLM; single-use 5-min `confirmation_id`; 2nd check above `₹2,000`; optimistic cart locking (`expected_version`); idempotent orders; `HttpOnly; SameSite=Strict` cookies; `COOP: same-origin` + `Origin`/`Sec-Fetch-Site` CSRF checks. |
| **Voice Input & Persistence** | Browser Web Speech dictation + optional read-aloud where supported. Primary SQLite WAL database automatically backed up & restored via SHA-256 snapshot sync to **Neon PostgreSQL** (`src/neon-sync.js`). |

---

## Quick Start (Local)

Requires **Node.js 24+**. Cloud LLM keys are optional — deterministic routing, Commerce API, MCP tools, Dine-In, Rider portal, Demo Payments, Shared Chat, Weather, and tests all run without any paid key.

```powershell
npm ci
Copy-Item .env.example .env
$env:ENABLE_EVAL_TOKEN = 'true'
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000) (customer app) or [http://127.0.0.1:3000/rider](http://127.0.0.1:3000/rider) (delivery partner portal). Run the automated suite:

```powershell
npm test
```

### Environment Variables (`.env.example`)

| Variable | Required | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | No | Server listener (`3000` / `127.0.0.1`; set `HOST=0.0.0.0` in containers). |
| `DATABASE_PATH` | No | SQLite path (default `data/twiggy.sqlite`). |
| `DATABASE_URL` | No | Optional Neon PostgreSQL URL for automatic snapshot restore & 30s sync. |
| `ENABLE_EVAL_TOKEN` | No | Set `true` only on isolated test/eval instances (`POST /api/eval/token` & **Try a local demo**). |
| `TRUST_PROXY_HOPS` | No | Set `1` behind Render / reverse proxies so `req.secure` & rate limits work accurately. |
| `MCP_ALLOWED_ORIGINS` | No | Comma-separated browser origins allowed to call `/mcp`. |
| `PUBLIC_URL` | No | Optional canonical origin used when building `create_group_invite` links. |
| `RIDER_HOST` | No | Dedicated Delivery Partner hostname (`riderstwiggy.adityavaish.dev`). |
| `CUSTOMER_HOST` | No | Customer production hostname (`twiggy.adityavaish.dev`); blocks `/rider*` & `/api/rider/*` there. |
| `LLM_PROVIDERS` | No | Failover order: `gemini,groq,openai,openrouter,ollama`. |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | No | Default `gemini-flash-lite-latest`. |
| `GROQ_API_KEY` / `GROQ_MODEL` | No | Default `openai/gpt-oss-120b`. |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | No | Default `gpt-4o-mini`. |
| `OPENROUTER_API_KEY` / `OPENROUTER_MODEL` | No | Default `openrouter/free`. |
| `OLLAMA_URL` / `OLLAMA_MODEL` | No | Optional local fallback (`qwen2.5-coder:3b`). |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | No | Enables **Continue with Google** (also auto-completes MCP OAuth redirects). |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | No | Optional Web Push VAPID keys (auto-generated & persisted in SQLite if omitted). |

---

## Test Logins & Demo Payment Values

No hard-coded shared password is stored in the repo:

- **UI:** Use **Try a local demo** (creates a fresh isolated 1-hour account), **Continue with Google**, or **Create an account** with any email + password (`>= 8` chars).
- **Rider Portal:** Register any delivery partner account on `/rider` (or `riderstwiggy.adityavaish.dev`), pick a city & service radius (1–50 km), and update GPS to see nearby orders.
- **API / MCP eval token** (when `ENABLE_EVAL_TOKEN=true`):
  ```powershell
  $profile = @{ diet = 'veg'; allergens = @('peanut'); city = 'Bengaluru'; budget = 500 } | ConvertTo-Json
  $token = (Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token -ContentType application/json -Body $profile).token
  ```
- **Demo Online Payment values** (`/pay` — no real money charged; CVV/PIN never collected):

| Method | Succeeds | Fails |
| --- | --- | --- |
| **UPI** | `success@demo` | `fail@demo` |
| **Card** | `4242 4242 4242 4242` | `4000 0000 0000 0002` |
| **Net Banking** | `HDFC Demo Bank`, `SBI Demo Bank`, `ICICI Demo Bank` | `Fail Demo Bank` |

---

## MCP Tools (13 Typed Tools)

> For full step-by-step setup in **Antigravity (`agy`)**, **Claude Desktop**, **OpenCode**, **Cursor / VS Code**, and **MCP Inspector**, plus error recovery hints and troubleshooting, see **[MCP_SETUP.md](MCP_SETUP.md)**.

| Tool | Type | Purpose |
| --- | --- | --- |
| `get_profile` | Read | Saved city, diet, allergens, budget (`null` = Any), address, `preferences_set` |
| `update_profile` | Write | Update preferences (normalizes allergen aliases, preserves `saved_addresses`) |
| `search_restaurants` | Read | Open restaurants in active city (`sort_by`: `eta`/`rating`/`distance`, returns `distance_km`) |
| `get_menu` | Read | Eligible dishes and exact ETAs for a `restaurant_id` |
| `view_cart` | Read | Items, total, `max_total`, `version`, `fulfillment_mode`, Dine-In time & optional `usual` |
| `add_to_cart` | Write | `add`, `set` (`0` removes), or atomic `replace`; `max_total`, `expected_version`, `note` |
| `clear_cart` | Write | Remove all cart items atomically |
| `set_fulfillment` | Write | Switch between `DELIVERY` and `DINE_IN` (`dine_in_at` ISO, `party_size` 1–20) |
| `create_group_invite` | Write | Create a 24h zero-signup collaborative link (`/shared.html#<key>`) |
| `preview_order` | Write | Itemized preview, ETA & single-use 5-min `confirmation_id` |
| `place_order` | Write | Place order after approval (`idempotency_key`; 2nd check above `₹2,000`) |
| `track_order` | Read | Live status, payment summary, Dine-In time & assigned rider GPS/name/phone |
| `cancel_order` | Write | Cancel before `OUT_FOR_DELIVERY` |

---

## REST API Summary

All `/api` routes use `Authorization: Bearer <token>` or the `HttpOnly; SameSite=Strict` cookie (`X-Twiggy-Client: web`), except public routes (`GET /health`, `GET /api/cities`, `GET/POST /api/shared*`, OAuth/Google auth). Rider routes (`/api/rider/*`) use a separate `twiggy_rider_session` cookie scoped to `Path=/api/rider`.

| Method & Path | Purpose |
| --- | --- |
| `POST /api/auth/signup`, `/login`, `/logout` · `GET /api/auth/google*` | Customer auth & Google OAuth 2.0 |
| `GET/PUT/PATCH /api/profile` · `GET/POST/PUT/DELETE /api/profile/addresses*` | Profile & saved address book (add, edit, delete) |
| `GET/POST/DELETE /api/agent-tokens*` | Personal MCP Bearer token management |
| `POST /api/restaurants/search`, `GET/POST /api/restaurants/:id/menu`, `GET /api/weather` | Discovery & live weather suggestion |
| `GET/DELETE /api/cart`, `POST/PUT /api/cart/items`, `PUT /api/cart/fulfillment` | Cart, optimistic locking & Delivery/Dine-In |
| `POST/DELETE /api/genie/conversations/:id/share`, `GET /api/shared`, `POST /api/shared/messages`, `POST /api/shared/items` | Zero-signup collaborative shared chat & group cart |
| `POST /api/genie/chat`, `GET/POST /api/genie/conversations*` | Genie SSE chat & saved threads |
| `POST /api/orders/preview`, `GET/POST /api/orders`, `GET /api/orders/:id*`, `POST /api/orders/:id/cancel` | Orders, SSE tracking, printable invoice & cancel |
| `GET /api/payments/banks`, `POST/GET /api/payments/sessions*`, `/process`, `/cancel` | Demo Online Payment Gateway (`PaymentService`) |
| `GET /api/notifications/config`, `POST/DELETE /api/notifications/subscribe`, `POST /api/notifications/test` | Web Push subscriptions & test alerts |
| `POST /api/rider/signup`, `/login`, `/logout` · `GET /me`, `/orders/available`, `/orders/active` · `PATCH /location` · `POST /orders/:id/accept`, `/status` | Isolated Delivery Partner portal API |

---

## Measured Intent Evals

Historical local baseline (`npm run eval`, intents 1–25, `qwen2.5-coder:3b`):

| Run | Task success | Violations | Mean tool calls | Mean latency |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 15/25 (60%) | 0 | 2.80 | 20.46 s |
| Security retry (Ollama online) | **22/25 (88%)** | **0** | **2.64** | **0.78 s** |

## AI Usage Log

- **Development assistance:** OpenCode and Antigravity assisted with backend endpoints, MCP server & OAuth 2.1 integration, Dine-In pre-orders, Delivery Partner portal & host isolation, multi-provider LLM failover, Demo Online Payment Gateway, Web Push notification engine, zero-signup collaborative shared chat, live weather integration, responsive UI/CSS polish, automated tests, and documentation (`README.md`, `ARCHITECTURE.md`, `MCP_SETUP.md`, architecture/model diagrams).
- **Runtime AI usage:** Genie uses the configured LLM failover chain solely for natural-language understanding and tool selection. All ranking, pricing, budget math, diet/allergen enforcement, unverified-allergen blocking, `confirmation_id` checkout gating, payment verification, rider geo-matching, and share-link permissions execute deterministically in application code.
- **Verification:** `npm test` covers **62** automated tests across REST, MCP (13 tools), OAuth 2.1 (including `Authorization: Basic`), LLM failover, Genie guardrails, Dine-In pre-orders, Delivery Partner isolation, Demo Payments, Web Push, collaborative sharing, weather fallback, invoice escaping, address editing, and city-bounded ETA handling.
