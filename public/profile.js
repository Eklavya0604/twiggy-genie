const byId = id => document.getElementById(id);
const TIMELINE_STAGES = [
  ['PLACED', 'Placed'],
  ['ACCEPTED', 'Accepted'],
  ['PREPARING', 'Preparing'],
  ['OUT_FOR_DELIVERY', 'On way'],
  ['DELIVERED', 'Delivered'],
];

let profile = null;
let cities = {};
let swRegistration = null;
let editingAddressIndex = null;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function showNotice(message) {
  const ok = byId('pf-notice');
  const err = byId('pf-error');
  err.hidden = true;
  ok.textContent = message;
  ok.hidden = !message;
}

function showError(message) {
  const ok = byId('pf-notice');
  const err = byId('pf-error');
  ok.hidden = true;
  err.textContent = message;
  err.hidden = !message;
}

function request(path, { body, method = body ? 'POST' : 'GET' } = {}) {
  const headers = new Headers();
  headers.set('X-Twiggy-Client', 'web');
  if (profile) headers.set('X-Twiggy-Account', profile.id);
  if (body) headers.set('Content-Type', 'application/json');
  return fetch(`/api${path}`, { method, headers, body: body && JSON.stringify(body) });
}

async function json(path, options) {
  const response = await request(path, options);
  if (response.status === 204) return null;
  const result = await response.json();
  if (!response.ok) {
    const err = new Error(result.message ?? result.issues?.[0]?.message ?? 'Request failed.');
    err.status = response.status;
    throw err;
  }
  return result;
}

function populateCities() {
  const select = byId('pf-form').elements.city;
  select.replaceChildren();
  for (const name of Object.keys(cities)) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.append(option);
  }
}

function syncHeader() {
  if (!profile) return;
  const dietLabels = { any: 'Any diet', veg: 'Vegetarian', nonveg: 'All diets', jain: 'Jain', eggetarian: 'Eggetarian' };
  byId('pf-avatar').textContent = (profile.city?.[0] ?? 'T').toUpperCase();
  const budgetText = profile.budget == null ? 'Any budget' : `Default budget ₹${profile.budget}`;
  byId('pf-subtitle').textContent = `${profile.city} · ${dietLabels[profile.diet] ?? profile.diet} · ${budgetText}`;
}

function syncBudgetToggle(isAny) {
  const form = byId('pf-form');
  const toggle = byId('pf-budget-any');
  toggle.checked = isAny;
  form.elements.budget.disabled = isAny;
  form.elements.budget.required = !isAny;
  if (isAny) form.elements.budget.value = '';
  else if (!form.elements.budget.value) form.elements.budget.value = 500;
}

function fillForm() {
  const form = byId('pf-form');
  form.elements.city.value = profile.city;
  form.elements.diet.value = profile.diet;
  form.elements.budget.value = profile.budget ?? '';
  syncBudgetToggle(profile.budget == null);
  form.elements.allergens.value = (profile.allergens ?? []).join(', ');
  form.elements.address.value = profile.address?.label ?? '';
  form.elements.lat.value = profile.address?.lat ?? '';
  form.elements.lng.value = profile.address?.lng ?? '';
}

function renderAddresses() {
  const list = byId('saved-address-list');
  list.replaceChildren();
  const saved = profile?.saved_addresses ?? [];
  if (!saved.length) {
    list.append(element('p', 'No saved addresses yet. Add Home, Work, or a friend’s address below.', 'muted fine'));
    return;
  }
  saved.forEach((item, index) => {
    if (editingAddressIndex === index) {
      const form = element('form', undefined, 'addr-card editing');
      form.append(element('strong', `Edit "${item.label}"`));
      const grid = element('div', undefined, 'addr-edit-grid');
      const labelInput = element('input');
      labelInput.value = item.label ?? '';
      labelInput.placeholder = 'Label (e.g. Home, Friend - Rahul)';
      labelInput.maxLength = 60;
      labelInput.required = true;
      labelInput.setAttribute('aria-label', 'Address label');
      const recipientInput = element('input');
      recipientInput.value = item.recipient ?? '';
      recipientInput.placeholder = 'Recipient name (optional)';
      recipientInput.maxLength = 80;
      recipientInput.setAttribute('aria-label', 'Recipient name');
      const phoneInput = element('input');
      phoneInput.value = item.phone ?? '';
      phoneInput.placeholder = 'Phone (optional)';
      phoneInput.maxLength = 20;
      phoneInput.setAttribute('aria-label', 'Recipient phone');
      const textInput = element('input', undefined, 'addr-edit-text');
      textInput.value = item.address ?? '';
      textInput.placeholder = 'Full delivery address';
      textInput.maxLength = 250;
      textInput.required = true;
      textInput.setAttribute('aria-label', 'Full delivery address');
      grid.append(labelInput, recipientInput, phoneInput, textInput);
      const actions = element('div', undefined, 'account-actions');
      const saveBtn = element('button', 'Save changes');
      saveBtn.type = 'submit';
      const cancelBtn = element('button', 'Cancel', 'quiet');
      cancelBtn.type = 'button';
      cancelBtn.onclick = () => {
        editingAddressIndex = null;
        renderAddresses();
      };
      form.addEventListener('submit', async event => {
        event.preventDefault();
        saveBtn.disabled = true;
        try {
          const body = {
            label: labelInput.value.trim(),
            address: textInput.value.trim(),
            ...(recipientInput.value.trim() && { recipient: recipientInput.value.trim() }),
            ...(phoneInput.value.trim() && { phone: phoneInput.value.trim() }),
          };
          const res = await json(`/profile/addresses/${index}`, { method: 'PUT', body });
          profile = res.profile;
          editingAddressIndex = null;
          syncHeader();
          fillForm();
          renderAddresses();
          showNotice(`Updated address "${body.label}".`);
        } catch (error) {
          showError(error.message);
          saveBtn.disabled = false;
        }
      });
      actions.append(saveBtn, cancelBtn);
      form.append(grid, actions);
      list.append(form);
      return;
    }
    const card = element('div', undefined, 'addr-card');
    const info = element('div');
    const title = element('strong', item.label);
    if (profile.address?.label === item.address) {
      title.append(' ', element('span', 'Active', 'badge delivered'));
    }
    info.append(title);
    info.append(element('small', [item.recipient, item.phone, item.address].filter(Boolean).join(' · ')));
    const actions = element('div', undefined, 'account-actions addr-actions');
    const useBtn = element('button', 'Use active', 'quiet');
    useBtn.type = 'button';
    useBtn.onclick = async () => {
      try {
        const [lat, lng] = cities[profile.city] ?? [profile.address.lat, profile.address.lng];
        profile = await json('/profile', {
          method: 'PATCH',
          body: { address: { label: item.address, lat, lng } },
        });
        syncHeader();
        fillForm();
        renderAddresses();
        showNotice(`Active delivery address set to "${item.label}".`);
      } catch (error) {
        showError(error.message);
      }
    };
    const editBtn = element('button', 'Edit', 'quiet');
    editBtn.type = 'button';
    editBtn.onclick = () => {
      showNotice('');
      editingAddressIndex = index;
      renderAddresses();
    };
    const delBtn = element('button', 'Remove', 'quiet');
    delBtn.type = 'button';
    delBtn.onclick = async () => {
      try {
        const res = await json(`/profile/addresses/${index}`, { method: 'DELETE' });
        profile = res.profile;
        if (editingAddressIndex === index) editingAddressIndex = null;
        else if (editingAddressIndex !== null && index < editingAddressIndex) editingAddressIndex -= 1;
        renderAddresses();
        showNotice(`Removed "${item.label}".`);
      } catch (error) {
        showError(error.message);
      }
    };
    actions.append(useBtn, editBtn, delBtn);
    card.append(info, actions);
    list.append(card);
  });
}

function buildOrderTimeline(status) {
  const wrap = element('div', undefined, 'order-timeline');
  const activeIdx = TIMELINE_STAGES.findIndex(([key]) => key === status);
  TIMELINE_STAGES.forEach(([, label], idx) => {
    const step = element('div', undefined, `tl-step${idx <= activeIdx ? ' done' : ''}${idx === activeIdx ? ' current' : ''}`);
    step.append(element('span', undefined, 'tl-dot'), element('small', label));
    wrap.append(step);
  });
  return wrap;
}

async function loadOrders() {
  const box = byId('pf-orders-list');
  try {
    const { orders } = await json('/orders');
    box.replaceChildren();
    if (!orders?.length) {
      box.append(element('p', 'No orders yet. Head back to Twiggy to place your first order.', 'muted fine'));
      return;
    }
    for (const order of orders) {
      const card = element('div', undefined, 'order-card');
      const head = element('div', undefined, 'order-card-head');
      head.append(element('strong', `₹${order.total}`));
      const badgeClass = order.status === 'CANCELLED' ? 'badge cancelled'
        : order.status === 'DELIVERED' ? 'badge delivered' : 'badge';
      head.append(element('span', order.status.replaceAll('_', ' '), badgeClass));
      card.append(head);
      card.append(element('p', order.items.map(i => `${i.quantity}× ${i.name}`).join(', ')));
      if (order.status !== 'CANCELLED') card.append(buildOrderTimeline(order.status));
      const payLabel = order.payment
        ? `${order.payment.method} · ${order.payment.status}`
        : 'Pay on Delivery';
      card.append(element('p', `${order.eta_minutes} min ETA · ${payLabel} · ${new Date(order.placed_at).toLocaleString()}`, 'muted fine'));
      if (order.delivery_agent) {
        card.append(element('p', `🛵 Partner: ${order.delivery_agent.name} · ${order.delivery_agent.distance_km} km${order.delivery_agent.phone ? ` · ${order.delivery_agent.phone}` : ''}`, 'fine'));
      }
      const actions = element('div', undefined, 'account-actions');
      const inv = element('a', 'View invoice', 'quiet invoice-link');
      inv.href = `/api/orders/${order.id}/invoice`;
      inv.target = '_blank';
      inv.rel = 'noopener';
      actions.append(inv);
      if (['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status)) {
        const cancel = element('button', 'Cancel order', 'quiet');
        cancel.type = 'button';
        cancel.onclick = async () => {
          cancel.disabled = true;
          try {
            await json(`/orders/${order.id}/cancel`, { method: 'POST' });
            await loadOrders();
            showNotice('Order cancelled.');
          } catch (error) {
            showError(error.message);
            cancel.disabled = false;
          }
        };
        actions.append(cancel);
      }
      card.append(actions);
      box.append(card);
    }
  } catch (error) {
    box.replaceChildren(element('p', error.message, 'muted fine'));
  }
}

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const raw = atob((base64String + padding).replaceAll('-', '+').replaceAll('_', '/'));
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}

function isIosNonStandalone() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent)
    && !(window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true);
}

async function getSwRegistration() {
  if (!('serviceWorker' in navigator)) return null;
  if (swRegistration) return swRegistration;
  try {
    swRegistration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    return swRegistration;
  } catch {
    return null;
  }
}

async function refreshAlerts() {
  const badge = byId('pf-alerts-badge');
  const statusEl = byId('pf-alerts-status');
  const enableBtn = byId('pf-alerts-enable');
  const testBtn = byId('pf-alerts-test');
  const disableBtn = byId('pf-alerts-disable');
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!supported) {
    badge.textContent = 'Unavailable';
    badge.className = 'badge';
    statusEl.textContent = isIosNonStandalone()
      ? 'On iPhone, tap Share → Add to Home Screen first to enable lock-screen alerts.'
      : 'Your browser does not support background push alerts.';
    enableBtn.hidden = true;
    testBtn.hidden = true;
    disableBtn.hidden = true;
    return;
  }
  if (Notification.permission === 'denied') {
    badge.textContent = 'Blocked';
    badge.className = 'badge cancelled';
    statusEl.textContent = 'Notifications are blocked in your browser site settings.';
    enableBtn.hidden = true;
    testBtn.hidden = true;
    disableBtn.hidden = true;
    return;
  }
  try {
    const reg = await getSwRegistration();
    const sub = await reg?.pushManager.getSubscription();
    const cfg = await json('/notifications/config');
    const active = Boolean(sub && cfg.subscribed);
    badge.textContent = active ? (cfg.deviceCount > 1 ? `On · ${cfg.deviceCount} devices` : 'On') : 'Off';
    badge.className = active ? 'badge delivered' : 'badge';
    statusEl.textContent = active
      ? 'Order updates will push to this device automatically — even with the app closed.'
      : isIosNonStandalone()
      ? 'On iPhone, tap Share → Add to Home Screen first to enable lock-screen alerts.'
      : 'Tap Enable alerts to track orders on your phone without keeping the page open.';
    enableBtn.hidden = active;
    testBtn.hidden = !active;
    disableBtn.hidden = !active;
  } catch (error) {
    statusEl.textContent = error.message;
  }
}

function selectSection(section) {
  const valid = ['preferences', 'addresses', 'orders', 'alerts', 'support'].includes(section) ? section : 'preferences';
  for (const btn of document.querySelectorAll('.pf-nav-btn')) {
    const active = btn.dataset.pf === valid;
    btn.classList.toggle('active', active);
    if (active) btn.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  }
  for (const panel of document.querySelectorAll('[data-pf-panel]')) {
    panel.hidden = panel.dataset.pfPanel !== valid;
  }
  history.replaceState(null, '', valid === 'preferences' ? '/profile' : `/profile#${valid}`);
  if (valid === 'addresses') renderAddresses();
  if (valid === 'orders') loadOrders();
  if (valid === 'alerts') refreshAlerts();
}

for (const btn of document.querySelectorAll('.pf-nav-btn')) {
  btn.addEventListener('click', () => {
    showNotice('');
    selectSection(btn.dataset.pf);
  });
}

byId('pf-budget-any').addEventListener('change', event => {
  syncBudgetToggle(event.currentTarget.checked);
});

byId('pf-form').elements.city.addEventListener('change', event => {
  const form = byId('pf-form');
  const nextCity = event.currentTarget.value;
  const currentLabel = form.elements.address.value.trim();
  if (!currentLabel || /\bcity center$/i.test(currentLabel)) {
    form.elements.address.value = `${nextCity} city center`;
    form.elements.lat.value = '';
    form.elements.lng.value = '';
  }
});

byId('pf-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const saveBtn = byId('pf-save');
  saveBtn.disabled = true;
  try {
    const city = form.elements.city.value;
    const rawLat = form.elements.lat.value.trim();
    const rawLng = form.elements.lng.value.trim();
    if ((rawLat === '') !== (rawLng === '')) {
      throw new Error('Enter both latitude and longitude, or leave both blank.');
    }
    const changedCity = city !== profile.city;
    const coords = rawLat === '' || (changedCity && Number(rawLat) === profile.address?.lat && Number(rawLng) === profile.address?.lng)
      ? cities[city]
      : [Number(rawLat), Number(rawLng)];
    const allergens = form.elements.allergens.value.split(',').map(v => v.trim()).filter(Boolean);
    const budget = byId('pf-budget-any').checked ? null : Number(form.elements.budget.value);
    profile = await json('/profile', {
      method: 'PATCH',
      body: {
        city,
        diet: form.elements.diet.value,
        budget,
        allergens,
        address: { label: form.elements.address.value.trim(), lat: coords[0], lng: coords[1] },
      },
    });
    syncHeader();
    fillForm();
    showNotice('Preferences saved! Your saved addresses were kept intact.');
  } catch (error) {
    showError(error.message);
  } finally {
    saveBtn.disabled = false;
  }
});

byId('addr-form').addEventListener('submit', async event => {
  event.preventDefault();
  const btn = byId('addr-submit');
  btn.disabled = true;
  try {
    const body = {
      label: byId('addr-label').value.trim(),
      address: byId('addr-text').value.trim(),
      ...(byId('addr-recipient').value.trim() && { recipient: byId('addr-recipient').value.trim() }),
      ...(byId('addr-phone').value.trim() && { phone: byId('addr-phone').value.trim() }),
    };
    const res = await json('/profile/addresses', { method: 'POST', body });
    profile = res.profile;
    byId('addr-form').reset();
    renderAddresses();
    showNotice(`Saved address "${body.label}".`);
  } catch (error) {
    showError(error.message);
  } finally {
    btn.disabled = false;
  }
});

byId('pf-refresh-orders').addEventListener('click', loadOrders);
byId('pf-alerts-enable').addEventListener('click', async () => {
  const btn = byId('pf-alerts-enable');
  btn.disabled = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') return await refreshAlerts();
    const cfg = await json('/notifications/config');
    const reg = await getSwRegistration();
    const ready = await navigator.serviceWorker.ready;
    const sub = await ready.pushManager.getSubscription()
      ?? await ready.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(cfg.publicKey),
      });
    await json('/notifications/subscribe', { method: 'POST', body: sub.toJSON() });
    showNotice('Phone & browser alerts enabled!');
    await refreshAlerts();
  } catch (error) {
    showError(error.message);
  } finally {
    btn.disabled = false;
  }
});
byId('pf-alerts-test').addEventListener('click', async () => {
  try {
    const { sent } = await json('/notifications/test', { method: 'POST' });
    showNotice(sent ? `Test notification sent to ${sent} device(s).` : 'No active subscription found.');
  } catch (error) {
    showError(error.message);
  }
});
byId('pf-alerts-disable').addEventListener('click', async () => {
  try {
    const reg = await getSwRegistration();
    const sub = await reg?.pushManager.getSubscription();
    const endpoint = sub?.endpoint;
    if (sub) await sub.unsubscribe().catch(() => {});
    await json('/notifications/subscribe', { method: 'DELETE', body: endpoint ? { endpoint } : {} });
    showNotice('Alerts turned off on this device.');
    await refreshAlerts();
  } catch (error) {
    showError(error.message);
  }
});

byId('pf-logout').addEventListener('click', async () => {
  await request('/auth/logout', { method: 'POST' }).catch(() => {});
  sessionStorage.removeItem('twiggy-chat');
  location.href = '/';
});

try {
  const [cityConfig, loadedProfile] = await Promise.all([json('/cities'), json('/profile')]);
  cities = cityConfig.cities;
  profile = loadedProfile;
  populateCities();
  byId('pf-loading').hidden = true;
  byId('pf-shell').hidden = false;
  byId('pf-logout').hidden = false;
  syncHeader();
  fillForm();
  selectSection(location.hash.replace('#', '') || 'preferences');
} catch (error) {
  byId('pf-loading').hidden = true;
  byId('pf-signed-out').hidden = false;
  if (error.status !== 401) {
    byId('pf-signed-out').querySelector('p.muted').textContent = error.message;
  }
}
