import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dishRestriction, getDish, getMenu, getRestaurant, haversineKm, normalizeCityAddress, orderableRestaurant, travelMinutes } from './catalogue.js';
import { CommerceError } from './errors.js';

const CONFIRMATION_TTL = 5 * 60_000;
const ORDER_STAGES = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];

export function openStore(path, { now = Date.now, stageMs = 20_000 } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, profile TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS agent_tokens (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), token_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS agent_tokens_by_owner ON agent_tokens(user_id);
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id), max_total INTEGER
    );
    CREATE TABLE IF NOT EXISTS cart_items (
      user_id TEXT NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 99),
      PRIMARY KEY (user_id, dish_id)
    );
    CREATE TABLE IF NOT EXISTS group_invites (
      user_id TEXT PRIMARY KEY REFERENCES carts(user_id) ON DELETE CASCADE,
      restaurant_id TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      user_id TEXT PRIMARY KEY REFERENCES users(id), id TEXT NOT NULL,
      expires_at INTEGER NOT NULL, second_confirmation INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      placed_at INTEGER NOT NULL, cancelled_at INTEGER, receipt TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), title TEXT NOT NULL,
      updated INTEGER NOT NULL, context TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS conversations_by_user ON conversations(user_id, updated DESC);
    CREATE TABLE IF NOT EXISTS chat_turns (
      id INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
      message TEXT NOT NULL, answer TEXT NOT NULL DEFAULT 'Reply interrupted. Check your cart before retrying.'
    );
    CREATE INDEX IF NOT EXISTS turns_by_conversation ON chat_turns(conversation_id, id);
    CREATE INDEX IF NOT EXISTS orders_by_user ON orders(user_id, placed_at DESC);
    CREATE TABLE IF NOT EXISTS shared_chats (
      conversation_id TEXT PRIMARY KEY REFERENCES conversations(id), key_hash TEXT NOT NULL UNIQUE,
      snapshot TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_clients (
      client_id TEXT PRIMARY KEY, client_name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS oauth_codes (
      code TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), client_id TEXT NOT NULL,
      client_name TEXT NOT NULL, redirect_uri TEXT NOT NULL, code_challenge TEXT NOT NULL, expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS password_resets (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS password_resets_by_user ON password_resets(user_id);
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY, value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL UNIQUE, p256dh TEXT NOT NULL, auth TEXT NOT NULL,
      user_agent TEXT, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS push_subs_by_user ON push_subscriptions(user_id);
    CREATE TABLE IF NOT EXISTS order_notification_state (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      last_notified_status TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      order_id TEXT UNIQUE REFERENCES orders(id),
      confirmation_id TEXT,
      idempotency_key TEXT,
      transaction_id TEXT NOT NULL UNIQUE,
      gateway TEXT NOT NULL DEFAULT 'demo',
      method TEXT NOT NULL,
      instrument_label TEXT,
      status TEXT NOT NULL,
      amount INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'INR',
      failure_reason TEXT,
      cart_snapshot TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS payments_idempotency ON payments(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS payments_by_user ON payments(user_id, created_at DESC);
    CREATE TABLE IF NOT EXISTS riders (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      phone TEXT,
      city TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      service_radius_km REAL NOT NULL DEFAULT 8,
      available INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rider_sessions (
      token_hash TEXT PRIMARY KEY,
      rider_id TEXT NOT NULL REFERENCES riders(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS rider_assignments (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      rider_id TEXT NOT NULL REFERENCES riders(id),
      distance_km REAL NOT NULL,
      status TEXT NOT NULL,
      rider_lat REAL NOT NULL,
      rider_lng REAL NOT NULL,
      accepted_at INTEGER NOT NULL,
      picked_up_at INTEGER,
      delivered_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS rider_assignments_by_rider ON rider_assignments(rider_id, updated_at DESC);
  `);

  const hasColumn = (table, column) => db.prepare(`PRAGMA table_info(${table})`).all().some(col => col.name === column);
  if (!hasColumn('carts', 'version')) {
    db.exec('ALTER TABLE carts ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
  }
  if (!hasColumn('orders', 'idempotency_key')) {
    db.exec('ALTER TABLE orders ADD COLUMN idempotency_key TEXT');
  }
  if (!hasColumn('cart_items', 'added_by')) {
    db.exec('ALTER TABLE cart_items ADD COLUMN added_by TEXT');
  }
  if (!hasColumn('cart_items', 'note')) {
    db.exec('ALTER TABLE cart_items ADD COLUMN note TEXT');
  }
  if (!hasColumn('shared_chats', 'allow_group')) {
    db.exec('ALTER TABLE shared_chats ADD COLUMN allow_group INTEGER NOT NULL DEFAULT 0');
  }
  if (!hasColumn('shared_chats', 'guest_messages')) {
    db.exec("ALTER TABLE shared_chats ADD COLUMN guest_messages TEXT NOT NULL DEFAULT '[]'");
  }
  if (!hasColumn('carts', 'fulfillment_mode')) {
    db.exec("ALTER TABLE carts ADD COLUMN fulfillment_mode TEXT NOT NULL DEFAULT 'DELIVERY'");
  }
  if (!hasColumn('carts', 'dine_in_at')) {
    db.exec('ALTER TABLE carts ADD COLUMN dine_in_at TEXT');
  }
  if (!hasColumn('carts', 'party_size')) {
    db.exec('ALTER TABLE carts ADD COLUMN party_size INTEGER');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS orders_idempotency ON orders(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL');

  // Prune expired ephemeral rows on startup.
  const startupTime = now();
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(startupTime);
  db.prepare('DELETE FROM confirmations WHERE expires_at <= ?').run(startupTime);
  db.prepare('DELETE FROM shared_chats WHERE expires_at <= ?').run(startupTime);
  db.prepare('DELETE FROM group_invites WHERE expires_at <= ?').run(startupTime);
  db.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?').run(startupTime);
  db.prepare('DELETE FROM password_resets WHERE expires_at <= ?').run(startupTime);
  db.prepare('DELETE FROM rider_sessions WHERE expires_at <= ?').run(startupTime);

  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  const run = (sql, ...args) => db.prepare(sql).run(...args);

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function publicUser(row) {
    return { id: row.id, ...JSON.parse(row.profile) };
  }

  function conversation(user, id) {
    const row = get('SELECT id,title,context FROM conversations WHERE user_id=? AND id=?', user.id, id);
    if (!row) throw new CommerceError(404, 'CHAT_NOT_FOUND', 'Conversation not found.');
    return row;
  }

  function currentUser(id) {
    return publicUser(get('SELECT id, profile FROM users WHERE id = ?', id));
  }

  function addSession(userId, session) {
    run('INSERT INTO sessions VALUES (?, ?, ?)', session.hash, userId, session.expiresAt);
  }

  function createUser(profile, session, email = null, passwordHash = null) {
    return transaction(() => {
      if (email && get('SELECT id FROM users WHERE email = ?', email)) {
        throw new CommerceError(409, 'EMAIL_TAKEN', 'Email is already registered.');
      }
      const userId = randomUUID();
      run('INSERT INTO users VALUES (?, ?, ?, ?)', userId, email, passwordHash, JSON.stringify(profile));
      addSession(userId, session);
      return { id: userId, ...profile };
    });
  }

  function invalidateCheckout(userId) {
    run('DELETE FROM confirmations WHERE user_id = ?', userId);
  }

  function cartRows(userId) {
    return all('SELECT dish_id, quantity, added_by, note FROM cart_items WHERE user_id = ? ORDER BY dish_id', userId);
  }

  function loadCart(user) {
    const items = cartRows(user.id).map(row => {
      const dish = getDish(row.dish_id);
      return {
        ...dish,
        quantity: row.quantity,
        subtotal: dish.price * row.quantity,
        ...(row.added_by && { added_by: row.added_by }),
        ...(row.note && { note: row.note }),
      };
    });
    const restaurantId = items[0]?.restaurant_id ?? null;
    const total = items.reduce((sum, item) => sum + item.subtotal, 0);
    const cartRow = get('SELECT max_total, version, fulfillment_mode, dine_in_at, party_size FROM carts WHERE user_id = ?', user.id);
    const maxTotal = cartRow?.max_total ?? null;
    const version = cartRow?.version ?? 1;
    const fulfillment_mode = cartRow?.fulfillment_mode === 'DINE_IN' ? 'DINE_IN' : 'DELIVERY';
    const dine_in_at = fulfillment_mode === 'DINE_IN' ? (cartRow?.dine_in_at ?? null) : null;
    const party_size = fulfillment_mode === 'DINE_IN' ? (cartRow?.party_size ?? 2) : null;
    return {
      restaurant_id: restaurantId, items, total, max_total: maxTotal, currency: 'INR', version,
      fulfillment_mode, ...(dine_in_at && { dine_in_at }), ...(party_size !== null && { party_size }),
    };
  }

  function updateProfile(user, profile) {
    return transaction(() => {
      const previous = currentUser(user.id);
      const normalized = { ...profile, address: normalizeCityAddress(profile.city, profile.address) };
      run('UPDATE users SET profile = ? WHERE id = ?', JSON.stringify(normalized), user.id);
      if (normalized.city !== previous.city) {
        run('DELETE FROM carts WHERE user_id = ?', user.id);
      } else {
        for (const row of cartRows(user.id)) {
          if (dishRestriction(getDish(row.dish_id), normalized)) {
            run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, row.dish_id);
          }
        }
        if (!cartRows(user.id).length) run('DELETE FROM carts WHERE user_id = ?', user.id);
      }
      invalidateCheckout(user.id);
      return { id: user.id, ...normalized };
    });
  }

  function checkBudget(total, maxTotal) {
    if (maxTotal !== null && total > maxTotal) {
      throw new CommerceError(409, 'OVER_BUDGET', `The cart total exceeds ₹${maxTotal}.`);
    }
  }

  function checkDish(dish, user) {
    const restriction = dishRestriction(dish, user);
    if (restriction === 'UNVERIFIED_ALLERGEN') {
      throw new CommerceError(409, restriction, 'The catalogue does not label one of your allergens, so this dish cannot be verified.');
    }
    if (restriction) {
      throw new CommerceError(409, restriction, 'The dish conflicts with your dietary or allergen profile.');
    }
  }

  function groupOwner(key, guest) {
    const invite = get('SELECT * FROM group_invites WHERE key_hash=? AND expires_at>?', createHash('sha256').update(key).digest('hex'), now());
    if (!invite) throw new CommerceError(404, 'GROUP_CLOSED', 'This group invite has expired or closed.');
    const owner = currentUser(invite.user_id);
    if (owner.city !== guest.city) throw new CommerceError(409, 'GROUP_CITY', 'Your profile must be in the group’s city.');
    const cart = loadCart(owner);
    if (cart.restaurant_id !== invite.restaurant_id) throw new CommerceError(409, 'GROUP_CHANGED', 'The host changed restaurants. Request a fresh invite.');
    orderableRestaurant(cart.restaurant_id, owner);
    return { owner, cart, invite };
  }

  function changeCart(user, input, mode, groupKey) {
    return transaction(() => {
      const actor = currentUser(user.id);
      const actorEmail = get('SELECT email FROM users WHERE id = ?', user.id)?.email ?? null;
      user = actor;
      const dish = getDish(input.dish_id);
      let addedBy = groupKey ? (actorEmail?.split('@')[0] || 'Friend') : 'You';
      if (groupKey) {
        checkDish(dish, user);
        const group = groupOwner(groupKey, user);
        user = group.owner;
        const groupMax = group.cart.max_total ?? user.budget;
        input = {
          dish_id: dish.id, quantity: input.quantity,
          ...(groupMax != null && { max_total: groupMax }),
          note: input.note,
        };
      }
      const cart = loadCart(user);
      if (input.expected_version !== undefined && cart.version !== input.expected_version) {
        throw new CommerceError(409, 'CART_VERSION_CONFLICT', 'The cart was updated by someone else. Refresh and retry.');
      }
      const existing = cart.items.find(item => item.id === dish.id);
      const replacing = mode === 'replace' ? cart.items.find(item => item.id === input.replace_dish_id) : null;
      if (mode === 'replace' && (!replacing || replacing.id === dish.id)) {
        throw new CommerceError(409, 'INVALID_REPLACEMENT', 'Choose a different dish to replace an existing cart item.');
      }
      const requested = input.quantity ?? replacing?.quantity ?? 1;
      const quantity = mode === 'set' ? requested : (existing?.quantity ?? 0) + requested;
      if (quantity > 99) throw new CommerceError(409, 'QUANTITY_LIMIT', 'Quantity cannot exceed 99 per dish.');
      const maxTotal = cart.max_total === null ? input.max_total ?? null
        : Math.min(cart.max_total, input.max_total ?? Infinity);
      checkBudget(cart.total - (existing?.subtotal ?? 0) - (replacing?.subtotal ?? 0) + dish.price * quantity, maxTotal);

      if (quantity > 0) {
        const restaurant = orderableRestaurant(dish.restaurant_id, user);
        checkDish(dish, user);
        checkDish(dish, { diet: input.diet, allergens: input.exclude_allergens ?? [] });
        if (input.max_eta !== undefined && dish.prep_minutes + travelMinutes(restaurant, user.address) > input.max_eta) {
          throw new CommerceError(409, 'ETA_LIMIT', 'The dish exceeds the requested delivery time.');
        }
        if (dish.spice_level < (input.min_spice ?? 0) || dish.spice_level > (input.max_spice ?? 5)) {
          throw new CommerceError(409, 'SPICE_LIMIT', 'The dish is outside the requested spice range.');
        }
        const remaining = cart.items.find(item => item.id !== replacing?.id);
        if (remaining && remaining.restaurant_id !== dish.restaurant_id) {
          throw new CommerceError(409, 'RESTAURANT_MISMATCH', 'A cart can contain dishes from only one restaurant.');
        }
        if (replacing) run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, replacing.id);
        run(`INSERT INTO carts (user_id, max_total, version) VALUES (?, ?, 1) ON CONFLICT(user_id)
          DO UPDATE SET max_total = excluded.max_total, version = carts.version + 1`, user.id, maxTotal);
        run(`INSERT INTO cart_items (user_id, dish_id, quantity, added_by, note) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, dish_id)
          DO UPDATE SET quantity = excluded.quantity,
            added_by = COALESCE(cart_items.added_by, excluded.added_by),
            note = COALESCE(excluded.note, cart_items.note)`, user.id, dish.id, quantity, addedBy, input.note ?? null);
      } else {
        run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dish.id);
        if (cartRows(user.id).length) run('UPDATE carts SET max_total = ?, version = version + 1 WHERE user_id = ?', maxTotal, user.id);
        else run('DELETE FROM carts WHERE user_id = ?', user.id);
      }

      invalidateCheckout(user.id);
      const updated = loadCart(user);
      if (groupKey && quantity > 0) {
        const latestChat = get('SELECT id FROM conversations WHERE user_id = ? ORDER BY updated DESC, rowid DESC LIMIT 1', user.id);
        const chatId = latestChat?.id ?? randomUUID();
        if (!latestChat) {
          run('INSERT INTO conversations(id, user_id, title, updated) VALUES(?, ?, ?, ?)', chatId, user.id, 'Group order', now());
        }
        const noteText = input.note ? ` (${input.note})` : '';
        run('INSERT INTO chat_turns(conversation_id, message, answer) VALUES(?, ?, ?)',
          chatId,
          `[Group · ${addedBy}] Added ${requested} × ${dish.name}${noteText}`,
          `Added to your shared cart (total ₹${updated.total}). Ask to preview your cart when ready to check out.`);
        run('UPDATE conversations SET updated = ? WHERE id = ?', now(), chatId);
      }
      return updated;
    });
  }

  function checkout(user) {
    const cart = loadCart(user);
    if (!cart.items.length) throw new CommerceError(409, 'EMPTY_CART', 'Add a dish before checking out.');
    const restaurant = orderableRestaurant(cart.restaurant_id, user);
    for (const dish of cart.items) checkDish(dish, user);
    checkBudget(cart.total, cart.max_total);
    const prep = Math.max(...cart.items.map(item => item.prep_minutes));
    const isDineIn = cart.fulfillment_mode === 'DINE_IN';
    return {
      ...cart,
      address: isDineIn ? { label: `${restaurant.name} (Dine-In)`, lat: restaurant.lat, lng: restaurant.lng } : user.address,
      eta_minutes: isDineIn ? prep : prep + travelMinutes(restaurant, user.address),
    };
  }

  function issueConfirmation(userId, time, second) {
    const id = randomUUID();
    const expiresAt = time + CONFIRMATION_TTL;
    run(`INSERT INTO confirmations VALUES (?, ?, ?, ?) ON CONFLICT(user_id)
      DO UPDATE SET id = excluded.id, expires_at = excluded.expires_at,
      second_confirmation = excluded.second_confirmation`, userId, id, expiresAt, Number(second));
    return { confirmation_id: id, expires_at: new Date(expiresAt).toISOString() };
  }

  function previewOrder(user) {
    return transaction(() => {
      user = currentUser(user.id);
      const cart = checkout(user);
      return { ...cart, ...issueConfirmation(user.id, now(), false), requires_second_confirmation: cart.total > 2000 };
    });
  }

  function paymentForOrder(orderId, fallbackAmount) {
    const row = get('SELECT transaction_id, method, instrument_label, status, amount, updated_at FROM payments WHERE order_id = ?', orderId);
    if (!row) return { transaction_id: `COD-${orderId.slice(0, 8).toUpperCase()}`, method: 'COD', status: 'PENDING', amount: fallbackAmount, instrument_label: 'Pay on Delivery' };
    return {
      transaction_id: row.transaction_id,
      method: row.method,
      status: row.status,
      amount: row.amount,
      instrument_label: row.instrument_label ?? null,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  const RIDER_STAGE_TO_ORDER = {
    ACCEPTED: 'ACCEPTED',
    PICKED_UP: 'PREPARING',
    OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
    DELIVERED: 'DELIVERED',
  };
  const RIDER_NEXT_STAGE = {
    ACCEPTED: 'PICKED_UP',
    PICKED_UP: 'OUT_FOR_DELIVERY',
    OUT_FOR_DELIVERY: 'DELIVERED',
  };

  function deliveryAgentForOrder(orderId) {
    const row = get(`SELECT a.*, r.name, r.phone, r.city
      FROM rider_assignments a JOIN riders r ON r.id = a.rider_id
      WHERE a.order_id = ?`, orderId);
    if (!row) return null;
    return {
      id: row.rider_id,
      name: row.name,
      phone: row.phone ?? null,
      city: row.city,
      lat: row.rider_lat,
      lng: row.rider_lng,
      distance_km: Number(row.distance_km.toFixed(2)),
      status: row.status,
      updated_at: new Date(row.updated_at).toISOString(),
    };
  }

  function orderView(row, time) {
    const stage = Math.min(ORDER_STAGES.length - 1, Math.floor(Math.max(0, time - row.placed_at) / stageMs));
    const receipt = JSON.parse(row.receipt);
    const agent = deliveryAgentForOrder(row.id);
    const status = row.cancelled_at !== null
      ? 'CANCELLED'
      : agent ? (RIDER_STAGE_TO_ORDER[agent.status] ?? ORDER_STAGES[stage]) : ORDER_STAGES[stage];
    return {
      id: row.id,
      ...receipt,
      placed_at: new Date(row.placed_at).toISOString(),
      status,
      payment: paymentForOrder(row.id, receipt.total),
      ...(agent && { delivery_agent: agent }),
    };
  }

  function placeOrder(user, confirmationId, idempotencyKey = null) {
    return transaction(() => {
      user = currentUser(user.id);
      const time = now();
      if (idempotencyKey) {
        const previous = get('SELECT * FROM orders WHERE user_id = ? AND idempotency_key = ?', user.id, idempotencyKey);
        if (previous) return { status: 'PLACED', order: orderView(previous, time) };
      }
      const confirmation = get('SELECT * FROM confirmations WHERE user_id = ? AND id = ?', user.id, confirmationId);
      if (!confirmation || confirmation.expires_at <= time) {
        throw new CommerceError(409, 'INVALID_CONFIRMATION', 'Preview the current cart for a fresh confirmation ID.');
      }
      const cart = checkout(user);
      if (cart.total > 2000 && !confirmation.second_confirmation) {
        return {
          status: 'RECONFIRM_REQUIRED', ...cart,
          ...issueConfirmation(user.id, time, true),
        };
      }
      const id = randomUUID();
      const receipt = JSON.stringify(cart);
      run('INSERT INTO orders (id, user_id, placed_at, receipt, idempotency_key) VALUES (?, ?, ?, ?, ?)',
        id, user.id, time, receipt, idempotencyKey);
      const codTxn = `COD-${randomBytes(5).toString('hex').toUpperCase()}`;
      run(`INSERT INTO payments (id, user_id, order_id, confirmation_id, idempotency_key, transaction_id, gateway, method, instrument_label, status, amount, currency, failure_reason, cart_snapshot, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'cod', 'COD', 'Pay on Delivery', 'PENDING', ?, 'INR', NULL, NULL, ?, ?)`,
      randomUUID(), user.id, id, confirmationId, idempotencyKey ? `cod:${idempotencyKey}` : null, codTxn, cart.total, time, time);
      invalidateCheckout(user.id);
      run('DELETE FROM carts WHERE user_id = ?', user.id);
      return { status: 'PLACED', order: orderView({ id, receipt, placed_at: time, cancelled_at: null }, time) };
    });
  }

  function paymentSessionView(row, time) {
    const cart = row.cart_snapshot ? JSON.parse(row.cart_snapshot) : null;
    const linkedOrder = row.order_id ? get('SELECT * FROM orders WHERE id = ? AND user_id = ?', row.order_id, row.user_id) : null;
    return {
      session_id: row.id,
      transaction_id: row.transaction_id,
      gateway: row.gateway,
      method: row.method,
      instrument_label: row.instrument_label ?? null,
      status: row.status,
      amount: row.amount,
      currency: row.currency,
      confirmation_id: row.confirmation_id,
      failure_reason: row.failure_reason ?? null,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
      ...(cart && {
        items: cart.items,
        eta_minutes: cart.eta_minutes,
        address: cart.address,
        restaurant_id: cart.restaurant_id,
      }),
      ...(linkedOrder && { order: orderView(linkedOrder, time) }),
    };
  }

  function getPaymentRow(userId, sessionId) {
    const row = get('SELECT * FROM payments WHERE id = ? AND user_id = ?', sessionId, userId);
    if (!row) throw new CommerceError(404, 'PAYMENT_NOT_FOUND', 'Payment session not found.');
    return row;
  }

  function createPaymentSession(user, confirmationId, idempotencyKey, paymentService) {
    return transaction(() => {
      user = currentUser(user.id);
      const time = now();
      if (idempotencyKey) {
        const previous = get('SELECT * FROM payments WHERE user_id = ? AND idempotency_key = ?', user.id, idempotencyKey);
        if (previous) return { replayed: true, session: paymentSessionView(previous, time) };
      }
      const confirmation = get('SELECT * FROM confirmations WHERE user_id = ? AND id = ?', user.id, confirmationId);
      if (!confirmation || confirmation.expires_at <= time) {
        throw new CommerceError(409, 'INVALID_CONFIRMATION', 'Preview the current cart for a fresh confirmation ID.');
      }
      const cart = checkout(user);
      if (cart.total > 2000 && !confirmation.second_confirmation) {
        return {
          reconfirm_required: true,
          preview: { ...cart, ...issueConfirmation(user.id, time, true), requires_second_confirmation: true },
        };
      }
      const created = paymentService.createSession({ user, amount: cart.total, currency: 'INR', confirmationId, idempotencyKey });
      const snapshot = JSON.stringify(cart);
      run(`INSERT INTO payments (id, user_id, order_id, confirmation_id, idempotency_key, transaction_id, gateway, method, instrument_label, status, amount, currency, failure_reason, cart_snapshot, created_at, updated_at)
        VALUES (?, ?, NULL, ?, ?, ?, ?, 'ONLINE', NULL, 'PENDING', ?, ?, NULL, ?, ?, ?)`,
      created.id, user.id, confirmationId, idempotencyKey, created.transactionId, created.gateway, created.amount, created.currency, snapshot, time, time);
      const saved = getPaymentRow(user.id, created.id);
      return { replayed: false, session: paymentSessionView(saved, time) };
    });
  }

  function processPaymentSession(user, sessionId, input, paymentService) {
    return transaction(() => {
      user = currentUser(user.id);
      const time = now();
      const row = getPaymentRow(user.id, sessionId);
      if (row.status === 'SUCCESS') {
        return { replayed: true, session: paymentSessionView(row, time) };
      }
      if (row.status === 'CANCELLED') {
        throw new CommerceError(409, 'PAYMENT_CANCELLED', 'This payment was cancelled. Start a new payment or switch to Pay on Delivery.');
      }
      if (!['PENDING', 'FAILED'].includes(row.status)) {
        throw new CommerceError(409, 'INVALID_PAYMENT_STATE', 'This payment cannot be processed.');
      }

      const cart = checkout(user);
      if (cart.total !== row.amount) {
        throw new CommerceError(409, 'CART_CHANGED', 'Your cart changed after starting payment. Return to cart and review your order again.');
      }

      const result = paymentService.processPayment({
        session: { id: row.id, amount: row.amount, currency: row.currency },
        method: input.method,
        details: { upi_id: input.upi_id, card_number: input.card_number, bank: input.bank },
      });
      const verified = paymentService.verifyPayment({
        session: { id: row.id, amount: row.amount, currency: row.currency },
        result,
      });
      if (!verified.verified) {
        throw new CommerceError(409, 'PAYMENT_VERIFY_FAILED', verified.reason || 'Payment verification failed.');
      }

      if (verified.status === 'FAILED') {
        run(`UPDATE payments SET method = ?, instrument_label = ?, transaction_id = ?, status = 'FAILED',
          failure_reason = ?, updated_at = ? WHERE id = ? AND user_id = ?`,
        input.method, verified.instrumentLabel, verified.transactionId, verified.failureReason, time, row.id, user.id);
        return { replayed: false, session: paymentSessionView(getPaymentRow(user.id, row.id), time) };
      }

      const orderId = randomUUID();
      const receipt = JSON.stringify(cart);
      run('INSERT INTO orders (id, user_id, placed_at, receipt, idempotency_key) VALUES (?, ?, ?, ?, ?)',
        orderId, user.id, time, receipt, `pay:${row.id}`);
      run(`UPDATE payments SET order_id = ?, method = ?, instrument_label = ?, transaction_id = ?, status = 'SUCCESS',
        failure_reason = NULL, updated_at = ? WHERE id = ? AND user_id = ?`,
      orderId, input.method, verified.instrumentLabel, verified.transactionId, time, row.id, user.id);
      invalidateCheckout(user.id);
      run('DELETE FROM carts WHERE user_id = ?', user.id);
      return { replayed: false, session: paymentSessionView(getPaymentRow(user.id, row.id), time) };
    });
  }

  function cancelPaymentSession(user, sessionId) {
    return transaction(() => {
      const time = now();
      const row = getPaymentRow(user.id, sessionId);
      if (row.status === 'CANCELLED') return paymentSessionView(row, time);
      if (row.status === 'SUCCESS') {
        throw new CommerceError(409, 'PAYMENT_ALREADY_COMPLETED', 'Completed payments cannot be cancelled here.');
      }
      run(`UPDATE payments SET status = 'CANCELLED', failure_reason = 'Cancelled by user.', updated_at = ? WHERE id = ? AND user_id = ?`,
        time, row.id, user.id);
      return paymentSessionView(getPaymentRow(user.id, row.id), time);
    });
  }

  function getOrderRow(userId, id) {
    const row = get('SELECT * FROM orders WHERE user_id = ? AND id = ?', userId, id);
    if (!row) throw new CommerceError(404, 'ORDER_NOT_FOUND', 'Order not found.');
    return row;
  }

  function cancelOrder(user, id) {
    return transaction(() => {
      const row = getOrderRow(user.id, id);
      const time = now();
      const order = orderView(row, time);
      if (order.status === 'CANCELLED') return order;
      if (order.status === 'OUT_FOR_DELIVERY' || order.status === 'DELIVERED') {
        throw new CommerceError(409, 'TOO_LATE_TO_CANCEL', 'Order has already left the restaurant.');
      }
      run('UPDATE orders SET cancelled_at = ? WHERE id = ? AND user_id = ?', time, id, user.id);
      return { ...order, status: 'CANCELLED' };
    });
  }

  function publicRider(row) {
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      phone: row.phone ?? null,
      city: row.city,
      lat: row.lat,
      lng: row.lng,
      service_radius_km: row.service_radius_km,
      available: Boolean(row.available),
    };
  }

  function createRider(input, passwordHash, session) {
    return transaction(() => {
      if (get('SELECT 1 FROM riders WHERE email = ?', input.email)) {
        throw new CommerceError(409, 'EMAIL_EXISTS', 'A delivery partner account already uses that email.');
      }
      const id = randomUUID();
      run(`INSERT INTO riders (id, name, email, password_hash, phone, city, lat, lng, service_radius_km, available, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      id, input.name, input.email, passwordHash, input.phone ?? null, input.city, input.lat, input.lng, input.service_radius_km, now());
      run('INSERT INTO rider_sessions (token_hash, rider_id, expires_at) VALUES (?, ?, ?)', session.hash, id, session.expiresAt);
      return publicRider(get('SELECT * FROM riders WHERE id = ?', id));
    });
  }

  function riderOrderCard(row, assignment, restaurant, distanceKm) {
    const receipt = JSON.parse(row.receipt);
    const payment = paymentForOrder(row.id, receipt.total);
    return {
      order_id: row.id,
      restaurant_id: receipt.restaurant_id,
      restaurant_name: restaurant.name,
      restaurant_lat: restaurant.lat,
      restaurant_lng: restaurant.lng,
      distance_km: Number(distanceKm.toFixed(2)),
      drop_label: receipt.address?.label ?? 'Customer address',
      item_count: receipt.items.reduce((sum, i) => sum + i.quantity, 0),
      items: receipt.items.map(i => ({ name: i.name, quantity: i.quantity })),
      total: receipt.total,
      payment_method: payment.method,
      payment_status: payment.status,
      status: assignment ? assignment.status : 'AWAITING_RIDER',
      placed_at: new Date(row.placed_at).toISOString(),
      ...(assignment && {
        accepted_at: new Date(assignment.accepted_at).toISOString(),
        updated_at: new Date(assignment.updated_at).toISOString(),
      }),
    };
  }

  function riderAvailableOrders(rider) {
    const time = now();
    const rows = all(`SELECT o.* FROM orders o
      LEFT JOIN rider_assignments a ON a.order_id = o.id
      WHERE o.cancelled_at IS NULL AND a.order_id IS NULL
      ORDER BY o.placed_at DESC LIMIT 100`);
    const matches = [];
    for (const row of rows) {
      const stage = Math.min(ORDER_STAGES.length - 1, Math.floor(Math.max(0, time - row.placed_at) / stageMs));
      if (ORDER_STAGES[stage] === 'DELIVERED') continue;
      const receipt = JSON.parse(row.receipt);
      if (receipt.fulfillment_mode === 'DINE_IN') continue;
      let restaurant;
      try { restaurant = getRestaurant(receipt.restaurant_id, { city: rider.city }); }
      catch { continue; }
      const distanceKm = haversineKm(rider.lat, rider.lng, restaurant.lat, restaurant.lng);
      if (distanceKm <= rider.service_radius_km) {
        matches.push(riderOrderCard(row, null, restaurant, distanceKm));
      }
    }
    return matches.sort((a, b) => a.distance_km - b.distance_km);
  }

  function riderActiveOrders(rider) {
    const rows = all(`SELECT o.*, a.distance_km, a.status AS assign_status, a.accepted_at, a.updated_at
      FROM rider_assignments a JOIN orders o ON o.id = a.order_id
      WHERE a.rider_id = ?
      ORDER BY a.updated_at DESC LIMIT 40`, rider.id);
    return rows.map(row => {
      const receipt = JSON.parse(row.receipt);
      let restaurant;
      try { restaurant = getRestaurant(receipt.restaurant_id, { city: rider.city }); }
      catch { restaurant = { name: receipt.restaurant_id, lat: rider.lat, lng: rider.lng }; }
      const assignment = {
        status: row.cancelled_at !== null ? 'CANCELLED' : row.assign_status,
        accepted_at: row.accepted_at,
        updated_at: row.updated_at,
      };
      return riderOrderCard(row, assignment, restaurant, row.distance_km);
    });
  }

  function riderAcceptOrder(rider, orderId) {
    return transaction(() => {
      const time = now();
      const freshRider = get('SELECT * FROM riders WHERE id = ?', rider.id);
      if (!freshRider) throw new CommerceError(404, 'RIDER_NOT_FOUND', 'Delivery partner not found.');
      if (!freshRider.available) {
        throw new CommerceError(409, 'RIDER_OFFLINE', 'Switch your status to Available before accepting orders.');
      }
      const row = get('SELECT * FROM orders WHERE id = ?', orderId);
      if (!row) throw new CommerceError(404, 'ORDER_NOT_FOUND', 'Order not found.');
      if (row.cancelled_at !== null) throw new CommerceError(409, 'ORDER_CANCELLED', 'This order was cancelled.');
      const existing = get('SELECT * FROM rider_assignments WHERE order_id = ?', orderId);
      if (existing) {
        if (existing.rider_id === freshRider.id) {
          const receipt = JSON.parse(row.receipt);
          const restaurant = getRestaurant(receipt.restaurant_id, { city: freshRider.city });
          return {
            assignment: riderOrderCard(row, existing, restaurant, existing.distance_km),
            customerOrder: { userId: row.user_id, order: orderView(row, time) },
          };
        }
        throw new CommerceError(409, 'ORDER_ALREADY_CLAIMED', 'Another delivery partner has already accepted this order.');
      }
      const receipt = JSON.parse(row.receipt);
      if (receipt.fulfillment_mode === 'DINE_IN') {
        throw new CommerceError(409, 'DINE_IN_ORDER', 'Dine-in pre-orders do not need a delivery partner.');
      }
      let restaurant;
      try {
        restaurant = getRestaurant(receipt.restaurant_id, { city: freshRider.city });
      } catch {
        throw new CommerceError(409, 'OUT_OF_SERVICE_AREA', `This order belongs to a different city than ${freshRider.city}.`);
      }
      const distanceKm = haversineKm(freshRider.lat, freshRider.lng, restaurant.lat, restaurant.lng);
      if (distanceKm > freshRider.service_radius_km) {
        throw new CommerceError(409, 'OUT_OF_SERVICE_AREA', `Restaurant is ${distanceKm.toFixed(1)} km away, outside your ${freshRider.service_radius_km} km service radius.`);
      }
      run(`INSERT INTO rider_assignments (order_id, rider_id, distance_km, status, rider_lat, rider_lng, accepted_at, updated_at)
        VALUES (?, ?, ?, 'ACCEPTED', ?, ?, ?, ?)`,
      orderId, freshRider.id, distanceKm, freshRider.lat, freshRider.lng, time, time);
      const saved = get('SELECT * FROM rider_assignments WHERE order_id = ?', orderId);
      return {
        assignment: riderOrderCard(row, saved, restaurant, distanceKm),
        customerOrder: { userId: row.user_id, order: orderView(row, time) },
      };
    });
  }

  function riderUpdateLocation(rider, input) {
    return transaction(() => {
      const time = now();
      const nextCity = input.city ?? rider.city;
      const nextRadius = input.service_radius_km ?? rider.service_radius_km;
      const nextAvailable = input.available === undefined ? (rider.available ? 1 : 0) : (input.available ? 1 : 0);
      run('UPDATE riders SET lat = ?, lng = ?, city = ?, service_radius_km = ?, available = ? WHERE id = ?',
        input.lat, input.lng, nextCity, nextRadius, nextAvailable, rider.id);
      run(`UPDATE rider_assignments SET rider_lat = ?, rider_lng = ?, updated_at = ?
        WHERE rider_id = ? AND status != 'DELIVERED'`, input.lat, input.lng, time, rider.id);
      return publicRider(get('SELECT * FROM riders WHERE id = ?', rider.id));
    });
  }

  function riderAdvanceOrder(rider, orderId, { status, lat, lng }) {
    return transaction(() => {
      const time = now();
      const assignment = get('SELECT * FROM rider_assignments WHERE order_id = ? AND rider_id = ?', orderId, rider.id);
      if (!assignment) throw new CommerceError(404, 'ASSIGNMENT_NOT_FOUND', 'Order is not assigned to you.');
      const row = get('SELECT * FROM orders WHERE id = ?', orderId);
      if (!row || row.cancelled_at !== null) throw new CommerceError(409, 'ORDER_CANCELLED', 'This order was cancelled.');
      if (assignment.status !== status) {
        if (RIDER_NEXT_STAGE[assignment.status] !== status) {
          throw new CommerceError(409, 'INVALID_TRANSITION', `Cannot move order from ${assignment.status} to ${status}.`);
        }
      }
      const nextLat = lat ?? assignment.rider_lat;
      const nextLng = lng ?? assignment.rider_lng;
      const pickedAt = status === 'PICKED_UP' ? (assignment.picked_up_at ?? time) : assignment.picked_up_at;
      const deliveredAt = status === 'DELIVERED' ? (assignment.delivered_at ?? time) : assignment.delivered_at;
      run(`UPDATE rider_assignments SET status = ?, rider_lat = ?, rider_lng = ?, picked_up_at = ?, delivered_at = ?, updated_at = ?
        WHERE order_id = ? AND rider_id = ?`,
      status, nextLat, nextLng, pickedAt, deliveredAt, time, orderId, rider.id);
      if (lat !== undefined && lng !== undefined) {
        run('UPDATE riders SET lat = ?, lng = ? WHERE id = ?', nextLat, nextLng, rider.id);
      }
      const updated = get('SELECT * FROM rider_assignments WHERE order_id = ?', orderId);
      const receipt = JSON.parse(row.receipt);
      const restaurant = getRestaurant(receipt.restaurant_id, { city: rider.city });
      return {
        assignment: riderOrderCard(row, updated, restaurant, updated.distance_km),
        customerOrder: { userId: row.user_id, order: orderView(row, time) },
      };
    });
  }

  return {
    close: () => db.close(),
    checkpoint: () => db.exec('PRAGMA wal_checkpoint(TRUNCATE)'),
    createUser,
    addSession,
    credentialsFor: email => get('SELECT id, password_hash FROM users WHERE email = ?', email),
    authenticate: tokenHash => {
      const row = get(`SELECT u.id, u.profile FROM users u JOIN sessions s ON s.user_id = u.id
        WHERE s.token_hash = ? AND s.expires_at > ?`, tokenHash, now());
      return row ? publicUser(row) : null;
    },
    revokeSession: hash => run('DELETE FROM sessions WHERE token_hash = ?', hash),
    createPasswordReset(email, tokenHash, ttlMs = 15 * 60_000) {
      return transaction(() => {
        const user = get('SELECT id FROM users WHERE email = ?', email);
        if (!user) return false;
        const time = now();
        run('DELETE FROM password_resets WHERE user_id = ? OR expires_at <= ?', user.id, time);
        run('INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)',
          tokenHash, user.id, time + ttlMs);
        return true;
      });
    },
    resetPasswordWithToken(tokenHash, passwordHash) {
      return transaction(() => {
        const time = now();
        const row = get('SELECT user_id FROM password_resets WHERE token_hash = ? AND expires_at > ?', tokenHash, time);
        if (!row) return false;
        run('UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, row.user_id);
        run('DELETE FROM password_resets WHERE user_id = ?', row.user_id);
        run('DELETE FROM sessions WHERE user_id = ?', row.user_id);
        return true;
      });
    },
    issueAgentToken(user, name, credential) {
      const createdAt = now();
      const account = get('SELECT email FROM users WHERE id=?', user.id);
      const lifetime = account.email ? 30 * 24 * 60 * 60_000 : 60 * 60_000;
      const id = randomUUID();
      const expiresAt = createdAt + lifetime;
      run('INSERT INTO agent_tokens VALUES(?,?,?,?,?,?)', id, user.id, credential.hash, name, createdAt, expiresAt);
      return { id, name, created_at: createdAt, expires_at: expiresAt };
    },
    agentTokens: user => all('SELECT id,name,created_at,expires_at FROM agent_tokens WHERE user_id=? ORDER BY created_at DESC,rowid DESC', user.id),
    authenticateAgent(hash) {
      const row = get(`SELECT u.id,u.profile FROM agent_tokens a JOIN users u ON u.id=a.user_id
        WHERE a.token_hash=? AND a.expires_at>?`, hash, now());
      return row ? publicUser(row) : null;
    },
    revokeAgentToken(user, id) {
      if (!run('DELETE FROM agent_tokens WHERE user_id=? AND id=?', user.id, id).changes) {
        throw new CommerceError(404, 'TOKEN_NOT_FOUND', 'Agent token not found.');
      }
    },
    inviteGroup(user) {
      const cart = loadCart(user);
      if (!cart.restaurant_id) throw new CommerceError(409, 'EMPTY_CART', 'Add a dish to your cart to choose the group restaurant first.');
      const key = randomBytes(32).toString('base64url');
      const expiresAt = now() + 60 * 60_000;
      run('INSERT OR REPLACE INTO group_invites VALUES(?,?,?,?)', user.id, cart.restaurant_id,
        createHash('sha256').update(key).digest('hex'), expiresAt);
      return { key, expires_at: new Date(expiresAt).toISOString() };
    },
    closeGroup: user => run('DELETE FROM group_invites WHERE user_id=?', user.id),
    groupMenu(user, key) {
      const { owner, cart, invite } = groupOwner(key, user);
      const menu = getMenu(owner, cart.restaurant_id, {});
      const maxTotal = cart.max_total ?? owner.budget ?? null;
      const remaining = maxTotal === null ? null : Math.max(0, maxTotal - cart.total);
      return {
        restaurant: menu.restaurant.name,
        city: owner.city,
        remaining,
        cart_total: cart.total,
        max_total: maxTotal,
        expires_at: new Date(invite.expires_at).toISOString(),
        current_items: cart.items.map(item => ({
          name: item.name,
          quantity: item.quantity,
          subtotal: item.subtotal,
          ...(item.added_by && { added_by: item.added_by }),
          ...(item.note && { note: item.note }),
        })),
        dishes: menu.dishes.filter(dish => !dishRestriction(dish, user) && dish.price <= (remaining ?? Infinity)),
      };
    },
    updateProfile,
    newConversation(user) {
      const id = randomUUID();
      run('INSERT INTO conversations(id,user_id,title,updated) VALUES(?,?,?,?)', id, user.id, 'New chat', now());
      return { id, title: 'New chat' };
    },
    conversations: user => all('SELECT id,title FROM conversations WHERE user_id=? ORDER BY updated DESC,rowid DESC', user.id),
    transcript(user, id) {
      const { title } = conversation(user, id);
      return { id, title, turns: all('SELECT message,answer FROM chat_turns WHERE conversation_id=? ORDER BY id', id) };
    },
    shareChat(user, id, { allowGroup = false } = {}) {
      return transaction(() => {
        const { title } = conversation(user, id);
        const turns = all('SELECT message,answer FROM chat_turns WHERE conversation_id=? ORDER BY id', id);
        if (!turns.length) throw new CommerceError(409, 'EMPTY_CHAT', 'Send a message before sharing.');
        const key = randomBytes(32).toString('base64url');
        const createdAt = now();
        const expiresAt = createdAt + 24 * 60 * 60_000;
        const snapshot = {
          title,
          turns,
          created_at: new Date(createdAt).toISOString(),
          expires_at: new Date(expiresAt).toISOString(),
        };
        run(`INSERT OR REPLACE INTO shared_chats (conversation_id, key_hash, snapshot, expires_at, allow_group, guest_messages)
          VALUES (?, ?, ?, ?, ?, '[]')`,
        id, createHash('sha256').update(key).digest('hex'), JSON.stringify(snapshot), expiresAt, allowGroup ? 1 : 0);
        return { key, expires_at: snapshot.expires_at, allow_group: Boolean(allowGroup) };
      });
    },
    revokeShare(user, id) {
      conversation(user, id);
      run('DELETE FROM shared_chats WHERE conversation_id=?', id);
    },
    createCollaborativeInvite(user, title) {
      return transaction(() => {
        const cart = loadCart(user);
        if (!cart.restaurant_id) {
          throw new CommerceError(409, 'EMPTY_CART', 'Add a dish to your cart to choose the group restaurant first.');
        }
        const restaurant = orderableRestaurant(cart.restaurant_id, user);
        const id = randomUUID();
        const createdAt = now();
        const expiresAt = createdAt + 24 * 60 * 60_000;
        const cleanTitle = (title || `Group order · ${restaurant.name}`).slice(0, 80);
        const turns = [{
          message: `Started group order at ${restaurant.name}`,
          answer: 'Share this link so friends can chat and add eligible dishes to your cart. Only you can place the order.',
        }];
        run('INSERT INTO conversations(id,user_id,title,updated) VALUES(?,?,?,?)', id, user.id, cleanTitle, createdAt);
        run('INSERT INTO chat_turns(conversation_id,message,answer) VALUES(?,?,?)', id, turns[0].message, turns[0].answer);
        const key = randomBytes(32).toString('base64url');
        const snapshot = {
          title: cleanTitle,
          turns,
          created_at: new Date(createdAt).toISOString(),
          expires_at: new Date(expiresAt).toISOString(),
        };
        run(`INSERT INTO shared_chats (conversation_id, key_hash, snapshot, expires_at, allow_group, guest_messages)
          VALUES (?, ?, ?, ?, 1, '[]')`,
        id, createHash('sha256').update(key).digest('hex'), JSON.stringify(snapshot), expiresAt);
        return {
          key,
          conversation_id: id,
          restaurant_id: restaurant.id,
          restaurant: restaurant.name,
          city: user.city,
          expires_at: snapshot.expires_at,
        };
      });
    },
    readShare(key) {
      const row = get(`SELECT s.conversation_id, s.snapshot, s.allow_group, s.guest_messages, c.user_id AS owner_id
        FROM shared_chats s JOIN conversations c ON c.id = s.conversation_id
        WHERE s.key_hash = ? AND s.expires_at > ?`,
      createHash('sha256').update(key).digest('hex'), now());
      if (!row) throw new CommerceError(404, 'SHARE_NOT_FOUND', 'This link is invalid, expired or revoked.');
      const snapshot = JSON.parse(row.snapshot);
      if (!row.allow_group) return snapshot;
      const owner = currentUser(row.owner_id);
      const cart = loadCart(owner);
      let group = null;
      if (cart.restaurant_id) {
        try {
          const restaurant = orderableRestaurant(cart.restaurant_id, owner);
          const menu = getMenu(owner, cart.restaurant_id, {});
          const maxTotal = cart.max_total ?? null;
          const remaining = maxTotal === null ? null : Math.max(0, maxTotal - cart.total);
          group = {
            restaurant: restaurant.name,
            city: owner.city,
            cart_total: cart.total,
            max_total: maxTotal,
            remaining,
            current_items: cart.items.map(item => ({
              name: item.name,
              quantity: item.quantity,
              subtotal: item.subtotal,
              ...(item.added_by && { added_by: item.added_by }),
              ...(item.note && { note: item.note }),
            })),
            dishes: menu.dishes.filter(dish => !dishRestriction(dish, owner) && dish.price <= (remaining ?? Infinity)),
          };
        } catch {
          group = null;
        }
      }
      return {
        ...snapshot,
        allow_group: true,
        guest_messages: JSON.parse(row.guest_messages || '[]'),
        group,
      };
    },
    postSharedMessage(key, { name, message }) {
      return transaction(() => {
        const row = get(`SELECT s.conversation_id, s.allow_group, s.guest_messages, c.user_id AS owner_id
          FROM shared_chats s JOIN conversations c ON c.id = s.conversation_id
          WHERE s.key_hash = ? AND s.expires_at > ?`,
        createHash('sha256').update(key).digest('hex'), now());
        if (!row) throw new CommerceError(404, 'SHARE_NOT_FOUND', 'This link is invalid, expired or revoked.');
        if (!row.allow_group) throw new CommerceError(403, 'SHARE_READ_ONLY', 'This link is read-only.');
        const time = now();
        const owner = currentUser(row.owner_id);
        const messages = JSON.parse(row.guest_messages || '[]');
        const trimmedMsg = message.trim();

        const hostOnly = /^(?:please\s+)?(?:clear(?:\s+(?:the|my))?\s+cart|place(?:\s+(?:the|my))?\s+order|check\s*out|confirm|cancel(?:\s+(?:the|my))?\s+order)[.! ]*$/i;
        if (hostOnly.test(trimmedMsg)) {
          const reply = 'Only the host can clear the cart, check out, or cancel the order.';
          messages.push({ name, message: trimmedMsg, kind: 'message', created_at: new Date(time).toISOString() });
          messages.push({ name: 'Genie', message: reply, kind: 'bot', created_at: new Date(time).toISOString() });
          const next = messages.slice(-100);
          run('UPDATE shared_chats SET guest_messages = ? WHERE conversation_id = ?', JSON.stringify(next), row.conversation_id);
          return { sent: true, guest_messages: next };
        }

        if (/^(?:(?:show|view)\s+(?:the\s+|our\s+)?)?cart[?!. ]*$/i.test(trimmedMsg)) {
          const cart = loadCart(owner);
          const reply = cart.items.length
            ? `Shared cart (₹${cart.total}): ${cart.items.map(i => `${i.quantity} × ${i.name}`).join(', ')}.`
            : 'The shared cart is empty — waiting for the host to pick a restaurant.';
          messages.push({ name, message: trimmedMsg, kind: 'message', created_at: new Date(time).toISOString() });
          messages.push({ name: 'Genie', message: reply, kind: 'bot', created_at: new Date(time).toISOString() });
          const next = messages.slice(-100);
          run('UPDATE shared_chats SET guest_messages = ? WHERE conversation_id = ?', JSON.stringify(next), row.conversation_id);
          return { sent: true, guest_messages: next };
        }

        const addMatch = /^(?:please\s+)?add\s+(?:(one|two|three|four|five|[1-5])\s*(?:x|×)?\s+)?(.+?)(?:\s*\(([^()]{1,160})\))?[.! ]*$/i.exec(trimmedMsg);
        if (addMatch) {
          const wordNums = { one: 1, two: 2, three: 3, four: 4, five: 5 };
          const qty = addMatch[1] ? (wordNums[addMatch[1].toLowerCase()] ?? Number(addMatch[1])) : 1;
          const rawDish = addMatch[2].trim().toLowerCase();
          const note = addMatch[3]?.trim() || undefined;
          const cart = loadCart(owner);
          if (cart.restaurant_id && rawDish.length >= 2) {
            try {
              orderableRestaurant(cart.restaurant_id, owner);
              const fullMenu = getMenu(owner, cart.restaurant_id, { diet: 'any', exclude_allergens: [] });
              const exact = fullMenu.dishes.find(d => d.name.toLowerCase() === rawDish);
              const matches = exact ? [exact] : fullMenu.dishes.filter(d => d.name.toLowerCase().includes(rawDish));
              if (matches.length === 1) {
                const dish = matches[0];
                try {
                  checkDish(dish, owner);
                  const existing = cart.items.find(item => item.id === dish.id);
                  const nextQty = (existing?.quantity ?? 0) + qty;
                  if (nextQty > 99) throw new CommerceError(409, 'QUANTITY_LIMIT', 'Quantity cannot exceed 99 per dish.');
                  const maxTotal = cart.max_total ?? null;
                  checkBudget(cart.total - (existing?.subtotal ?? 0) + dish.price * nextQty, maxTotal);
                  run(`INSERT INTO carts (user_id, max_total, version) VALUES (?, ?, 1) ON CONFLICT(user_id)
                    DO UPDATE SET version = carts.version + 1`, owner.id, maxTotal);
                  run(`INSERT INTO cart_items (user_id, dish_id, quantity, added_by, note) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, dish_id)
                    DO UPDATE SET quantity = excluded.quantity,
                      added_by = COALESCE(cart_items.added_by, excluded.added_by),
                      note = COALESCE(excluded.note, cart_items.note)`,
                  owner.id, dish.id, nextQty, name, note ?? null);
                  invalidateCheckout(owner.id);
                  const logText = `Added ${qty} × ${dish.name}${note ? ` (${note})` : ''}`;
                  messages.push({ name, message: logText, kind: 'cart', created_at: new Date(time).toISOString() });
                  const next = messages.slice(-100);
                  run('UPDATE shared_chats SET guest_messages = ? WHERE conversation_id = ?', JSON.stringify(next), row.conversation_id);
                  run('INSERT INTO chat_turns(conversation_id, message, answer) VALUES(?, ?, ?)',
                    row.conversation_id, `[Group · ${name}] ${logText}`, 'Added to your cart.');
                  run('UPDATE conversations SET updated = ? WHERE id = ?', time, row.conversation_id);
                  return { sent: true, guest_messages: next };
                } catch (err) {
                  if (err instanceof CommerceError) {
                    messages.push({ name, message: trimmedMsg, kind: 'message', created_at: new Date(time).toISOString() });
                    messages.push({ name: 'Genie', message: `Couldn’t add ${dish.name}: ${err.message}`, kind: 'bot', created_at: new Date(time).toISOString() });
                    const next = messages.slice(-100);
                    run('UPDATE shared_chats SET guest_messages = ? WHERE conversation_id = ?', JSON.stringify(next), row.conversation_id);
                    return { sent: true, guest_messages: next };
                  }
                  throw err;
                }
              }
            } catch (err) {
              if (!(err instanceof CommerceError)) throw err;
            }
          }
        }

        messages.push({ name, message: trimmedMsg, kind: 'message', created_at: new Date(time).toISOString() });
        const trimmed = messages.slice(-100);
        run('UPDATE shared_chats SET guest_messages = ? WHERE conversation_id = ?', JSON.stringify(trimmed), row.conversation_id);
        run('INSERT INTO chat_turns(conversation_id, message, answer) VALUES(?, ?, ?)',
          row.conversation_id, `[Friend · ${name}] ${trimmedMsg}`, 'Shared with your group.');
        run('UPDATE conversations SET updated = ? WHERE id = ?', time, row.conversation_id);
        return { sent: true, guest_messages: trimmed };
      });
    },
    addSharedItem(key, { name, dish_id, quantity = 1, note }) {
      return transaction(() => {
        const row = get(`SELECT s.conversation_id, s.allow_group, s.guest_messages, c.user_id AS owner_id
          FROM shared_chats s JOIN conversations c ON c.id = s.conversation_id
          WHERE s.key_hash = ? AND s.expires_at > ?`,
        createHash('sha256').update(key).digest('hex'), now());
        if (!row) throw new CommerceError(404, 'SHARE_NOT_FOUND', 'This link is invalid, expired or revoked.');
        if (!row.allow_group) throw new CommerceError(403, 'SHARE_READ_ONLY', 'This link is read-only.');
        const owner = currentUser(row.owner_id);
        const cart = loadCart(owner);
        if (!cart.restaurant_id) {
          throw new CommerceError(409, 'EMPTY_CART', 'The host hasn’t picked a restaurant yet — leave a suggestion in the chat instead!');
        }
        const dish = getDish(dish_id);
        orderableRestaurant(cart.restaurant_id, owner);
        if (dish.restaurant_id !== cart.restaurant_id) {
          throw new CommerceError(409, 'RESTAURANT_MISMATCH', 'A shared cart can contain dishes from only one restaurant.');
        }
        checkDish(dish, owner);
        const existing = cart.items.find(item => item.id === dish.id);
        const nextQty = (existing?.quantity ?? 0) + quantity;
        if (nextQty > 99) throw new CommerceError(409, 'QUANTITY_LIMIT', 'Quantity cannot exceed 99 per dish.');
        const maxTotal = cart.max_total ?? null;
        checkBudget(cart.total - (existing?.subtotal ?? 0) + dish.price * nextQty, maxTotal);

        run(`INSERT INTO carts (user_id, max_total, version) VALUES (?, ?, 1) ON CONFLICT(user_id)
          DO UPDATE SET version = carts.version + 1`, owner.id, maxTotal);
        run(`INSERT INTO cart_items (user_id, dish_id, quantity, added_by, note) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id, dish_id)
          DO UPDATE SET quantity = excluded.quantity,
            added_by = COALESCE(cart_items.added_by, excluded.added_by),
            note = COALESCE(excluded.note, cart_items.note)`,
        owner.id, dish.id, nextQty, name, note ?? null);
        invalidateCheckout(owner.id);

        const time = now();
        const noteText = note ? ` (${note})` : '';
        const logText = `Added ${quantity} × ${dish.name}${noteText}`;
        const updatedCart = loadCart(owner);
        const messages = JSON.parse(row.guest_messages || '[]');
        messages.push({ name, message: logText, kind: 'cart', created_at: new Date(time).toISOString() });
        const trimmed = messages.slice(-100);
        run('UPDATE shared_chats SET guest_messages = ? WHERE conversation_id = ?', JSON.stringify(trimmed), row.conversation_id);
        run('INSERT INTO chat_turns(conversation_id, message, answer) VALUES(?, ?, ?)',
          row.conversation_id, `[Group · ${name}] ${logText}`, `Added to your shared cart (total ₹${updatedCart.total}). Ask to preview your cart when ready to check out.`);
        run('UPDATE conversations SET updated = ? WHERE id = ?', time, row.conversation_id);
        return { added: quantity, dish_id: dish.id, total: updatedCart.total };
      });
    },
    usualDish(user, restaurantName = '') {
      const rows = all(`SELECT json_extract(item.value,'$.id') AS dish_id, count(*) AS order_count
        FROM orders o, json_each(o.receipt,'$.items') item
        WHERE o.user_id=? AND o.cancelled_at IS NULL
        GROUP BY dish_id ORDER BY order_count DESC,max(o.placed_at) DESC,dish_id`, user.id);
      for (const row of rows) {
        const dish = getDish(row.dish_id);
        if (dishRestriction(dish, user)) continue;
        let restaurant;
        try { restaurant = getRestaurant(dish.restaurant_id, user); }
        catch (error) { if (error.code === 'RESTAURANT_NOT_FOUND') continue; throw error; }
        if (restaurant.is_open && restaurant.name.toLowerCase().includes(restaurantName.toLowerCase())) {
          return { dish_id: dish.id, name: dish.name, restaurant: restaurant.name, order_count: row.order_count, price: dish.price };
        }
      }
      return null;
    },
    beginTurn(user, id, message) {
      return transaction(() => {
        const row = conversation(user, id);
        const recent = all('SELECT message,answer FROM chat_turns WHERE conversation_id=? ORDER BY id DESC LIMIT 4', id).reverse();
        const turn = run('INSERT INTO chat_turns(conversation_id,message) VALUES(?,?)', id, message);
        run('UPDATE conversations SET updated=?,title=? WHERE id=?', now(), recent.length ? row.title : message.slice(0, 70), id);
        return { turnId: turn.lastInsertRowid, context: JSON.parse(row.context), recent };
      });
    },
    finishTurn(id, turnId, answer, context) {
      transaction(() => {
        run('UPDATE chat_turns SET answer=? WHERE id=? AND conversation_id=?', answer, turnId, id);
        run('UPDATE conversations SET context=?,updated=? WHERE id=?', JSON.stringify(context), now(), id);
      });
    },
    loadCart: user => transaction(() => loadCart(user)),
    clearCart: user => transaction(() => {
      run('DELETE FROM carts WHERE user_id = ?', user.id);
      invalidateCheckout(user.id);
      return loadCart(user);
    }),
    clearCartBudget: (user, newMaxTotal = null) => transaction(() => {
      const current = get('SELECT max_total FROM carts WHERE user_id = ?', user.id);
      if (!current || current.max_total === newMaxTotal) return loadCart(user);
      run('UPDATE carts SET max_total = ?, version = version + 1 WHERE user_id = ?', newMaxTotal, user.id);
      invalidateCheckout(user.id);
      return loadCart(user);
    }),
    changeCart,
    setCartFulfillment: (user, { mode, dine_in_at, party_size }) => transaction(() => {
      const time = now();
      if (mode === 'DINE_IN') {
        if (!dine_in_at) {
          throw new CommerceError(400, 'INVALID_DINE_IN_TIME', 'Choose an exact arrival time for Dine-In.');
        }
        const arrivalMs = Date.parse(dine_in_at);
        if (!Number.isFinite(arrivalMs)) {
          throw new CommerceError(400, 'INVALID_DINE_IN_TIME', 'Arrival time must be a valid ISO timestamp.');
        }
        if (arrivalMs < time + 10 * 60_000) {
          throw new CommerceError(409, 'INVALID_DINE_IN_TIME', 'Choose an arrival time at least 10 minutes from now.');
        }
        if (arrivalMs > time + 7 * 24 * 60 * 60_000) {
          throw new CommerceError(409, 'INVALID_DINE_IN_TIME', 'Dine-in pre-orders can be scheduled up to 7 days in advance.');
        }
        const seats = party_size ?? 2;
        run(`INSERT INTO carts (user_id, max_total, version, fulfillment_mode, dine_in_at, party_size)
          VALUES (?, NULL, 1, 'DINE_IN', ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET fulfillment_mode = 'DINE_IN', dine_in_at = excluded.dine_in_at,
            party_size = excluded.party_size, version = carts.version + 1`,
        user.id, new Date(arrivalMs).toISOString(), seats);
      } else {
        const existing = get('SELECT 1 FROM carts WHERE user_id = ?', user.id);
        if (existing) {
          run(`UPDATE carts SET fulfillment_mode = 'DELIVERY', dine_in_at = NULL, party_size = NULL, version = version + 1 WHERE user_id = ?`, user.id);
        }
      }
      invalidateCheckout(user.id);
      return loadCart(user);
    }),
    previewOrder,
    placeOrder,
    createPaymentSession,
    getPaymentSession: (user, sessionId) => paymentSessionView(getPaymentRow(user.id, sessionId), now()),
    processPaymentSession,
    cancelPaymentSession,
    createRider,
    riderCredentialsFor: email => get('SELECT id, password_hash FROM riders WHERE email = ?', email),
    addRiderSession: (riderId, session) => run('INSERT INTO rider_sessions (token_hash, rider_id, expires_at) VALUES (?, ?, ?)', session.hash, riderId, session.expiresAt),
    revokeRiderSession: hash => run('DELETE FROM rider_sessions WHERE token_hash = ?', hash),
    authenticateRider(hash) {
      const row = get(`SELECT r.* FROM rider_sessions s JOIN riders r ON r.id = s.rider_id
        WHERE s.token_hash = ? AND s.expires_at > ?`, hash, now());
      return row ? publicRider(row) : null;
    },
    riderAvailableOrders,
    riderActiveOrders,
    riderAcceptOrder,
    riderUpdateLocation,
    riderAdvanceOrder,
    listOrders: user => {
      const time = now();
      return all('SELECT * FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 30', user.id)
        .map(row => orderView(row, time));
    },
    trackOrder: (user, id) => orderView(getOrderRow(user.id, id), now()),
    cancelOrder,
    saveOAuthClient(record) {
      run('INSERT OR REPLACE INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)',
        record.client_id, record.client_name, JSON.stringify(record.redirect_uris), now());
    },
    getOAuthClient(clientId) {
      const row = get('SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?', clientId);
      if (!row) return null;
      return {
        client_id: row.client_id,
        client_name: row.client_name,
        redirect_uris: JSON.parse(row.redirect_uris),
        token_endpoint_auth_method: 'none',
      };
    },
    saveOAuthCode(code, entry) {
      run('DELETE FROM oauth_codes WHERE expires_at <= ?', now());
      run('INSERT INTO oauth_codes (code, user_id, client_id, client_name, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        code, entry.userId, entry.clientId, entry.clientName, entry.redirectUri, entry.codeChallenge, entry.expiresAt);
    },
    consumeOAuthCode(code) {
      return transaction(() => {
        const row = get('SELECT * FROM oauth_codes WHERE code = ? AND expires_at > ?', code, now());
        if (!row) return null;
        run('DELETE FROM oauth_codes WHERE code = ?', code);
        return {
          userId: row.user_id,
          clientId: row.client_id,
          clientName: row.client_name,
          redirectUri: row.redirect_uri,
          codeChallenge: row.code_challenge,
          expiresAt: row.expires_at,
        };
      });
    },
    getSetting(key) {
      return get('SELECT value FROM app_settings WHERE key = ?', key)?.value ?? null;
    },
    setSetting(key, value) {
      run('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
    },
    savePushSubscription(user, sub, userAgent = '') {
      const id = randomUUID();
      run(`INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, user_agent, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh,
          auth = excluded.auth, user_agent = excluded.user_agent, created_at = excluded.created_at`,
      id, user.id, sub.endpoint, sub.keys.p256dh, sub.keys.auth, String(userAgent).slice(0, 200), now());
      return get('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?', user.id).count;
    },
    removePushSubscription(user, endpoint) {
      if (endpoint) run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', user.id, endpoint);
      else run('DELETE FROM push_subscriptions WHERE user_id = ?', user.id);
      return get('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?', user.id).count;
    },
    removePushSubscriptionByEndpoint(endpoint) {
      run('DELETE FROM push_subscriptions WHERE endpoint = ?', endpoint);
    },
    pushSubscriptionCount(userId) {
      return get('SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?', userId).count;
    },
    pushSubscriptionsForUser(userId) {
      return all('SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?', userId);
    },
    lastNotifiedStatus(orderId) {
      return get('SELECT last_notified_status FROM order_notification_state WHERE order_id = ?', orderId)?.last_notified_status ?? null;
    },
    markOrderNotified(orderId, status) {
      run(`INSERT INTO order_notification_state (order_id, last_notified_status, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(order_id) DO UPDATE SET last_notified_status = excluded.last_notified_status, updated_at = excluded.updated_at`,
      orderId, status, now());
    },
    activeOrdersForNotification() {
      const time = now();
      return all(`SELECT o.*, s.last_notified_status
        FROM orders o
        INNER JOIN (SELECT DISTINCT user_id FROM push_subscriptions) p ON p.user_id = o.user_id
        LEFT JOIN order_notification_state s ON s.order_id = o.id
        WHERE s.last_notified_status IS NULL
           OR (s.last_notified_status NOT LIKE 'DELIVERED%' AND s.last_notified_status NOT LIKE 'CANCELLED%')`).map(row => ({
        userId: row.user_id,
        lastNotifiedStatus: row.last_notified_status,
        order: orderView(row, time),
      }));
    },
  };
}
