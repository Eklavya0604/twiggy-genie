# Twiggy Genie — MCP Server Setup Guide

Connect **Twiggy Genie’s** remote **Streamable HTTP** MCP server (**13 typed ordering tools**) to **Google Antigravity (`agy`)**, **Claude Desktop**, **OpenCode**, **Cursor / VS Code**, or **MCP Inspector**.

Every connection authenticates to **your own isolated Twiggy account** (separate dietary rules, allergens, budget, saved addresses, cart, Dine-In reservations, and order history).

---

## 1. Server Endpoints & Auth Overview

| Endpoint | Purpose |
| --- | --- |
| `https://twiggy.adityavaish.dev/mcp` | Streamable HTTP MCP endpoint (`POST` only) |
| `https://twiggy.adityavaish.dev/.well-known/oauth-protected-resource` | RFC 9728 protected-resource metadata |
| `https://twiggy.adityavaish.dev/.well-known/oauth-authorization-server` | OAuth 2.1 authorization-server metadata |
| `https://twiggy.adityavaish.dev/oauth/register` | Dynamic client registration (`https:` and loopback `http:` only) |
| `https://twiggy.adityavaish.dev/oauth/authorize` | PKCE (`S256`) login / Google Sign-In approval page |
| `https://twiggy.adityavaish.dev/oauth/token` | Code exchange (supports form body **and** `Authorization: Basic`) |
| `https://twiggy.adityavaish.dev/health` | Health check (`{"status":"ok"}`) |

> **Local development:** Replace `https://twiggy.adityavaish.dev` with `http://127.0.0.1:3000`.
> **Host isolation:** `/mcp` is intentionally disabled (`404`) on `riderstwiggy.adityavaish.dev`.

### Authentication Options

| Method | Best For | Token Lifetime |
| --- | --- | --- |
| **OAuth 2.1 PKCE (`S256`)** *(Recommended)* | `agy`, Claude Desktop, OpenCode, modern HTTP MCP clients | 30 days (auto-revokable in Twiggy) |
| **Personal Bearer Token** | Scripts, MCP Inspector, quick fallback | 30 days (1 hour on local demo accounts) |

To manage or revoke **any** OAuth or Bearer connection:
1. Open [https://twiggy.adityavaish.dev](https://twiggy.adityavaish.dev) and sign in.
2. Click **Connect an AI agent** in the header.
3. View or revoke active entries under **Access Tokens → Active connections**.

> **Security note:** Never commit Bearer tokens or paste credentials into chat prompts. Tokens are shown once at creation, hashed with SHA-256 in SQLite, restricted to `/mcp` only (cannot call web `/api/*` routes), and rate-limited per account (`240 req/min`).

---

## 2. Client Setup Instructions

### A. Google Antigravity (`agy` CLI & Desktop App)

#### Option 1 — OAuth 2.1 PKCE (Recommended)
1. Add Twiggy to `~/.gemini/config/mcp_config.json` (Windows: `%USERPROFILE%\.gemini\config\mcp_config.json`):
   ```json
   {
     "mcpServers": {
       "twiggy": {
         "url": "https://twiggy.adityavaish.dev/mcp"
       }
     }
   }
   ```
2. Authenticate:
   - **Antigravity App:** Open **Plugins** → **Installed** → **MCP Servers** → click **Authenticate** next to `twiggy` (if hidden, switch **Settings → General → Interface Layout** to **Software Engineering**).
   - **Antigravity CLI (`agy`):** Run `/mcp`, select `twiggy`, and complete the browser sign-in flow (email/password or Google).

> **Note for `agy` / Go `oauth2` clients:** Twiggy’s `/oauth/token` accepts `client_id` in **either** `req.body.client_id` or RFC 6749 `Authorization: Basic`, and trims whitespace/newlines on pasted authorization codes.

#### Option 2 — Personal Bearer Token (Fallback)
1. Generate a token in Twiggy under **Connect an AI agent → Access Tokens**.
2. Add it with an `Authorization` header:
   ```json
   {
     "mcpServers": {
       "twiggy": {
         "url": "https://twiggy.adityavaish.dev/mcp",
         "headers": {
           "Authorization": "Bearer YOUR_TWIGGY_TOKEN"
         }
       }
     }
   }
   ```

---

### B. Claude Desktop

- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`

#### Remote OAuth (Recommended if supported in your Claude Desktop build)
Add `https://twiggy.adityavaish.dev/mcp` as a remote connector in **Settings → Connectors** and sign in when prompted.

#### Via `mcp-remote` with Personal Bearer Token
```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://twiggy.adityavaish.dev/mcp",
        "--header",
        "Authorization: Bearer YOUR_TWIGGY_TOKEN"
      ]
    }
  }
}
```
Restart Claude Desktop after saving.

---

### C. OpenCode

Add to your `opencode.json`:

```json
{
  "mcp": {
    "twiggy": {
      "type": "remote",
      "url": "https://twiggy.adityavaish.dev/mcp",
      "headers": {
        "Authorization": "Bearer {env:TWIGGY_MCP_TOKEN}"
      }
    }
  }
}
```
Or omit `headers` to use OpenCode’s OAuth 2.1 browser flow (`opencode mcp auth twiggy`).

---

### D. Cursor / VS Code (Streamable HTTP)

```json
{
  "servers": {
    "twiggy": {
      "type": "http",
      "url": "https://twiggy.adityavaish.dev/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_TWIGGY_TOKEN"
      }
    }
  }
}
```

---

### E. Quick CLI Verification with MCP Inspector

```powershell
$token = "YOUR_TWIGGY_TOKEN"
npx --yes @modelcontextprotocol/inspector --cli https://twiggy.adityavaish.dev/mcp --transport http --method tools/list --header "Authorization: Bearer $token"
```

Expected output: **13** typed tools, each with strict JSON `inputSchema` and `outputSchema`.

---

## 3. Complete MCP Tool Reference (13 Tools)

Recommended ordering flow:
`get_profile` → `search_restaurants` → `get_menu` → `add_to_cart` → *(optional: `set_fulfillment` / `create_group_invite`)* → `preview_order` → **wait for explicit user confirmation** → `place_order` → `track_order`

| # | Tool | Hints | Inputs (Key Fields) | Purpose & Returns |
| --- | --- | --- | --- | --- |
| 1 | `get_profile` | `readOnly` | *(none)* | Returns `city`, `diet`, `allergens`, `budget` (`null` = Any), `address`, `preferences_set`. Does **not** expose saved friend phone numbers. |
| 2 | `update_profile` | `idempotent` | `city?`, `diet?`, `allergens?`, `budget?` (or `null`), `address?` | Normalizes allergen aliases (`peanuts` → `peanut`, `milk` → `dairy`), **preserves `saved_addresses`**, clears incompatible cart items. |
| 3 | `search_restaurants` | `readOnly` | `name?`, `cuisine?`, `dish?`, `diet?`, `exclude_allergens?`, `max_price?`, `max_eta?`, `min_spice?`, `max_spice?`, `min_rating?`, `sort_by?` (`eta`\|`rating`\|`distance`) | Finds open restaurants in the user’s active city. Returns `distance_km`, `min_eta_minutes`, `min_price`, `matching_dishes`. Strips `description`. |
| 4 | `get_menu` | `readOnly` | `restaurant_id` (`Rxxx`), dish filters | Lists eligible dishes and exact `eta_minutes` (`prep + Haversine travel`, 60 km city guard). Strips `description`. |
| 5 | `view_cart` | `readOnly` | `include_usual?`, `restaurant?` | Returns `items` (with `added_by`, `note`), `total`, `max_total`, `version`, `fulfillment_mode`, `dine_in_at`, `party_size`, and optional `usual`. |
| 6 | `add_to_cart` | Write | `dish_id` (`Dxxxx`), `mode` (`add`\|`set`\|`replace`), `quantity?`, `replace_dish_id?`, `max_total?`, `expected_version?`, `note?`, filter guards | Single-restaurant cart edits. `set` with `quantity: 0` removes. `replace` swaps atomically. Optimistic locking via `expected_version`. |
| 7 | `clear_cart` | `destructive`, `idempotent` | *(none)* | Empties the cart atomically and invalidates any pending `confirmation_id`. |
| 8 | `set_fulfillment` | `idempotent` | `mode` (`DELIVERY`\|`DINE_IN`), `dine_in_at?` (ISO), `party_size?` (`1–20`) | Switches between Delivery and Dine-In pre-order (`≥ 10 min` ahead, `≤ 7 days`). Dine-In uses **prep-only ETA** and skips rider pickup. |
| 9 | `create_group_invite` | Write | `title?` | Creates a 24-hour **zero-signup** collaborative link (`/shared.html#<key>`). Friends chat live and add eligible dishes enforcing host guardrails; host-only checkout. |
| 10 | `preview_order` | Write | *(none)* | Validates cart + constraints and returns itemized preview, ETA, `requires_second_confirmation`, and single-use 5-min `confirmation_id`. |
| 11 | `place_order` | `destructive` | `confirmation_id` (UUID), `idempotency_key?` | Places the order after approval. Returns `RECONFIRM_REQUIRED` with a **new** `confirmation_id` if total `> ₹2,000`. Idempotent on replay. |
| 12 | `track_order` | `readOnly` | `order_id` (UUID) | Live `status`, `payment` (`COD`/`UPI`/`CARD`/`NET_BANKING`, `transaction_id`, `status`), Dine-In time, and assigned `delivery_agent` (`name`, `phone`, GPS, `distance_km`). |
| 13 | `cancel_order` | `destructive`, `idempotent` | `order_id` (UUID) | Cancels before `OUT_FOR_DELIVERY`. |

---

## 4. Error Codes & `next_step` Recovery Hints

All tool errors return `{ isError: true }` with JSON `{ code, message, next_step? }`:

| Code | Meaning | Automated `next_step` Guidance |
| --- | --- | --- |
| `EMPTY_CART` | Preview or group invite called with no items | Add at least one dish first |
| `OVER_BUDGET` | Cart exceeds `max_total` | Suggest a cheaper dish, lower qty, or ask to raise budget |
| `RESTAURANT_MISMATCH` | Adding from a 2nd restaurant | Ask whether to call `clear_cart` or stay on current restaurant |
| `CART_VERSION_CONFLICT` | Stale `expected_version` | Call `view_cart` for latest version, then retry once |
| `INVALID_CONFIRMATION` | Expired, reused, or invalidated `confirmation_id` | Call `preview_order` for a fresh ID and ask the user |
| `INVALID_DINE_IN_TIME` | Missing, `< 10 min`, or `> 7 days` timestamp | Call `set_fulfillment` with a valid ISO time or `DELIVERY` |
| `DIET_MISMATCH` | Dish conflicts with user diet | Explain and search eligible alternatives |
| `ALLERGEN_MATCH` | Dish contains an excluded allergen | Never add; offer allergen-safe alternatives |
| `UNVERIFIED_ALLERGEN` | Allergen isn’t tracked in dataset labels | Fail closed — inform user and offer verified alternatives |
| `RESTAURANT_CLOSED` | Restaurant is closed | Search open restaurants instead |
| `RESTAURANT_NOT_FOUND` | Invalid or out-of-city restaurant ID | Use `search_restaurants` in active city |
| `ORDER_NOT_FOUND` | Unknown or another user’s `order_id` | Verify `order_id` owned by current account |
| `TOO_LATE_TO_CANCEL` | Order is `OUT_FOR_DELIVERY` / `DELIVERED` | Explain cancellation is no longer possible |

---

## 5. Safety & Security Guarantees

1. **Prompt-injection defense:** Free-form restaurant `description` fields are stripped at startup before reaching MCP or any LLM.
2. **Fail-closed allergens:** Unknown allergens (not labelled in the dataset) fail with `UNVERIFIED_ALLERGEN` — even when `diet: "any"` and `budget: null`.
3. **Code-enforced checkout gating:** Orders can only be placed with a single-use, 5-minute `confirmation_id` stored in SQLite; any cart/profile edit invalidates it immediately. Orders above **`₹2,000`** return `RECONFIRM_REQUIRED` and require a second distinct confirmation.
4. **No payment credential exposure:** Online demo payments (`/pay`) are handled outside MCP/LLMs; `place_order` creates Pay on Delivery (`COD`) orders only.
5. **OAuth 2.1 hardening:** Redirect URIs restricted to `https:` or loopback `http:`, PKCE `S256` mandatory, `Origin`/`Sec-Fetch-Site` CSRF checks, and `30 req/min` rate limiting on `/oauth/*`.

---

## 6. Example Prompts

- **Discovery:** *"Find spicy vegetarian dishes under ₹300 within 30 minutes."*
- **Hinglish:** *"Bhai 300 ke andar kuch teekha batao, peanut bilkul mat dalna."*
- **Dine-In Pre-Order:** *"Find the nearest high-rated restaurant in Delhi, add 2 dosas, and set Dine-In for 1 hour from now for 3 guests."*
- **Group Invite Link:** *"Add a veg biryani to my cart and create a group invite link so my friends can add dishes too."*
- **Multi-turn Edit:** *"Make it two."* · *"Swap it for something milder."* · *"Clear my cart."*
- **Checkout & Tracking:** *"Preview my cart."* → *"Yes, confirm."* → *"Track my order — has a rider accepted it yet?"*

---

## 7. Server Configuration (Self-Hosting)

| Environment Variable | Purpose |
| --- | --- |
| `MCP_ALLOWED_ORIGINS` | Comma-separated browser origins allowed to call `/mcp` (e.g. MCP Inspector web UI). |
| `PUBLIC_URL` | Optional canonical public origin used in `create_group_invite` links (defaults to request `protocol://host`). |
| `TRUST_PROXY_HOPS` | Set `1` behind Render / reverse proxies so `https` URLs, `Secure` cookies, and rate limits behave correctly. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Enables **Continue with Google** inside `/oauth/authorize` and auto-returns to the MCP client. |
| `DATABASE_URL` | Optional Neon PostgreSQL URL so `oauth_clients` and `agent_tokens` persist across restarts/redeploys. |
| `ENABLE_EVAL_TOKEN` | Keep `false` in production; `true` only for isolated eval/demo instances. |

---

## 8. Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| `401 Unauthorized` | Token missing, malformed (needs `Bearer ` with a space), expired, or revoked. Re-authenticate or generate a new token. |
| `403 Origin not allowed` | Browser-based MCP client origin is not listed in `MCP_ALLOWED_ORIGINS`. |
| `405 Method Not Allowed` | Endpoint accepts `POST` only (Streamable HTTP — legacy `/sse` `GET` is not used). |
| `oauth2: "invalid_grant"` in `agy` | Make sure the latest server build (which accepts `Authorization: Basic` `client_id` and trims pasted codes) is deployed, then retry with a fresh code within 5 minutes. |
| `404` on `riderstwiggy.adityavaish.dev/mcp` | Expected — `/mcp` is served only on the customer host (`twiggy.adityavaish.dev`). |
| `No tools showing up` | Restart your client after editing config and verify `GET https://twiggy.adityavaish.dev/health` returns `{"status":"ok"}`. |
