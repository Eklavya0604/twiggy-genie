# Twiggy Genie

Twiggy is a food-ordering service seeded with the supplied catalogue: 120 restaurants and 3,000 dishes across six Indian cities. The Commerce API and Streamable HTTP MCP server are implemented. Genie chat and intent evals are pending.

## Run locally

Requires Node.js 24 or newer. From the project directory:

```powershell
npm ci
Copy-Item .env.example .env
npm start
```

The server listens at `http://localhost:3000`. The catalogue loads directly from `twiggy_genie_v1/`, and the service creates `data/twiggy.sqlite` for accounts, carts, and orders. Run the HTTP integration tests with `npm test`.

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

All routes below use the `/api` prefix. Only signup, login, and the opt-in eval token route are unauthenticated.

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

A standard `profile` contains `diet` (`veg`, `jain`, `eggetarian`, or `nonveg`), `allergens`, `city`, `budget`, and `address: {label, lat, lng}`. The six cities are Bengaluru, Mumbai, Delhi, Hyderabad, Chennai, and Pune. Menu filters are `dish`, `diet`, `exclude_allergens`, `max_price` (₹ per dish), `max_eta` (minutes), `min_spice`, and `max_spice` (1–5). Additional diet and allergen filters only narrow the user's existing restrictions.

The profile budget is a default preference; pass `max_total` to enforce a hard cart limit. Prices are INR with no separate delivery fees. Each cart holds items from one restaurant.
