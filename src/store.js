import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { dishRestriction, getDish, orderableRestaurant, travelMinutes } from './catalogue.js';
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
    CREATE TABLE IF NOT EXISTS carts (
      user_id TEXT PRIMARY KEY REFERENCES users(id), max_total INTEGER
    );
    CREATE TABLE IF NOT EXISTS cart_items (
      user_id TEXT NOT NULL REFERENCES carts(user_id) ON DELETE CASCADE,
      dish_id TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 99),
      PRIMARY KEY (user_id, dish_id)
    );
    CREATE TABLE IF NOT EXISTS confirmations (
      user_id TEXT PRIMARY KEY REFERENCES users(id), id TEXT NOT NULL,
      expires_at INTEGER NOT NULL, second_confirmation INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      placed_at INTEGER NOT NULL, cancelled_at INTEGER, receipt TEXT NOT NULL
    );
  `);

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
    return all('SELECT dish_id, quantity FROM cart_items WHERE user_id = ? ORDER BY dish_id', userId);
  }

  function loadCart(user) {
    const items = cartRows(user.id).map(row => {
      const dish = getDish(row.dish_id);
      return { ...dish, quantity: row.quantity, subtotal: dish.price * row.quantity };
    });
    const restaurantId = items[0]?.restaurant_id ?? null;
    const total = items.reduce((sum, item) => sum + item.subtotal, 0);
    const maxTotal = get('SELECT max_total FROM carts WHERE user_id = ?', user.id)?.max_total ?? null;
    return { restaurant_id: restaurantId, items, total, max_total: maxTotal, currency: 'INR' };
  }

  function updateProfile(user, profile) {
    return transaction(() => {
      const previous = currentUser(user.id);
      run('UPDATE users SET profile = ? WHERE id = ?', JSON.stringify(profile), user.id);
      if (profile.city !== previous.city) {
        run('DELETE FROM carts WHERE user_id = ?', user.id);
      } else {
        for (const row of cartRows(user.id)) {
          if (dishRestriction(getDish(row.dish_id), profile)) {
            run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, row.dish_id);
          }
        }
        if (!cartRows(user.id).length) run('DELETE FROM carts WHERE user_id = ?', user.id);
      }
      invalidateCheckout(user.id);
      return { id: user.id, ...profile };
    });
  }

  function checkBudget(total, maxTotal) {
    if (maxTotal !== null && total > maxTotal) {
      throw new CommerceError(409, 'OVER_BUDGET', `The cart total exceeds ₹${maxTotal}.`);
    }
  }

  function checkDish(dish, user) {
    const restriction = dishRestriction(dish, user);
    if (restriction) {
      throw new CommerceError(409, restriction, 'The dish conflicts with your dietary or allergen profile.');
    }
  }

  function changeCart(user, input, mode) {
    return transaction(() => {
      user = currentUser(user.id);
      const cart = loadCart(user);
      const dish = getDish(input.dish_id);
      const existing = cart.items.find(item => item.id === dish.id);
      const replacing = mode === 'replace' ? cart.items.find(item => item.id === input.replace_dish_id) : null;
      if (mode === 'replace' && (!replacing || replacing.id === dish.id)) {
        throw new CommerceError(409, 'INVALID_REPLACEMENT', 'Choose a different dish to replace an existing cart item.');
      }
      const requested = input.quantity ?? replacing?.quantity ?? 1;
      const quantity = mode === 'set' ? requested : (existing?.quantity ?? 0) + requested;
      if (quantity > 99) throw new CommerceError(409, 'QUANTITY_LIMIT', 'Quantity cannot exceed 99 per dish.');
      const maxTotal = input.max_total ?? cart.max_total;
      checkBudget(cart.total - (existing?.subtotal ?? 0) - (replacing?.subtotal ?? 0) + dish.price * quantity, maxTotal);

      if (quantity > 0) {
        orderableRestaurant(dish.restaurant_id, user);
        checkDish(dish, user);
        const remaining = cart.items.find(item => item.id !== replacing?.id);
        if (remaining && remaining.restaurant_id !== dish.restaurant_id) {
          throw new CommerceError(409, 'RESTAURANT_MISMATCH', 'A cart can contain dishes from only one restaurant.');
        }
        if (replacing) run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, replacing.id);
        run(`INSERT INTO carts VALUES (?, ?) ON CONFLICT(user_id)
          DO UPDATE SET max_total = excluded.max_total`, user.id, maxTotal);
        run(`INSERT INTO cart_items VALUES (?, ?, ?) ON CONFLICT(user_id, dish_id)
          DO UPDATE SET quantity = excluded.quantity`, user.id, dish.id, quantity);
      } else {
        run('DELETE FROM cart_items WHERE user_id = ? AND dish_id = ?', user.id, dish.id);
        if (cartRows(user.id).length) run('UPDATE carts SET max_total = ? WHERE user_id = ?', maxTotal, user.id);
        else run('DELETE FROM carts WHERE user_id = ?', user.id);
      }

      invalidateCheckout(user.id);
      return loadCart(user);
    });
  }

  function checkout(user) {
    const cart = loadCart(user);
    if (!cart.items.length) throw new CommerceError(409, 'EMPTY_CART', 'Add a dish before checking out.');
    const restaurant = orderableRestaurant(cart.restaurant_id, user);
    for (const dish of cart.items) checkDish(dish, user);
    checkBudget(cart.total, cart.max_total);
    const prep = Math.max(...cart.items.map(item => item.prep_minutes));
    return {
      ...cart,
      address: user.address,
      eta_minutes: prep + travelMinutes(restaurant, user.address),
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

  function orderView(row, time) {
    const stage = Math.min(ORDER_STAGES.length - 1, Math.floor(Math.max(0, time - row.placed_at) / stageMs));
    return {
      id: row.id,
      ...JSON.parse(row.receipt),
      placed_at: new Date(row.placed_at).toISOString(),
      status: row.cancelled_at === null ? ORDER_STAGES[stage] : 'CANCELLED',
    };
  }

  function placeOrder(user, confirmationId) {
    return transaction(() => {
      user = currentUser(user.id);
      const time = now();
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
      run('INSERT INTO orders (id, user_id, placed_at, receipt) VALUES (?, ?, ?, ?)',
        id, user.id, time, receipt);
      invalidateCheckout(user.id);
      run('DELETE FROM carts WHERE user_id = ?', user.id);
      return { status: 'PLACED', order: orderView({ id, receipt, placed_at: time, cancelled_at: null }, time) };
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

  return {
    close: () => db.close(),
    createUser,
    addSession,
    credentialsFor: email => get('SELECT id, password_hash FROM users WHERE email = ?', email),
    authenticate: tokenHash => {
      const row = get(`SELECT u.id, u.profile FROM users u JOIN sessions s ON s.user_id = u.id
        WHERE s.token_hash = ? AND s.expires_at > ?`, tokenHash, now());
      return row ? publicUser(row) : null;
    },
    revokeSession: hash => run('DELETE FROM sessions WHERE token_hash = ?', hash),
    updateProfile,
    loadCart: user => transaction(() => loadCart(user)),
    changeCart,
    previewOrder,
    placeOrder,
    trackOrder: (user, id) => orderView(getOrderRow(user.id, id), now()),
    cancelOrder,
  };
}
