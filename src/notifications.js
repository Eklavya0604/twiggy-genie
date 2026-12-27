import { generateVAPIDKeys, sendNotification } from 'web-push';

const STATUS_COPY = {
  PLACED: order => ({
    title: 'Order placed!',
    body: `${orderSummary(order)} · ₹${order.total} · ${order.eta_minutes} min ETA.`,
  }),
  ACCEPTED: order => ({
    title: 'Restaurant accepted your order',
    body: `Getting ready: ${orderSummary(order)} (₹${order.total}).`,
  }),
  PREPARING: order => ({
    title: 'Your food is being prepared',
    body: `Freshly cooking ${orderSummary(order)}.`,
  }),
  OUT_FOR_DELIVERY: order => ({
    title: 'Out for delivery!',
    body: `${orderSummary(order)} is on the way.`,
  }),
  DELIVERED: order => ({
    title: 'Delivered! Enjoy your meal',
    body: `${orderSummary(order)} has arrived.`,
  }),
  CANCELLED: order => ({
    title: 'Order cancelled',
    body: `Order #${order.id.slice(0, 8)} (₹${order.total}) was cancelled.`,
  }),
};

function orderSummary(order) {
  const items = order.items ?? [];
  if (!items.length) return 'Your Twiggy order';
  const first = `${items[0].quantity}× ${items[0].name}`;
  return items.length > 1 ? `${first} + ${items.length - 1} more` : first;
}

function resolveVapidConfig(store, env) {
  const subject = env.VAPID_SUBJECT || 'mailto:notifications@twiggy.adityavaish.dev';
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    return { subject, publicKey: env.VAPID_PUBLIC_KEY.trim(), privateKey: env.VAPID_PRIVATE_KEY.trim() };
  }
  const saved = store.getSetting('vapid_keys');
  if (saved) {
    try {
      const parsed = JSON.parse(saved);
      if (parsed.publicKey && parsed.privateKey) return { subject, ...parsed };
    } catch {
      // Regenerate below if corrupted.
    }
  }
  const generated = generateVAPIDKeys();
  store.setSetting('vapid_keys', JSON.stringify(generated));
  return { subject, ...generated };
}

export function createNotificationEngine(store, {
  env = process.env,
  pollMs = 5_000,
  sender,
} = {}) {
  const vapid = resolveVapidConfig(store, env);
  const sendPush = sender ?? ((subscription, payload) => sendNotification(subscription, payload, {
    vapidDetails: vapid,
    TTL: 3600,
    urgency: 'high',
  }));

  let timer = null;
  const inFlight = new Set();

  async function deliverToUser(userId, payloadObject) {
    const subs = store.pushSubscriptionsForUser(userId);
    if (!subs.length) return { sent: 0, removed: 0, attempted: false };
    const payload = JSON.stringify(payloadObject);
    let sent = 0;
    let removed = 0;
    await Promise.all(subs.map(async sub => {
      try {
        await sendPush({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, payload);
        sent++;
      } catch (error) {
        if (error?.statusCode === 404 || error?.statusCode === 410) {
          store.removePushSubscriptionByEndpoint(sub.endpoint);
          removed++;
        } else {
          console.warn('Web push delivery failed:', error?.statusCode ?? error?.code ?? 'ERROR', String(error?.message ?? error).slice(0, 140));
        }
      }
    }));
    return { sent, removed, attempted: true };
  }

  async function notifyOrderStatus(userId, order) {
    const key = `${order.id}:${order.status}`;
    if (inFlight.has(key)) return;
    if (store.lastNotifiedStatus(order.id) === order.status) return;
    const format = STATUS_COPY[order.status];
    if (!format) return;
    if (!store.pushSubscriptionCount(userId)) return;

    inFlight.add(key);
    try {
      const { title, body } = format(order);
      const outcome = await deliverToUser(userId, {
        title,
        body,
        tag: `twiggy-order-${order.id}`,
        renotify: true,
        icon: '/images/logo.svg',
        badge: '/images/favicon.ico',
        data: { orderId: order.id, status: order.status, url: '/#orders' },
      });
      if (outcome.attempted) store.markOrderNotified(order.id, order.status);
    } finally {
      inFlight.delete(key);
    }
  }

  async function sendTest(user) {
    const outcome = await deliverToUser(user.id, {
      title: 'Twiggy Genie alerts are on!',
      body: 'You’ll get live updates as your order moves from Placed to Delivered.',
      tag: 'twiggy-test',
      renotify: true,
      icon: '/images/logo.svg',
      badge: '/images/favicon.ico',
      data: { url: '/#orders' },
    });
    return { sent: outcome.sent, removed: outcome.removed };
  }

  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const rows = store.activeOrdersForNotification();
      for (const { userId, lastNotifiedStatus, order } of rows) {
        if (order.status !== lastNotifiedStatus) {
          await notifyOrderStatus(userId, order);
        }
      }
    } catch (error) {
      console.warn('Notification tick failed:', String(error?.message ?? error).slice(0, 140));
    } finally {
      ticking = false;
    }
  }

  return {
    enabled: Boolean(vapid.publicKey && vapid.privateKey),
    publicKey: vapid.publicKey,
    notifyOrderStatus,
    sendTest,
    tick,
    start() {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, pollMs);
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    },
  };
}
