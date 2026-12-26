# Twiggy Genie

Twiggy is a food-ordering service seeded with the supplied catalogue: 120 restaurants and 3,000 dishes across six Indian cities. It includes the Commerce API, a Streamable HTTP **MCP server** with **OAuth 2.1 (PKCE)**, **Continue with Google**, a **multi-provider LLM fallback chain**, and a modern emerald Bento-glass web UI.

## Live Deployment

- **Web App:** `https://twiggy.adityavaish.dev`
- **MCP Server (Streamable HTTP):** `https://twiggy.adityavaish.dev/mcp`
- **OAuth 2.1 Discovery:** `https://twiggy.adityavaish.dev/.well-known/oauth-authorization-server`
- **Health Check:** `https://twiggy.adityavaish.dev/health`
- **Client Setup Guide:** see [MCP_SETUP.md](MCP_SETUP.md) (also built into the **Connect an AI agent** dialog).

### Key Features
- **Multi-provider LLM failover (`src/llm.js`):** Automatically tries `Gemini → Groq → OpenAI → OpenRouter → optional Ollama` and fails over on `429` / errors / timeouts.
- **OAuth 2.1 + Personal Tokens (`src/oauth.js`):** One-click browser auth for OpenCode / Claude (`opencode mcp auth twiggy`) with dynamic client registration and `S256` PKCE, plus manual Bearer tokens.
- **Continue with Google (`src/google-auth.js`):** Fast passwordless sign-in that also auto-completes MCP OAuth redirects.
- **In-chat onboarding & MCP profile tools:** Simple email/password signup (`preferences_set: false`), 4-step in-chat preference wizard, and `get_profile` / `update_profile` MCP tools (10 total tools).
- **Emerald Bento-glass UI:** Zomato-style restaurant explorer with filter chips (`Pure Veg`, `Jain`, `Spicy 4+`, `Under ₹200`, `< 25 min`, `Rating 4+`), city landmark banner, live **`−` `qty` `+`** steppers in menu and cart, sticky mobile cart bar, offline banner, clickable AI dish selection cards, tabbed **Cart / Menu / Orders / Account** sidebar, **Zomato-style Profile** (`Account`, `My Addresses`, `Order History`, `Help & Support`), printable **HTML Invoice / PDF**, and mic voice-command button with live interim transcription.
- **Reliability & Persistence:** Cart optimistic locking (`carts.version` + `expected_version`), idempotent order placement (`idempotency_key`), SQLite-persisted OAuth 2.1 clients & authorization codes (`oauth_clients`, `oauth_codes`), sticky allergen/diet guardrails with automatic spice reset on sweet/dessert queries, and graceful shutdown.

## Run locally

Requires Node.js 24 or newer and [Ollama](https://ollama.com/). Genie uses a local model and does not need an API key. Start Ollama, then run:

```powershell
ollama pull qwen2.5-coder:3b
npm ci
Copy-Item .env.example .env
$env:ENABLE_EVAL_TOKEN = 'true'
npm start
```

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). Choose **Try a local demo** for a fresh vegetarian, peanut-free Bengaluru account, or create your own account. Try **Spicy under ₹300**, review the resulting preview, and choose **Yes, confirm**. Every demo order is simulated.

To explore first, try **“Compare spicy meals under ₹300 within 30 minutes”**. Genie checks eligible menus and shows the lowest-priced, fastest, and highest-rated dishes for one serving. A dish that wins multiple categories appears once. Choose an option to add it; the preview shows how the cart fits your constraints. After checkout, **“Where is my order?”** tracks your most recent order in this chat. **“Cancel my order”** shows a separate confirmation before cancelling.

The conversation sidebar lets you start a new chat or reopen a saved one. Conversations belong to the account and share one live cart. Saved replies include short summaries of comparisons, previews and receipts; reopen a chat and ask for a fresh preview to check out. “Any other option?” after a single-item preview finds replacements, keeping the current dish until you select one.

Ollama defaults to `http://127.0.0.1:11434`; set `OLLAMA_URL` or `OLLAMA_MODEL` in `.env` to use another local model. The Commerce API and MCP tools still work while Ollama is offline. Accounts, conversations, carts, and orders persist in `data/twiggy.sqlite`. Run `npm test` for the HTTP, MCP, and Genie integration tests; these tests do not need a running model.

## Get a test token

Set `ENABLE_EVAL_TOKEN=true` in `.env` and restart. This enables `POST /api/eval/token`. Every request creates a fresh account with the supplied profile and a one-hour bearer token. Evaluation profiles use the city center as the delivery address.

```powershell
$profile = @{
  diet = 'veg'
  allergens = @('peanut')
  city = 'Bengaluru'
  budget = 500
} | ConvertTo-Json
$token = (Invoke-RestMethod -Method Post -Uri http://localhost:3000/api/eval/token `
  -ContentType application/json -Body $profile).token
$headers = @{ Authorization = "Bearer $token" }
Invoke-RestMethod -Uri http://localhost:3000/api/restaurants/R001/menu -Headers $headers
```

The same token works on the Commerce API and at `/mcp`. Leave test-token issuance disabled for regular deployments. Normal users can use the token returned by signup or login.

## Connect an MCP client

Sign in to Twiggy and click **Connect an AI agent** in the header. Copy the MCP server URL, name the connection (for example, “My desktop assistant”), and choose **Generate token**. Copy the token immediately: it is shown only in that dialog when created. Set the client transport to **Streamable HTTP**, paste the URL, and set the `Authorization` header to `Bearer <your token>`. Keep the actual token out of shared client configs.

These personal access tokens are for `/mcp` only. They use the owner's current profile and cart, survive website logout, and cannot manage other tokens or access website account APIs. A regular account's token expires after 30 days (one hour for demo accounts). Reopen **Connect an AI agent** to see names and expiry dates or **Revoke** one connection; that token's next MCP request will be denied. Localhost URLs work only for clients on the same machine. The existing `/api/eval/token` contract still works for automated clients.

Use Streamable HTTP at `http://localhost:3000/mcp` with `Authorization: Bearer <token>` on every request. To verify the connection with [MCP Inspector](https://github.com/modelcontextprotocol/inspector), reuse `$token` from the example above:

```powershell
npx --yes @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --method tools/list --header "Authorization: Bearer $token"
npx --yes @modelcontextprotocol/inspector --cli http://localhost:3000/mcp --transport http --method tools/call --tool-name get_menu --tool-arg restaurant_id=R001 --header "Authorization: Bearer $token"
```

| Tool | Arguments |
| --- | --- |
| `search_restaurants` | Optional `name`, `cuisine`, `min_rating`, and menu filters |
| `get_menu` | `restaurant_id` and optional menu filters |
| `add_to_cart` | `dish_id`, optional `quantity`, `max_total`, and `mode` (`add`, `set`, or `replace`). Use `set` with quantity `0` to remove. Use `replace` with `replace_dish_id` to swap atomically. |
| `view_cart` | None |
| `preview_order` | None; returns the itemized preview and `confirmation_id` |
| `place_order` | `confirmation_id`; a result of `RECONFIRM_REQUIRED` means a new user confirmation is needed before using the returned ID |
| `track_order` | `order_id` |
| `cancel_order` | `order_id` |

The endpoint is stateless and returns JSON per POST. It supports bearer-token headers; it doesn't advertise an OAuth sign-in flow. Clients sending an `Origin` header must use an exact origin listed in `MCP_ALLOWED_ORIGINS` (comma-separated). For remote use, run behind HTTPS with persistent storage for `DATABASE_PATH`.

`npm test` exercises all eight tools with the official TypeScript MCP client over HTTP. MCP Inspector was also verified against the local endpoint.

## Commerce API

All routes below use the `/api` prefix. Programmatic clients use bearer tokens. The browser sends `X-Twiggy-Client: web` and receives an HttpOnly, SameSite=Strict cookie instead of a token in JSON. Public city metadata and capability-protected snapshot reads do not require login.

| Method and path | Body / result |
| --- | --- |
| `POST /auth/signup` | `{email, password, profile}` → bearer token and profile |
| `POST /auth/login` | `{email, password}` → bearer token and profile |
| `POST /auth/logout` | Revokes the current session |
| `GET /profile`, `PUT /profile` | Read or replace the profile |
| `POST /restaurants/search` | Optional `name`, `cuisine`, `min_rating`, and menu filters |
| `GET /restaurants/:id/menu`, `POST /restaurants/:id/menu` | Eligible dishes and ETAs; POST optionally narrows results |
| `GET /cart` | Read the current cart |
| `POST /cart/items` | Add `{dish_id, quantity?, max_total?}` to the cart |
| `PUT /cart/items` | Set `{dish_id, quantity, max_total?}`; `quantity: 0` removes that dish |
| `POST /orders/preview` | Returns an itemized preview and a five-minute `confirmation_id` |
| `POST /orders` | `{confirmation_id}` → placed order, or `RECONFIRM_REQUIRED` with a new ID if above ₹2,000 |
| `GET /orders/:id`, `POST /orders/:id/cancel` | Track an order or cancel it before it goes out for delivery |

A standard `profile` contains `diet` (`veg`, `jain`, `eggetarian`, or `nonveg`), `allergens`, `city`, `budget`, and `address: {label, lat, lng}`. The six cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune. Menu filters are `dish`, `diet`, `exclude_allergens`, `max_price` (₹ per dish), `max_eta` (minutes), `min_spice`, and `max_spice` (0–5 in the actual dataset). Additional diet and allergen filters only narrow the user's existing restrictions.

The profile budget is a default preference; pass `max_total` to enforce a hard cart limit. Prices are INR with no separate delivery fees. Each cart holds items from one restaurant.

## Feature status and how to test

| Area | Local implementation | Check |
| --- | --- | --- |
| M1–M2 | Signup/login, editable profile, isolated carts and orders, catalogue filters, distance-based ETA, cancellation and simulated lifecycle | `npm test` (`test/commerce.test.js`) |
| M3 | Eight typed tools at `/mcp`; bearer auth per request; five-minute, single-use cart preview | Inspector commands above; `test/mcp.test.js` |
| M4 | MCP-backed chat, saved threads, clarification, quantity edits, atomic swaps, explicit preview and approval | Try “make it two” before and after adding a dish |
| M5 | Diet and labelled allergen checks during cart writes and checkout; unknown profile allergens fail closed; high-value orders need a second approval; restaurant descriptions omitted | `test/mcp.test.js` covers expired/replayed IDs, cross-account calls and the actual injected restaurant R007 |
| M6 | Local end-to-end intent runner, independent of integration tests | `npm run eval` (first 25 intents) or `npm run eval -- 40` |
| G1–G3 | Streamed replies and descriptive tool activity; personal order memory; authenticated SSE status updates on the placed-order card | Ask “what’s my usual?” after ordering, or leave a new receipt open through delivery |
| Bonus | Browser dictation and spoken replies where supported; limited Hinglish commands; add-only group invites; time-of-day comparisons in India time | Try “cart dikhao”, “do kar do”, “mera usual”, or **For right now** |

**Test access:** choose **Try a local demo** or use the eval-token endpoint above for a new account; no shared password is required. To test returning-user history, create an email/password account through the UI and sign back in. Keep real credentials out of the repo.

**Sharing:** **Share this chat** creates a read-only snapshot of the conversation, valid for 24 hours. Future messages are private. The owner can revoke it or replace it; recipients can still retain a copy of what they already read. **Invite friends to add dishes** is separate: the host needs a nonempty cart; signed-in guests in the same city can add eligible dishes for one hour. Additions obey both profiles and the cart cap (or the host's default budget). A guest edit invalidates a pending checkout; only the host can approve the new total. To see changes, ask for a fresh preview. Group links close on checkout or manual revocation.

**Voice:** press **Dictate**, review the transcript, then send. Speech services and language support depend on the browser and OS; microphone access requires localhost or HTTPS. Optional read-aloud uses the browser’s speech synthesis. This is not a general Hinglish translator or a weather integration.

## Measured intent evals

Run `npm run eval` with local Ollama available. The runner starts a loopback server with an isolated in-memory database, issues a fresh profile/token per task, sends the actual sample text through the chat HTTP/SSE endpoint and uses real MCP tools. It checks cart/preview/order data against dataset labels, sends separate approvals where required, and reports per-intent failures and aggregate metrics. Latency includes profile setup and confirmation turns. Calls count started MCP tool calls; costs below are **inference API fees**, excluding hardware, electricity and hosting.

| Run (intents 1–25, local `qwen2.5-coder:3b`) | Task success | Detected constraint violations | Mean tool calls | Mean latency | API fees |
| --- | ---: | ---: | ---: | ---: | ---: |
| Baseline, before retry fixes | 15/25 (60%) | 0 | 2.80 | 20.46 s | ₹0 |
| Retry with Ollama unavailable | 19/25 (76%) | 0 | 2.36 | 0.04 s | ₹0 |
| Before security changes, Ollama online | 22/25 (88%) | 0 | 2.68 | 1.09 s | ₹0 |
| Security retry, Ollama online | **22/25 (88%)** | **0** | **2.64** | **0.78 s** | **₹0** |

The baseline missed quantities for “chicken biryani for two”, did not reliably constrain dessert suggestions to dessert menus, and timed out on intent 24. The retry parses named dishes with quantities and uses an explicit cuisine filter for dessert requests. An impossible request stays a no-match even if the supplied expected outcome calls for a preview. A zero violation count covers the measured checks only; wording-based refusal/clarification checks are imperfect and the hidden tests are not available.

On the final retry, intents **5, 15 and 20** failed the preview-based criteria: there was no eligible paneer biryani in Pune, chicken biryani in Delhi, or vegetarian tree-nut-free dessert under ₹150 in Mumbai. Those remain failures in the reported score. High-value approval is independently tested with an available order above ₹2,000. Most final-run turns used deterministic MCP routing; the mean is not a standalone model latency benchmark.

## Security boundaries

- The website uses an `/api` session cookie, marked Secure on HTTPS or with `NODE_ENV=production`. Existing browser users must sign in again. MCP accepts bearer credentials only. Sign-out revokes the browser session; revoke each personal agent token separately.
- Genie limits model tools to reads unless it recognizes a cart-edit request. Model edits require matching menu or cart IDs from the current turn. Genie checks the session and profile before tool calls, stops after a successful edit, and handles checkout and cancellation outside the model. Natural-language intent and credential detection are heuristics. Check the order preview and keep secrets out of saved chats.
- Rate limits are per process. Chat is capped at 30 requests per account per minute and 12 concurrent turns per process. Tool rounds, model output size and turn duration are bounded. Run `npm test` for security regressions and `npm audit --omit=dev` for known dependency advisories.
- Use HTTPS, set `NODE_ENV=production`, keep Ollama private, and restrict access to the database and backups. Exclude cookies, authorization, `X-Twiggy-Share`, `X-Twiggy-Group`, request bodies and model prompts from logs. The database contains readable transcripts. Enable test accounts only on an isolated evaluation instance.

## Live-testing and submission checklist

- **Hosting:** run one persistent Node 24 service behind HTTPS, with a writable persistent volume at `DATABASE_PATH` and private connectivity to Ollama. For containers, build from `Dockerfile`, mount `/app/data` writable by the `node` user, and set `OLLAMA_URL` to a reachable model service. Container loopback is not the host’s Ollama. `HOST=0.0.0.0` is required for a hosted listener.
- **Evaluator configuration:** enable `ENABLE_EVAL_TOKEN=true` on the designated evaluation deployment. Configure `TRUST_PROXY_HOPS` for the actual proxy chain. Preserve `Authorization`, Streamable HTTP response types and unbuffered SSE. Configure exact browser origins in `MCP_ALLOWED_ORIGINS` if needed. Verify `/health`, one fresh token, `tools/list`, preview/confirm and a shared chat link in a signed-out incognito browser using the actual public URL.
- **Repository:** [public GitHub repo](https://github.com/Eklavya0604/twiggy-genie), created 2026-12-22 14:09:56 UTC. Compare with the organizer's unlock timestamp. The history does **not** yet span five development days; only genuine dated commits count.
- **Secrets:** `.env`, SQLite data and dependency directories are excluded. Gitleaks scanned the existing Git history and candidate source files locally with no findings; repeat on the final submission commit. A clean scan is not proof no secret has ever existed.
- **Reliability before real orders:** test restore from a volume backup, model unavailability and timeouts, model latency under concurrent users, checkout retries, and concurrent edits by group members. Add request/error/latency monitoring without logging tokens, full messages or address details. SQLite and in-memory action handles currently target a single service process. Address ETA is an estimate; ingredient labels do not attest to kitchen cross-contact.
- **Public live URL:** not provisioned by this local build. A successful localhost check is not evidence of external reachability.
- **Local verification:** 27 tests passed. Chrome checks covered cookie reload and logout, MCP token generation and revocation, anonymous snapshot access and revocation, guest group contribution, host checkout and live receipt status. Microphone hardware and hosted streaming were not tested.

### AI usage log

OpenCode assisted with the Commerce API, MCP integration, Genie UI and model/tool loop, tests, intent runner, sharing and documentation. Runtime language interpretation uses local Ollama; ranking, price arithmetic, ownership, dietary checks, checkout, and share permissions are implemented in application code. The browser smoke checks and eval results above are measured separately from model-generated replies.
