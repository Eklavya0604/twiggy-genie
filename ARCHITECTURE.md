# Twiggy architecture

## Implemented: commerce

```text
HTTP caller → REST routes → catalogue (dataset JSON) / commerce store (SQLite)
MCP caller  → SDK tools   → same catalogue and commerce store
```

- `src/catalogue.js` loads the supplied restaurant and dish IDs, applies profile and search filters, and computes ETA as dish prep time plus Haversine travel time at 25 km/h. A cart preview uses the longest prep time in the cart. The dataset's `is_open` flag controls simulated availability.
- `src/schemas.js` validates requests and normalizes common allergen aliases. The catalogue and store use the same diet and allergen rules. Restaurant descriptions are excluded from API results, so injected descriptions cannot enter the later agent context.
- `src/auth.js` uses salted scrypt password hashes and random opaque bearer tokens. SQLite stores only session token hashes. `src/app.js` authenticates requests and supplies the verified user to commerce operations; clients never choose a user ID for cart or order access.
- `src/store.js` stores user-owned carts and immutable order receipts. Profile edits remove incompatible cart items and invalidate pending checkout. A city change clears the existing cart. The simulator derives order status from the persisted placement time, moving forward every 20 seconds. Cancellation is terminal.
- `src/mcp.js` uses the official SDK for Streamable HTTP with no transport sessions. Every request is authenticated, and the eight MCP tools call the same catalogue and commerce store as the HTTP API. Tool responses include typed structured content and a JSON text fallback. A cart swap checks the proposed replacement before committing the edit.

## Why checkout lives in code

An order is created only when the store finds a current, unexpired confirmation for the authenticated user. The SQLite transaction rechecks the cart, profile, restaurant availability, and explicit budget, then creates the order, consumes the confirmation, and clears the cart together. A cart or profile edit invalidates the confirmation. Above ₹2,000, the first confirmation returns a fresh second confirmation ID without creating an order.

## Genie

The browser calls `POST /api/genie/chat` and receives server-sent events for text, tool activity, cart updates, previews, and placed orders. The Genie server uses the official SDK's in-process MCP transport to call the same tool registry exposed over Streamable HTTP. Ollama chooses the next tool or a short reply using schema-constrained decisions; Genie validates inputs again at the MCP boundary. The model uses previous turns to resolve follow-ups and is prompted to ask one short question if it can't choose a dish or identify the cart item.

Common explicit chat limits (for example `under ₹300`, `within 30 minutes`, or `no peanuts`) are retained across chat edits and applied to discovery, cart additions, and preview. The model handles other phrasings. Account dietary and allergen rules remain enforced by the commerce store. The browser receives a unique reply ID for each preview, while the corresponding MCP confirmation ID stays on the server. `place_order` is never a model action: a standalone affirmative reply must match the current preview's reply ID. Above ₹2,000, a fresh reply ID is issued for the second approval. A bearer token proves the account identity; it does not prove what a user said in an external client's chat.

For comparison requests, `src/compare-meals.js` reads the cart, searches restaurants, and fetches eligible menus through MCP. Ranking uses menu values, so every label on a comparison card is verifiable. A nonempty cart restricts the search to its restaurant and remaining budget. A choice ID binds selection to the latest card; only selecting a dish writes to the cart. Cancellation has its own confirmation and the commerce store checks the order's current status when it executes.

The local intent runner starts an isolated copy of the service and drives authenticated HTTP chat; results and remaining deployment work are in the README.

### Conversation and action state

**Agent credentials:** the authenticated dashboard issues named personal access tokens separately from login sessions. SQLite stores the token's hash, owner, display name, public ID and expiry in `agent_tokens`. Only `/mcp` accepts this credential type; each HTTP request checks current ownership/profile and expiry. Revocation deletes one owner-scoped row. The raw value leaves the server only in the uncached creation response and is not stored in browser storage. Login and evaluation tokens retain their original behavior.

The browser creates an account-owned conversation on its first turn. SQLite stores the user message before execution, then saves the assistant's text and tool-outcome summaries together with the conversation's dietary limits, alternative-search mode and last order reference. The agent reads the last four completed exchanges (or an interruption marker) for context; menu, cart and order facts still come from live MCP calls. For example, a short dish follow-up checks the cart before answering, and replacement searches budget against the item being swapped.

Conversation history and commerce state have different lifetimes. Saved chats survive restarts; executable preview and selection handles stay in memory, scoped to a conversation and bearer session. Prior cards reopen as text, not active buttons. Starting a conversation never clears the account's cart. Clients omitting `conversation_id` retain the earlier temporary session-based chat.

```text
Browser ── authenticated chat POST / streamed events ── Genie
                                                      ├─ deterministic cart/approval paths
                                                      ├─ local Ollama for language/tool selection
                                                      └─ in-process MCP client ─┐
External assistant ── bearer + Streamable HTTP /mcp ── same tool definitions ─┴─ commerce store
Browser receipt ← authenticated SSE ← order-status simulator                        │
Public snapshot reader ── expiring share capability ── snapshot only                 SQLite
Signed-in group guest ── separate add-only capability ── validated host cart write    │
```

**Data model:** a user owns sessions, one current cart, order receipts, and conversations. Cart items belong to their cart. A confirmation belongs to one user and is invalidated by cart/profile edits. Each conversation owns ordered turns and at most one active shared snapshot. Each cart owns at most one group invite; cart deletion cascades to that invite. Snapshot and group keys are independent 32-byte capabilities stored as hashes. No invitation grants the host's login or order authority.

**Trade-offs:** sharing snapshots avoids a second live multi-writer chat protocol and keeps later turns private. Group additions reuse the same transactional cart write as checkout clients. “Usual” is computed from the owner’s non-cancelled order receipts by frequency, with recent orders breaking ties; current profile and availability are checked again. Status SSE sends only changes, closes at a terminal state, and checks session validity between updates. Hosted test instances need persistent storage and streaming-capable HTTPS ingress.
