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

## Next integrations

Genie will call the tools through an MCP client and show the preview in chat. Genie must gate checkout on a fresh user reply for the current preview, and ask again before using the second ID for an above-₹2,000 order. A bearer token proves the account identity; it does not prove what a user said in an external client's chat. The intent eval runner will drive the Genie path.
