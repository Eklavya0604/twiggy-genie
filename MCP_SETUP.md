# Connect Twiggy Genie MCP to Your AI Client

Twiggy Genie exposes a **Streamable HTTP** MCP server at `/mcp`. Every user connects with **their own personal access token**, so your profile, dietary preferences, cart, and orders stay completely private and isolated.

## 1. Generate Your Personal MCP Token

1. Open your Twiggy Genie web app (for example, `https://your-app-domain.com` or `http://localhost:3000`).
2. **Sign up** or **Sign in** to your account.
3. Click **Connect an AI agent** in the top header.
4. Copy the **MCP server URL** (e.g. `https://your-app-domain.com/mcp`).
5. Enter a connection name (for example, `Claude Desktop` or `My AI Client`) and click **Generate token**.
6. **Copy the token immediately** — it is shown only once.

> **Security note:** Never commit or share your token. Regular account tokens expire after **30 days** (demo accounts after **1 hour**). You can revoke any token anytime from **Connect an AI agent**.

---

## 2. Connect in Your Client

### Option A: Generic Streamable HTTP Client (Recommended)

Use these settings in any MCP client that supports **Streamable HTTP** with custom headers:

- **URL:** `https://your-app-domain.com/mcp`
- **Transport:** `Streamable HTTP`
- **Header:** `Authorization: Bearer <YOUR_TOKEN>`

### Option B: Claude Desktop (via `mcp-remote`)

If your Claude Desktop config expects a local command, bridge it to Streamable HTTP with `mcp-remote`.

1. Open your Claude Desktop config file:
   - **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
   - **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
2. Add the `twiggy` server entry:

```json
{
  "mcpServers": {
    "twiggy": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "https://your-app-domain.com/mcp",
        "--header",
        "Authorization: Bearer <YOUR_TOKEN>"
      ]
    }
  }
}
```

3. Restart Claude Desktop.

### Option C: Quick Verification with MCP Inspector (CLI)

```powershell
$token = "<YOUR_TOKEN>"
npx --yes @modelcontextprotocol/inspector --cli https://your-app-domain.com/mcp --transport http --method tools/list --header "Authorization: Bearer $token"
```

---

## 3. Available MCP Tools

| Tool | What it does |
| --- | --- |
| `search_restaurants` | Find open restaurants in your city matching cuisine, rating, diet, allergens, spice, price, and ETA |
| `get_menu` | List eligible dishes and delivery ETAs for a restaurant |
| `add_to_cart` | Add, update quantity (`set`, `0` removes), or atomically swap (`replace`) a dish |
| `view_cart` | Inspect your current cart (and optionally your usual dish) |
| `preview_order` | Generate an itemized preview with a 5-minute `confirmation_id` |
| `place_order` | Place the previewed order (orders over ₹2,000 require a second confirmation) |
| `track_order` | Check the live status of one of your orders |
| `cancel_order` | Cancel an order before it goes out for delivery |

---

## 4. Try These Prompts

- *"Find spicy vegetarian dishes under ₹300 that arrive within 30 minutes."*
- *"Add the best option to my cart and show me the preview."*
- *"Make it two and preview the updated order."*
- *"Yes, confirm the order."*
- *"Where is my order?"*

---

## Troubleshooting

- **`401 Unauthorized`:** Check that you copied the full token and included the `Bearer ` prefix (with a space). Confirm the token hasn't expired or been revoked.
- **`403 Origin not allowed`:** If a browser-based client sends an `Origin` header, add that exact origin to `MCP_ALLOWED_ORIGINS` on the server.
- **No tools showing up:** Restart your client after saving its config, and verify `https://your-app-domain.com/health` returns `{"status":"ok"}`.
