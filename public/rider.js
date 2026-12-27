const byId = id => document.getElementById(id);
const formatMoney = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = value => formatMoney.format(value);

let rider = null;
let cities = {};
let isSignup = false;
let signupCoords = null;
let pollTimer = null;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showNotice(msg) {
  byId('rider-error').hidden = true;
  const box = byId('rider-notice');
  box.textContent = msg;
  box.hidden = !msg;
}

function showError(msg) {
  byId('rider-notice').hidden = true;
  const box = byId('rider-error');
  box.textContent = msg;
  box.hidden = !msg;
}

async function api(path, { method = 'GET', body } = {}) {
  const headers = new Headers({ 'X-Twiggy-Client': 'web' });
  if (rider && path.startsWith('/rider/')) headers.set('X-Twiggy-Rider-Account', rider.id);
  if (body) headers.set('Content-Type', 'application/json');
  const res = await fetch(`/api${path}`, { method, headers, body: body && JSON.stringify(body) });
  if (res.status === 204) return null;
  const data = await res.json();
  if (!res.ok) {
    if (res.status === 409 && data.code === 'ACCOUNT_CHANGED') {
      rider = null;
      showAuth();
    }
    const err = new Error(data.message ?? data.issues?.[0]?.message ?? 'Request failed.');
    err.status = res.status;
    throw err;
  }
  return data;
}

function populateCitySelects() {
  const names = Object.keys(cities);
  const signupSel = byId('rider-auth-form').elements.city;
  const barSel = byId('rider-city-select');
  signupSel.replaceChildren(...names.map(name => new Option(name, name)));
  barSel.replaceChildren(...names.map(name => new Option(name, name)));
}

function syncRiderHeader() {
  if (!rider) return;
  byId('rider-title').textContent = rider.name;
  byId('rider-subtitle').textContent = `${rider.city} · Radius ${rider.service_radius_km} km · ${rider.available ? 'Available for pickup' : 'Offline'}`;
  byId('rider-zone-meta').textContent = `GPS ${rider.lat.toFixed(4)}, ${rider.lng.toFixed(4)} · ${rider.city} (${rider.service_radius_km} km radius)`;
  byId('rider-city-select').value = rider.city;
  byId('rider-radius-input').value = rider.service_radius_km;
  byId('rider-toggle-avail').textContent = rider.available ? '● Available' : '○ Offline';
}

function renderNearby(orders) {
  const list = byId('rider-nearby-list');
  list.replaceChildren();
  if (!orders.length) {
    list.append(el('p', `No unassigned orders within ${rider.service_radius_km} km of your location in ${rider.city}.`, 'muted fine'));
    return;
  }
  for (const order of orders) {
    const card = el('article', undefined, 'order-card');
    const head = el('div', undefined, 'order-card-head');
    head.append(el('strong', `${order.restaurant_name} · ${order.distance_km} km away`), el('span', `${order.payment_method} · ${order.payment_status}`, 'badge'));
    card.append(head);
    card.append(el('p', order.items.map(i => `${i.quantity}× ${i.name}`).join(', ')));
    card.append(el('p', `Drop: ${order.drop_label} · Total ${money(order.total)}`, 'muted fine'));
    const btn = el('button', `Accept pickup (${order.distance_km} km)`);
    btn.type = 'button';
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        await api(`/rider/orders/${order.order_id}/accept`, { method: 'POST' });
        showNotice(`Accepted order from ${order.restaurant_name}! Track it under My Deliveries.`);
        await refreshQueues();
        selectTab('active');
      } catch (error) {
        showError(error.message);
        btn.disabled = false;
      }
    };
    card.append(btn);
    list.append(card);
  }
}

const NEXT_STEP = {
  ACCEPTED: { next: 'PICKED_UP', label: 'Mark Picked Up' },
  PICKED_UP: { next: 'OUT_FOR_DELIVERY', label: 'Start Delivery (Out for Delivery)' },
  OUT_FOR_DELIVERY: { next: 'DELIVERED', label: 'Mark Delivered' },
};

function renderActive(orders) {
  const list = byId('rider-active-list');
  list.replaceChildren();
  if (!orders.length) {
    list.append(el('p', 'No assigned deliveries yet. Accept one from Nearby Orders.', 'muted fine'));
    return;
  }
  for (const order of orders) {
    const card = el('article', undefined, 'order-card');
    const head = el('div', undefined, 'order-card-head');
    head.append(el('strong', `${order.restaurant_name} · ${money(order.total)}`));
    const badgeClass = order.status === 'DELIVERED' ? 'badge delivered'
      : order.status === 'CANCELLED' ? 'badge cancelled' : 'badge';
    head.append(el('span', order.status.replaceAll('_', ' '), badgeClass));
    card.append(head);
    card.append(el('p', order.items.map(i => `${i.quantity}× ${i.name}`).join(', ')));
    card.append(el('p', `Drop: ${order.drop_label} · Pickup ${order.distance_km} km · ${order.payment_method} (${order.payment_status})`, 'muted fine'));
    const step = NEXT_STEP[order.status];
    if (step) {
      const btn = el('button', step.label);
      btn.type = 'button';
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await api(`/rider/orders/${order.order_id}/status`, {
            method: 'POST',
            body: { status: step.next, lat: rider.lat, lng: rider.lng },
          });
          showNotice(`Order updated to ${step.next.replaceAll('_', ' ')}. Customer notified live!`);
          await refreshQueues();
        } catch (error) {
          showError(error.message);
          btn.disabled = false;
        }
      };
      card.append(btn);
    }
    list.append(card);
  }
}

async function refreshQueues() {
  if (!rider) return;
  const [nearby, active] = await Promise.all([
    api('/rider/orders/available'),
    api('/rider/orders/active'),
  ]);
  rider = nearby.rider ?? rider;
  syncRiderHeader();
  renderNearby(nearby.orders);
  renderActive(active.orders);
}

function selectTab(tab) {
  for (const btn of document.querySelectorAll('[data-rtab]')) {
    const active = btn.dataset.rtab === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  }
  byId('rider-nearby-panel').hidden = tab !== 'nearby';
  byId('rider-active-panel').hidden = tab !== 'active';
}

for (const btn of document.querySelectorAll('[data-rtab]')) {
  btn.addEventListener('click', () => selectTab(btn.dataset.rtab));
}

function showAuth() {
  byId('rider-loading').hidden = true;
  byId('rider-shell').hidden = true;
  byId('rider-logout').hidden = true;
  byId('rider-auth').hidden = false;
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

async function showPortal(nextRider) {
  rider = nextRider;
  byId('rider-loading').hidden = true;
  byId('rider-auth').hidden = true;
  byId('rider-shell').hidden = false;
  byId('rider-logout').hidden = false;
  syncRiderHeader();
  await refreshQueues();
  if (!pollTimer) pollTimer = setInterval(() => { refreshQueues().catch(() => {}); }, 8000);
}

byId('rider-auth-toggle').addEventListener('click', () => {
  isSignup = !isSignup;
  byId('rider-auth-title').textContent = isSignup ? 'Register as delivery partner' : 'Partner sign in';
  byId('rider-auth-submit').textContent = isSignup ? 'Create partner account' : 'Sign in';
  byId('rider-auth-toggle').textContent = isSignup ? 'Already registered? Sign in' : 'Register as delivery partner';
  byId('rider-name-wrap').hidden = !isSignup;
  byId('rider-signup-fields').hidden = !isSignup;
  byId('rider-auth-form').elements.name.required = isSignup;
  byId('rider-auth-err').hidden = true;
});

byId('rider-signup-gps').addEventListener('click', () => {
  if (!('geolocation' in navigator)) return;
  navigator.geolocation.getCurrentPosition(pos => {
    signupCoords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    byId('rider-signup-coords').textContent = `GPS: ${signupCoords.lat.toFixed(4)}, ${signupCoords.lng.toFixed(4)}`;
  }, () => {
    byId('rider-signup-coords').textContent = 'GPS unavailable — using city center';
  }, { timeout: 8000 });
});

byId('rider-auth-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const errEl = byId('rider-auth-err');
  errEl.hidden = true;
  const submit = byId('rider-auth-submit');
  submit.disabled = true;
  try {
    const email = form.elements.email.value.trim();
    const password = form.elements.password.value;
    if (isSignup) {
      const city = form.elements.city.value;
      const body = {
        name: form.elements.name.value.trim(),
        email,
        password,
        city,
        service_radius_km: Number(form.elements.service_radius_km.value) || 8,
        ...(form.elements.phone.value.trim() && { phone: form.elements.phone.value.trim() }),
        ...(signupCoords && { lat: signupCoords.lat, lng: signupCoords.lng }),
      };
      const res = await api('/rider/signup', { method: 'POST', body });
      await showPortal(res.rider);
    } else {
      const res = await api('/rider/login', { method: 'POST', body: { email, password } });
      await showPortal(res.rider);
    }
  } catch (error) {
    errEl.textContent = error.message;
    errEl.hidden = false;
  } finally {
    submit.disabled = false;
  }
});

async function updateRiderZone(patch) {
  const res = await api('/rider/location', {
    method: 'PATCH',
    body: {
      lat: patch.lat ?? rider.lat,
      lng: patch.lng ?? rider.lng,
      ...(patch.city !== undefined && { city: patch.city }),
      ...(patch.service_radius_km !== undefined && { service_radius_km: patch.service_radius_km }),
      ...(patch.available !== undefined && { available: patch.available }),
    },
  });
  rider = res.rider;
  syncRiderHeader();
  await refreshQueues();
}

byId('rider-city-select').addEventListener('change', async event => {
  const nextCity = event.currentTarget.value;
  const [lat, lng] = cities[nextCity];
  try {
    await updateRiderZone({ city: nextCity, lat, lng });
    showNotice(`Switched pickup zone to ${nextCity}.`);
  } catch (error) { showError(error.message); }
});

byId('rider-radius-input').addEventListener('change', async event => {
  const radius = Math.min(50, Math.max(1, Number(event.currentTarget.value) || 8));
  try {
    await updateRiderZone({ service_radius_km: radius });
    showNotice(`Service radius updated to ${radius} km.`);
  } catch (error) { showError(error.message); }
});

byId('rider-toggle-avail').addEventListener('click', async () => {
  try {
    await updateRiderZone({ available: !rider.available });
    showNotice(rider.available ? 'You are now Available for pickups.' : 'You are now Offline.');
  } catch (error) { showError(error.message); }
});

byId('rider-gps-btn').addEventListener('click', () => {
  if (!('geolocation' in navigator)) return showError('Geolocation is unavailable in this browser.');
  navigator.geolocation.getCurrentPosition(async pos => {
    try {
      await updateRiderZone({ lat: pos.coords.latitude, lng: pos.coords.longitude });
      showNotice('Updated your live GPS location!');
    } catch (error) { showError(error.message); }
  }, () => showError('Location permission denied.'), { timeout: 8000 });
});

byId('rider-refresh-btn').addEventListener('click', () => {
  refreshQueues().then(() => showNotice('Orders refreshed.')).catch(err => showError(err.message));
});

byId('rider-logout').addEventListener('click', async () => {
  await api('/rider/logout', { method: 'POST' }).catch(() => {});
  rider = null;
  showAuth();
});

try {
  const cfg = await api('/cities');
  cities = cfg.cities;
  populateCitySelects();
  const me = await api('/rider/me');
  await showPortal(me.rider);
} catch {
  showAuth();
}
