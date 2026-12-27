import { setupAgentConnections } from './agent-connections.js';

const byId = id => document.getElementById(id);
const formatMoney = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = amount => formatMoney.format(amount);
const messages = byId('messages');
const composer = byId('chat-form');
const authForm = byId('auth-form');
sessionStorage.removeItem('twiggy-token');
let profile;
let currentCart = { items: [], total: 0, version: 1 };
let cities;
let signup = false;
let busy = false;
let replyTo = null;
let confirmButton = null;
let activeRequest = null;
let conversationId = null;
let loadingChat = false;
const tracking = new Set();

function stopTracking() {
  for (const controller of tracking) controller.abort();
  tracking.clear();
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function request(path, { body, method = body ? 'POST' : 'GET', signal } = {}) {
  const headers = new Headers();
  headers.set('X-Twiggy-Client', 'web');
  if (groupKey && (path === '/group' || path === '/group/items')) headers.set('X-Twiggy-Group', groupKey);
  if (profile) headers.set('X-Twiggy-Account', profile.id);
  if (body) headers.set('Content-Type', 'application/json');
  return fetch(`/api${path}`, { method, headers, signal, body: body && JSON.stringify(body) });
}

async function json(path, options) {
  const response = await request(path, options);
  if (response.status === 204) return;
  const result = await response.json();
  if (!response.ok) throw new Error(result.message ?? result.issues?.[0]?.message ?? 'Request failed.');
  return result;
}

setupAgentConnections(json);

function setupPreferences(id) {
  const container = byId(id);
  container.append(byId('preferences-template').content.cloneNode(true));
  for (const city of Object.keys(cities)) container.querySelector('select[name=city]').append(new Option(city));
}

function readPreferences(form) {
  const fields = new FormData(form);
  const city = fields.get('city');
  const lat = fields.get('lat');
  const lng = fields.get('lng');
  if (Boolean(lat) !== Boolean(lng)) throw new Error('Enter both coordinates, or leave both blank.');
  const changedCity = profile && city !== profile.city;
  const [latitude, longitude] = lat && !changedCity ? [Number(lat), Number(lng)] : cities[city];
  return {
    city, diet: fields.get('diet'), budget: Number(fields.get('budget')),
    allergens: fields.get('allergens').split(',').map(value => value.trim()).filter(Boolean),
    address: { label: fields.get('address'), lat: latitude, lng: longitude },
    ...(profile?.saved_addresses && { saved_addresses: profile.saved_addresses }),
  };
}

function profilePayload(overrides = {}) {
  return {
    city: overrides.city ?? profile.city,
    diet: overrides.diet ?? profile.diet,
    allergens: overrides.allergens ?? profile.allergens,
    budget: overrides.budget ?? profile.budget,
    address: overrides.address ?? profile.address,
    ...(overrides.saved_addresses !== undefined
      ? { saved_addresses: overrides.saved_addresses }
      : profile.saved_addresses && { saved_addresses: profile.saved_addresses }),
  };
}

function detectNearestCity() {
  if (!profile || !('geolocation' in navigator) || sessionStorage.getItem('twiggy_geo_checked')) return;
  sessionStorage.setItem('twiggy_geo_checked', '1');
  navigator.geolocation.getCurrentPosition(async pos => {
    // Avoid silently wiping a non-empty cart on city change.
    if (currentCart.items.length) return;
    const { latitude: lat, longitude: lng } = pos.coords;
    let nearest = profile.city;
    let bestDist = Infinity;
    for (const [city, [cLat, cLng]] of Object.entries(cities)) {
      const dist = Math.hypot(lat - cLat, lng - cLng);
      if (dist < bestDist) { bestDist = dist; nearest = city; }
    }
    if (nearest === profile.city) return;
    try {
      const updated = await json('/profile', {
        method: 'PUT',
        body: profilePayload({
          city: nearest,
          address: { label: `${nearest} city center`, lat: cities[nearest][0], lng: cities[nearest][1] },
        }),
      });
      showAccount(updated);
      renderAccountPanel();
      loadExplore(byId('explore-search')?.value ?? '');
    } catch { /* keep saved preference if update fails */ }
  }, () => { /* user declined location permission */ }, { timeout: 8000 });
}

let selectedWelcomeCity = localStorage.getItem('twiggy_selected_city') || 'Delhi';

function setWelcomeCity(city, fromUser = false) {
  if (!cities?.[city]) return;
  selectedWelcomeCity = city;
  localStorage.setItem('twiggy_selected_city', city);
  if (fromUser) sessionStorage.setItem('twiggy_city_picked', '1');
  const label = byId('welcome-city-label');
  if (label) label.textContent = city;
  const desc = byId('welcome-loc-desc');
  if (desc) desc.textContent = `Delivering near you in ${city}. Sign in to start ordering.`;
  for (const chip of document.querySelectorAll('#welcome-city-chips .wl-chip')) {
    const active = chip.dataset.city === city;
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-pressed', String(active));
  }
}

function setupWelcomeCityPicker() {
  const box = byId('welcome-city-chips');
  if (!box || !cities) return;
  const names = Object.keys(cities);
  if (!cities[selectedWelcomeCity]) selectedWelcomeCity = names[0];
  box.replaceChildren(...names.map(city => {
    const btn = element('button', city, 'wl-chip');
    btn.type = 'button';
    btn.dataset.city = city;
    btn.addEventListener('click', () => setWelcomeCity(city, true));
    return btn;
  }));
  setWelcomeCity(selectedWelcomeCity, false);
  byId('welcome-city-pill')?.addEventListener('click', () => {
    byId('welcome-location')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    byId('welcome-use-geo')?.focus();
  });
  byId('welcome-use-geo')?.addEventListener('click', () => {
    const geoBtn = byId('welcome-use-geo');
    const desc = byId('welcome-loc-desc');
    if (!('geolocation' in navigator)) {
      if (desc) desc.textContent = 'Location access is unavailable — pick your city below.';
      return;
    }
    geoBtn.disabled = true;
    geoBtn.textContent = '◎ Detecting location…';
    navigator.geolocation.getCurrentPosition(pos => {
      const { latitude: lat, longitude: lng } = pos.coords;
      let nearest = selectedWelcomeCity;
      let bestDist = Infinity;
      for (const [city, [cLat, cLng]] of Object.entries(cities)) {
        const dist = Math.hypot(lat - cLat, lng - cLng);
        if (dist < bestDist) { bestDist = dist; nearest = city; }
      }
      setWelcomeCity(nearest, true);
      sessionStorage.setItem('twiggy_geo_checked', '1');
      if (desc) desc.textContent = `Detected ${nearest} from your location. Sign in to start ordering.`;
      geoBtn.disabled = false;
      geoBtn.textContent = '◎ Use my current location';
    }, () => {
      if (desc) desc.textContent = 'Location permission denied — pick your city below.';
      geoBtn.disabled = false;
      geoBtn.textContent = '◎ Use my current location';
    }, { timeout: 8000 });
  });
}

async function applyPickedWelcomeCity() {
  if (!profile || !cities || sessionStorage.getItem('twiggy_city_picked') !== '1') return;
  if (!cities[selectedWelcomeCity] || selectedWelcomeCity === profile.city || currentCart.items.length) return;
  sessionStorage.removeItem('twiggy_city_picked');
  try {
    showAccount(await json('/profile', { method: 'PATCH', body: { city: selectedWelcomeCity } }));
  } catch { /* keep existing profile city on error */ }
}

function showAccount(nextProfile) {
  profile = nextProfile;
  const loader = byId('boot-loading');
  if (loader) loader.hidden = true;
  byId('welcome').hidden = Boolean(profile);
  byId('workspace').hidden = !profile;
  byId('account-actions').hidden = !profile;
  const locWrap = byId('header-loc-wrap');
  if (locWrap) locWrap.hidden = !profile;
  const locLabel = byId('header-loc-label');
  if (locLabel && profile) {
    const matched = (profile.saved_addresses ?? []).find(a => a.address === profile.address?.label);
    locLabel.textContent = matched ? `${matched.label} · ${profile.city}` : (profile.address?.label || profile.city);
  }
  const cityPill = byId('welcome-city-pill');
  if (cityPill) cityPill.hidden = Boolean(profile);
  const fab = byId('genie-fab');
  if (fab) fab.hidden = !profile;
  byId('delivery-city').textContent = profile ? `DELIVERING IN ${profile.city.toUpperCase()}` : '';
}

function closeLocMenu() {
  const menu = byId('header-loc-menu');
  const btn = byId('header-loc-btn');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
  const err = byId('loc-err');
  if (err) err.hidden = true;
}

function renderLocMenu() {
  if (!profile || !cities) return;
  const chips = byId('loc-city-chips');
  if (chips) {
    chips.replaceChildren(...Object.keys(cities).map(city => {
      const btn = element('button', city, `wl-chip${city === profile.city ? ' active' : ''}`);
      btn.type = 'button';
      btn.addEventListener('click', async () => {
        if (city === profile.city) return closeLocMenu();
        if (currentCart.items.length && !confirm(`Switching to ${city} will clear your current cart. Continue?`)) return;
        const err = byId('loc-err');
        try {
          const updated = await json('/profile', { method: 'PATCH', body: { city } });
          showAccount(updated);
          renderCart(await json('/cart'));
          clearPreview();
          renderAccountPanel();
          loadExplore(byId('explore-search')?.value ?? '');
          renderLocMenu();
        } catch (error) {
          if (err) { err.textContent = error.message; err.hidden = false; }
        }
      });
      return btn;
    }));
  }
  const savedList = byId('loc-saved-list');
  if (savedList) {
    savedList.replaceChildren();
    const saved = profile.saved_addresses ?? [];
    if (!saved.length) {
      savedList.append(element('p', 'No saved addresses yet — add one below.', 'muted fine'));
    } else {
      for (const item of saved) {
        const active = profile.address?.label === item.address;
        const btn = element('button', undefined, `loc-saved-item${active ? ' active' : ''}`);
        btn.type = 'button';
        const info = element('div');
        info.append(element('strong', item.label));
        info.append(element('small', [item.recipient, item.address].filter(Boolean).join(' · ')));
        btn.append(info, element('span', active ? 'Active' : 'Use', active ? 'badge delivered' : 'loc-use-text'));
        btn.addEventListener('click', async () => {
          const err = byId('loc-err');
          try {
            const [lat, lng] = cities[profile.city] ?? [profile.address.lat, profile.address.lng];
            const updated = await json('/profile', {
              method: 'PATCH',
              body: { address: { label: item.address, lat, lng } },
            });
            showAccount(updated);
            renderAccountPanel();
            loadExplore(byId('explore-search')?.value ?? '');
            closeLocMenu();
          } catch (error) {
            if (err) { err.textContent = error.message; err.hidden = false; }
          }
        });
        savedList.append(btn);
      }
    }
  }
}

byId('header-loc-btn')?.addEventListener('click', event => {
  event.stopPropagation();
  const menu = byId('header-loc-menu');
  const open = menu.hidden;
  menu.hidden = !open;
  event.currentTarget.setAttribute('aria-expanded', String(open));
  if (open) renderLocMenu();
});
byId('header-loc-close')?.addEventListener('click', closeLocMenu);
document.addEventListener('click', event => {
  const wrap = byId('header-loc-wrap');
  if (wrap && !wrap.contains(event.target)) closeLocMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') closeLocMenu();
});
byId('loc-add-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const err = byId('loc-err');
  const submit = byId('loc-add-submit');
  if (err) err.hidden = true;
  const label = byId('loc-addr-label').value.trim();
  const addressText = byId('loc-addr-text').value.trim();
  if (!label || !addressText) return;
  submit.disabled = true;
  try {
    const entry = {
      label,
      address: addressText,
      ...(byId('loc-addr-recipient').value.trim() && { recipient: byId('loc-addr-recipient').value.trim() }),
      ...(byId('loc-addr-phone').value.trim() && { phone: byId('loc-addr-phone').value.trim() }),
    };
    await json('/profile/addresses', { method: 'POST', body: entry });
    const [lat, lng] = cities[profile.city] ?? [profile.address.lat, profile.address.lng];
    const updated = await json('/profile', {
      method: 'PATCH',
      body: { address: { label: addressText, lat, lng } },
    });
    byId('loc-add-form').reset();
    showAccount(updated);
    renderAccountPanel();
    loadExplore(byId('explore-search')?.value ?? '');
    closeLocMenu();
  } catch (error) {
    if (err) { err.textContent = error.message; err.hidden = false; }
  } finally {
    submit.disabled = false;
  }
});

function clearPreview() {
  replyTo = null;
  for (const button of messages.querySelectorAll('.meal-choice button')) button.disabled = true;
  if (confirmButton) confirmButton.disabled = true;
  confirmButton = null;
}

async function connect() {
  const response = await request('/profile');
  if (response.status === 401) {
    showAccount(null);
    return;
  }
  if (!response.ok) throw new Error('Could not load your profile.');
  showAccount(await response.json());
  renderCart(await json('/cart'));
  await applyPickedWelcomeCity();
  if (groupKey) await loadGroup();
  const chats = await refreshThreads();
  const last = sessionStorage.getItem('twiggy-chat');
  const recent = chats.find(chat => chat.id === last) ?? chats[0];
  if (recent) await openChat(recent.id);
  byId('message').focus();
}

async function refreshThreads() {
  const chats = await json('/genie/conversations');
  byId('thread-list').replaceChildren(...chats.map(chat => {
    const button = element('button', chat.title, 'quiet');
    button.title = chat.title;
    button.setAttribute('aria-current', String(chat.id === conversationId));
    button.addEventListener('click', () => openChat(chat.id));
    return button;
  }));
  return chats;
}

async function openChat(id) {
  if (busy || loadingChat) return;
  loadingChat = true;
  try {
    const thread = id && await json(`/genie/conversations/${id}`);
    const cart = await json('/cart');
    stopTracking();
    clearPreview();
    conversationId = id;
    if (id) sessionStorage.setItem('twiggy-chat', id);
    else sessionStorage.removeItem('twiggy-chat');
    messages.replaceChildren();
    byId('message').value = '';
    for (const turn of thread?.turns ?? []) {
      const isGroup = /^\[Group\s*·\s*/.test(turn.message);
      append(element('div', turn.message, isGroup ? 'bubble group-msg' : 'bubble user'));
      append(element('div', turn.answer, 'bubble'));
    }
    renderCart(cart);
    byId('chat-title').textContent = thread?.title ?? 'What are you craving?';
    await refreshThreads();
    byId('message').focus();
  } catch (error) {
    append(element('div', error.message, 'bubble'));
  } finally { loadingChat = false; }
}

byId('new-chat').addEventListener('click', () => openChat(null));
const groupKey = /^#group=([A-Za-z0-9_-]{43})$/.exec(location.hash)?.[1];
if (groupKey && byId('group-invite-banner')) byId('group-invite-banner').hidden = false;
let groupPollTimer = null;

async function copyField(fieldId, noticeId, okText = 'Link copied!') {
  const input = byId(fieldId);
  const notice = byId(noticeId);
  if (!input?.value) return;
  try {
    await navigator.clipboard.writeText(input.value);
    if (notice) notice.textContent = okText;
  } catch {
    input.focus();
    input.select();
    if (notice) notice.textContent = 'Selected — use Copy on your device.';
  }
}

async function loadGroup() {
  byId('group-panel').hidden = false;
  if (groupKey) {
    document.querySelector('[data-tab="cart"]')?.click();
    if (!groupPollTimer) groupPollTimer = setInterval(() => { if (!byId('group-panel').hidden) loadGroup(); }, 10_000);
  }
  try {
    const group = await json('/group');
    const expiry = group.expires_at ? ` · expires ${new Date(group.expires_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
    const budgetLabel = group.max_total == null ? 'No budget cap' : `${money(group.remaining)} left of ${money(group.max_total)}`;
    byId('group-info').textContent = `${group.restaurant} (${group.city}) · ${budgetLabel}${expiry}`;
    const itemsBox = byId('group-current-items');
    if (itemsBox) {
      itemsBox.replaceChildren();
      if (group.current_items?.length) {
        itemsBox.append(element('small', 'Already in group cart:', 'muted'));
        for (const item of group.current_items) {
          const line = element('div', undefined, 'group-cart-chip');
          const label = [
            `${item.quantity} × ${item.name}`,
            item.added_by ? `by ${item.added_by}` : '',
            item.note || '',
          ].filter(Boolean).join(' · ');
          line.append(element('span', label), element('strong', money(item.subtotal)));
          itemsBox.append(line);
        }
      }
    }
    byId('group-dish').replaceChildren(...group.dishes.map(d => new Option(`${d.name} · ${money(d.price)}`, d.id)));
    byId('group-add').disabled = !group.dishes.length;
    if (!group.dishes.length) {
      byId('group-info').textContent += ' · No eligible dishes fit the remaining budget.';
    }
  } catch (error) {
    byId('group-info').textContent = error.message;
    byId('group-current-items')?.replaceChildren();
    byId('group-add').disabled = true;
    if (groupPollTimer) { clearInterval(groupPollTimer); groupPollTimer = null; }
  }
}
byId('group-refresh')?.addEventListener('click', loadGroup);
byId('group-add').addEventListener('click', async () => {
  byId('group-add').disabled = true;
  try {
    const dishText = byId('group-dish').selectedOptions[0].text;
    const quantity = Number(byId('group-qty')?.value ?? 1);
    const note = byId('group-note')?.value.trim();
    await json('/group/items', { body: { dish_id: byId('group-dish').value, quantity, ...(note && { note }) } });
    if (byId('group-note')) byId('group-note').value = '';
    if (byId('group-qty')) byId('group-qty').value = '1';
    await loadGroup();
    byId('group-info').textContent = `Added ${quantity} × ${dishText}. ${byId('group-info').textContent}`;
  } catch (error) { await loadGroup(); byId('group-info').textContent = error.message; }
});
byId('clear-cart-btn')?.addEventListener('click', async () => {
  byId('clear-cart-btn').disabled = true;
  try {
    renderCart(await json('/cart', { method: 'DELETE' }));
  } catch (error) {
    append(element('p', error.message, 'muted'));
  } finally {
    byId('clear-cart-btn').disabled = false;
  }
});
byId('group-invite').addEventListener('click', () => {
  const empty = !currentCart.items.length;
  byId('group-url').value = '';
  byId('group-expiry').textContent = '';
  byId('copy-group').hidden = true;
  byId('make-invite').disabled = empty;
  byId('group-notice').textContent = empty ? 'Add at least one dish to choose the restaurant before inviting friends.' : '';
  byId('group-dialog').showModal();
});
byId('group-close').addEventListener('click', () => byId('group-dialog').close());
byId('copy-group')?.addEventListener('click', () => copyField('group-url', 'group-notice', 'Invite link copied!'));
byId('make-invite').addEventListener('click', async () => {
  try {
    if (conversationId) {
      const { key, expires_at } = await json(`/genie/conversations/${conversationId}/share`, {
        method: 'POST', body: { allow_group: true },
      });
      byId('group-url').value = `${location.origin}/shared.html#${key}`;
      byId('copy-group').hidden = false;
      byId('group-expiry').textContent = expires_at ? `Valid until ${new Date(expires_at).toLocaleString()} · No signup needed.` : 'Valid for 24 hours · No signup needed.';
      byId('group-url').select();
      byId('group-notice').textContent = 'Shared chat & cart link ready — friends can join without signing up!';
      return;
    }
    const { key, expires_at } = await json('/cart/group', { method: 'POST' });
    byId('group-url').value = `${location.origin}/#group=${key}`;
    byId('copy-group').hidden = false;
    byId('group-expiry').textContent = expires_at ? `Valid until ${new Date(expires_at).toLocaleString()}.` : 'Valid for 1 hour.';
    byId('group-url').select();
    byId('group-notice').textContent = 'Invite link ready — share it with friends!';
  } catch (error) { byId('group-notice').textContent = error.message; }
});
byId('end-invite').addEventListener('click', async () => {
  try {
    if (conversationId) await json(`/genie/conversations/${conversationId}/share`, { method: 'DELETE' }).catch(() => {});
    await json('/cart/group', { method: 'DELETE' });
    byId('group-url').value = '';
    byId('group-expiry').textContent = '';
    byId('copy-group').hidden = true;
    byId('group-notice').textContent = 'Invite closed.';
  } catch (error) { byId('group-notice').textContent = error.message; }
});
byId('share-chat').addEventListener('click', () => {
  byId('share-url').value = '';
  byId('share-expiry').textContent = '';
  byId('copy-share').hidden = true;
  byId('share-notice').textContent = conversationId ? '' : 'Send a message before sharing this chat.';
  byId('create-share').disabled = !conversationId || busy;
  byId('revoke-share').disabled = !conversationId;
  byId('share-dialog').showModal();
});
byId('close-share').addEventListener('click', () => byId('share-dialog').close());
byId('copy-share')?.addEventListener('click', () => copyField('share-url', 'share-notice', 'Snapshot link copied!'));
byId('create-share').addEventListener('click', async () => {
  try {
    const allow_group = Boolean(byId('share-allow-group')?.checked);
    const { key, expires_at } = await json(`/genie/conversations/${conversationId}/share`, {
      method: 'POST', body: { allow_group },
    });
    byId('share-url').value = `${location.origin}/shared.html#${key}`;
    byId('copy-share').hidden = false;
    byId('share-expiry').textContent = expires_at ? `Valid until ${new Date(expires_at).toLocaleString()}.` : 'Valid for 24 hours.';
    byId('share-url').select();
    byId('share-notice').textContent = allow_group
      ? 'Collaborative link ready — friends can chat & add dishes without signing up!'
      : 'Read-only snapshot link ready to copy!';
  } catch (error) { byId('share-notice').textContent = error.message; }
});
byId('revoke-share').addEventListener('click', async () => {
  try {
    await json(`/genie/conversations/${conversationId}/share`, { method: 'DELETE' });
    byId('share-url').value = '';
    byId('share-expiry').textContent = '';
    byId('copy-share').hidden = true;
    byId('share-notice').textContent = 'Link revoked.';
  } catch (error) { byId('share-notice').textContent = error.message; }
});

async function setDishQty(dishId, quantity) {
  try {
    const body = { dish_id: dishId, quantity, ...(currentCart.version && { expected_version: currentCart.version }) };
    const cart = await json('/cart/items', { method: 'PUT', body });
    renderCart(cart);
    return cart;
  } catch (error) {
    if (/updated by someone else/i.test(error.message)) {
      const latest = await json('/cart');
      renderCart(latest);
      throw new Error('Cart was updated elsewhere — refreshed to the latest items. Try again.');
    }
    throw error;
  }
}

function makeQtyControl(dishId, initialQty, onChange) {
  const wrap = element('div', undefined, 'qty-ctrl');
  let qty = initialQty;
  const render = () => {
    wrap.replaceChildren();
    if (qty <= 0) {
      const add = element('button', '+ Add', 'qty-add');
      add.type = 'button';
      add.onclick = async () => {
        add.disabled = true;
        try {
          const cart = await setDishQty(dishId, 1);
          qty = cart.items.find(i => i.id === dishId)?.quantity ?? 0;
          render();
          onChange?.(cart);
        } catch (error) {
          add.disabled = false;
          append(element('p', error.message, 'muted'));
        }
      };
      wrap.append(add);
      return;
    }
    const minus = element('button', '−', 'quiet qty-btn');
    minus.type = 'button';
    minus.setAttribute('aria-label', 'Decrease quantity');
    const count = element('span', String(qty), 'qty-num');
    const plus = element('button', '+', 'qty-btn');
    plus.type = 'button';
    plus.setAttribute('aria-label', 'Increase quantity');
    const update = async next => {
      minus.disabled = true;
      plus.disabled = true;
      try {
        const cart = await setDishQty(dishId, next);
        qty = cart.items.find(i => i.id === dishId)?.quantity ?? 0;
        render();
        onChange?.(cart);
      } catch (error) {
        minus.disabled = false;
        plus.disabled = false;
        append(element('p', error.message, 'muted'));
      }
    };
    minus.onclick = () => update(qty - 1);
    plus.onclick = () => update(qty + 1);
    wrap.append(minus, count, plus);
  };
  render();
  return wrap;
}

function renderCart(cart) {
  currentCart = cart;
  const mobileBar = byId('mobile-cart-bar');
  if (mobileBar) {
    const count = cart.items.reduce((sum, item) => sum + item.quantity, 0);
    mobileBar.hidden = !profile || count === 0;
    const summary = byId('mobile-cart-summary');
    if (summary) summary.textContent = `${count} item${count === 1 ? '' : 's'} · ${money(cart.total)}`;
  }
  const fulfillBar = byId('cart-fulfillment-bar');
  if (fulfillBar) {
    fulfillBar.replaceChildren();
    if (cart.fulfillment_mode === 'DINE_IN') {
      const when = cart.dine_in_at ? new Date(cart.dine_in_at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '';
      fulfillBar.append(element('span', `🍽️ Dine-In · Table for ${cart.party_size ?? 2}${when ? ` · ${when}` : ''}`, 'fine'));
      const switchBtn = element('button', 'Switch to Delivery', 'quiet');
      switchBtn.type = 'button';
      switchBtn.onclick = async () => {
        switchBtn.disabled = true;
        try { renderCart(await json('/cart/fulfillment', { method: 'PUT', body: { mode: 'DELIVERY' } })); }
        catch (err) { append(element('p', err.message, 'pf-error fine')); switchBtn.disabled = false; }
      };
      fulfillBar.append(switchBtn);
      fulfillBar.hidden = false;
    } else {
      fulfillBar.hidden = true;
    }
  }
  const lines = byId('cart-lines');
  const clearBtn = byId('clear-cart-btn');
  if (clearBtn) clearBtn.hidden = !cart.items.length;
  lines.replaceChildren();
  if (!cart.items.length) {
    resetCartCheckout(false);
    lines.append(element('p', 'Your cart is empty. Ask Genie to find something for you.', 'muted'));
    return;
  }
  for (const item of cart.items) {
    const line = element('div', undefined, 'line cart-line');
    const nameWrap = element('div', undefined, 'cart-item-info');
    nameWrap.append(element('span', item.name));
    const meta = [money(item.subtotal), item.added_by && item.added_by !== 'You' ? `by ${item.added_by}` : '', item.note].filter(Boolean).join(' · ');
    nameWrap.append(element('small', meta, 'muted'));
    line.append(nameWrap, makeQtyControl(item.id, item.quantity));
    lines.append(line);
  }
  const total = element('div', undefined, 'line total');
  total.append(element('span', 'Total'), element('span', money(cart.total)));
  lines.append(total);
  const checkoutBox = byId('cart-checkout');
  const placeBtn = byId('cart-place-btn');
  const confirmBox = byId('cart-confirm-box');
  const errBox = byId('cart-checkout-error');
  if (checkoutBox && placeBtn) {
    checkoutBox.hidden = false;
    placeBtn.hidden = false;
    placeBtn.disabled = false;
    placeBtn.textContent = `Place order · ${money(cart.total)}`;
  }
  if (confirmBox) {
    confirmBox.hidden = true;
    confirmBox.replaceChildren();
  }
  if (errBox) errBox.hidden = true;
}

function resetCartCheckout(hasItems) {
  const checkoutBox = byId('cart-checkout');
  if (checkoutBox) checkoutBox.hidden = !hasItems;
  const placeBtn = byId('cart-place-btn');
  if (placeBtn) {
    placeBtn.hidden = !hasItems;
    placeBtn.disabled = false;
  }
  const confirmBox = byId('cart-confirm-box');
  if (confirmBox) {
    confirmBox.hidden = true;
    confirmBox.replaceChildren();
  }
  const errBox = byId('cart-checkout-error');
  if (errBox) errBox.hidden = true;
}

function showCartConfirm(preview, reconfirm = false) {
  const placeBtn = byId('cart-place-btn');
  const confirmBox = byId('cart-confirm-box');
  const errBox = byId('cart-checkout-error');
  if (!confirmBox) return;
  if (errBox) errBox.hidden = true;
  if (placeBtn) placeBtn.hidden = true;

  confirmBox.replaceChildren();
  confirmBox.append(element('strong', reconfirm ? 'High-value order check (> ₹2,000)' : 'Confirm your order'));
  confirmBox.append(element('p', `${money(preview.total)} · ${preview.eta_minutes} min ETA · ${preview.address?.label ?? profile?.address?.label ?? ''} · Pay on Delivery`, 'fine muted'));
  if (reconfirm) {
    confirmBox.append(element('p', 'Please confirm one more time to place this order above ₹2,000.', 'fine'));
  }
  const idempotencyKey = crypto.randomUUID();
  const payOnlineKey = crypto.randomUUID();
  const confirm = element('button', reconfirm ? `Confirm Pay on Delivery · ${money(preview.total)}` : `Pay on Delivery · ${money(preview.total)}`);
  confirm.type = 'button';
  const onlineBtn = element('button', reconfirm ? `Confirm Pay Online (Demo) · ${money(preview.total)}` : `Pay Online (Demo) · ${money(preview.total)}`, 'quiet');
  onlineBtn.type = 'button';
  const back = element('button', 'Cancel', 'quiet');
  back.type = 'button';
  back.onclick = () => resetCartCheckout(currentCart.items.length > 0);
  const disableAll = disabled => {
    confirm.disabled = disabled;
    onlineBtn.disabled = disabled;
    back.disabled = disabled;
  };
  confirm.onclick = async () => {
    disableAll(true);
    try {
      const result = await json('/orders', {
        method: 'POST',
        body: { confirmation_id: preview.confirmation_id, idempotency_key: idempotencyKey },
      });
      if (result.status === 'RECONFIRM_REQUIRED') {
        showCartConfirm(result, true);
        return;
      }
      renderCart(await json('/cart'));
      showOrder(result.order);
      document.querySelector('[data-tab="orders"]')?.click();
    } catch (error) {
      if (errBox) {
        errBox.textContent = error.message;
        errBox.hidden = false;
      }
      disableAll(false);
    }
  };
  onlineBtn.onclick = async () => {
    disableAll(true);
    try {
      const session = await json('/payments/sessions', {
        method: 'POST',
        body: { confirmation_id: preview.confirmation_id, idempotency_key: payOnlineKey },
      });
      if (session.status === 'RECONFIRM_REQUIRED') {
        showCartConfirm(session, true);
        return;
      }
      location.href = `/pay#${session.session_id}`;
    } catch (error) {
      if (errBox) {
        errBox.textContent = error.message;
        errBox.hidden = false;
      }
      disableAll(false);
    }
  };
  const actions = element('div', undefined, 'account-actions');
  actions.append(confirm, onlineBtn, back);
  confirmBox.append(actions);
  confirmBox.hidden = false;
}

byId('cart-place-btn')?.addEventListener('click', async () => {
  const placeBtn = byId('cart-place-btn');
  const errBox = byId('cart-checkout-error');
  if (errBox) errBox.hidden = true;
  placeBtn.disabled = true;
  try {
    const preview = await json('/orders/preview', { method: 'POST' });
    showCartConfirm(preview, false);
  } catch (error) {
    if (errBox) {
      errBox.textContent = error.message;
      errBox.hidden = false;
    }
    placeBtn.disabled = false;
  }
});

function scrollChatToBottom() {
  requestAnimationFrame(() => {
    messages.scrollTop = messages.scrollHeight;
  });
}

function append(node) {
  messages.append(node);
  scrollChatToBottom();
}

function toLocalDatetimeInput(date) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function showDineInCard(data) {
  clearPreview();
  const card = element('section', undefined, 'comparison dine-in-card');
  card.append(
    element('p', 'DINE-IN PRE-ORDER', 'eyebrow'),
    element('h3', `Reserve & pre-order in ${data.city}`),
    element('p', 'Step 1: Choose a restaurant by distance or rating, add dishes, then lock your arrival time.', 'muted fine'),
  );

  const stage = element('div', undefined, 'dine-in-stage');
  card.append(stage);

  let sortBy = data.sort_by || 'distance';
  const restaurants = [...(data.restaurants ?? [])];

  function renderRestaurants() {
    stage.replaceChildren();
    const sortRow = element('div', undefined, 'filter-chips');
    for (const [key, label] of [['distance', '📍 Nearest first'], ['rating', '★ Highest rated']]) {
      const btn = element('button', label, `filter-chip${sortBy === key ? ' active' : ''}`);
      btn.type = 'button';
      btn.onclick = () => {
        sortBy = key;
        renderRestaurants();
      };
      sortRow.append(btn);
    }
    stage.append(sortRow);

    const sorted = [...restaurants].sort((a, b) => sortBy === 'rating'
      ? b.rating - a.rating || a.distance_km - b.distance_km
      : a.distance_km - b.distance_km || b.rating - a.rating);
    const grid = element('div', undefined, 'dine-in-list');
    for (const r of sorted.slice(0, 8)) {
      const btn = element('button', undefined, 'chat-pick-card');
      btn.type = 'button';
      const info = element('div', undefined, 'pick-info');
      info.append(
        element('strong', r.name),
        element('small', `★ ${r.rating} · ${r.distance_km} km away · ${r.cuisine} · from ${money(r.min_price)}`),
      );
      btn.append(info, element('span', 'Select', 'pick-cta'));
      btn.onclick = () => renderMenuAndTime(r);
      grid.append(btn);
    }
    stage.append(grid);
    scrollChatToBottom();
  }

  async function renderMenuAndTime(rest) {
    stage.replaceChildren(element('p', `Loading menu for ${rest.name}…`, 'muted fine'));
    try {
      const { dishes } = await json(`/restaurants/${rest.id}/menu`);
      stage.replaceChildren();
      const head = element('div', undefined, 'order-card-head');
      const back = element('button', '← Restaurants', 'quiet');
      back.type = 'button';
      back.onclick = renderRestaurants;
      head.append(element('strong', `${rest.name} · ★ ${rest.rating} · ${rest.distance_km} km`), back);
      stage.append(head);

      const menuList = element('div', undefined, 'dine-in-menu');
      for (const dish of dishes.slice(0, 12)) {
        const row = element('div', undefined, 'dish-row');
        const info = element('div');
        const dot = dish.veg_type === 'veg' ? '🟢' : dish.veg_type === 'egg' ? '🟡' : '🔴';
        info.append(
          element('strong', `${dot} ${dish.name}`),
          element('small', `${money(dish.price)} · Prep ${dish.prep_minutes} min · Spice ${dish.spice_level}/5`),
        );
        const existingQty = currentCart.items.find(i => i.id === dish.id)?.quantity ?? 0;
        row.append(info, makeQtyControl(dish.id, existingQty));
        menuList.append(row);
      }
      stage.append(menuList);

      const timeBox = element('div', undefined, 'dine-in-time-box');
      timeBox.append(element('p', 'STEP 2 · EXACT ARRIVAL TIME & GUESTS', 'eyebrow'));
      const timeInput = document.createElement('input');
      timeInput.type = 'datetime-local';
      timeInput.value = toLocalDatetimeInput(new Date(Date.now() + 30 * 60_000));
      timeInput.min = toLocalDatetimeInput(new Date(Date.now() + 10 * 60_000));
      const slotRow = element('div', undefined, 'filter-chips');
      for (const [mins, label] of [[30, 'In 30 min'], [60, 'In 1 hr'], [120, 'In 2 hrs']]) {
        const chip = element('button', label, 'filter-chip');
        chip.type = 'button';
        chip.onclick = () => { timeInput.value = toLocalDatetimeInput(new Date(Date.now() + mins * 60_000)); };
        slotRow.append(chip);
      }
      const partyRow = element('div', undefined, 'dine-in-controls');
      const guestsSel = document.createElement('select');
      guestsSel.setAttribute('aria-label', 'Party size');
      for (let i = 1; i <= 10; i++) guestsSel.append(new Option(`${i} guest${i === 1 ? '' : 's'}`, String(i), false, i === 2));
      const confirmBtn = element('button', 'Reserve & preview order');
      confirmBtn.type = 'button';
      const errEl = element('p', '', 'pf-error fine');
      errEl.hidden = true;
      confirmBtn.onclick = async () => {
        errEl.hidden = true;
        if (!currentCart.items.length) {
          errEl.textContent = 'Add at least one dish above before reserving your table.';
          errEl.hidden = false;
          return;
        }
        confirmBtn.disabled = true;
        try {
          const iso = new Date(timeInput.value).toISOString();
          const updated = await json('/cart/fulfillment', {
            method: 'PUT',
            body: { mode: 'DINE_IN', dine_in_at: iso, party_size: Number(guestsSel.value) },
          });
          renderCart(updated);
          send('preview my cart');
        } catch (error) {
          errEl.textContent = error.message;
          errEl.hidden = false;
          confirmBtn.disabled = false;
        }
      };
      partyRow.append(timeInput, guestsSel);
      timeBox.append(slotRow, partyRow, confirmBtn, errEl);
      stage.append(timeBox);
      scrollChatToBottom();
    } catch (error) {
      stage.replaceChildren(element('p', error.message, 'pf-error fine'));
    }
  }

  renderRestaurants();
  append(card);
}

function showComparison(data) {
  clearPreview();
  replyTo = data.reply_to;
  const card = element('section', undefined, 'comparison');
  card.append(element('p', 'MENU COMPARISON', 'eyebrow'), element('h3', 'Which trade-off works for you?'));
  const scope = `${data.dish_count} matching dishes across ${data.restaurant_count} open restaurants in ${data.city}.`;
  const budget = data.remaining == null
    ? data.replacing
      ? `Alternatives to ${data.replacing.quantity} × ${data.replacing.name} with no budget cap.`
      : data.cart_total
      ? `No budget cap (current cart ${money(data.cart_total)}).`
      : 'No budget cap for one serving.'
    : data.replacing
    ? `Alternatives to ${data.replacing.quantity} × ${data.replacing.name}, within ${money(data.remaining)} for the replacement.`
    : data.cart_total
    ? `${money(data.remaining)} available after your ${money(data.cart_total)} cart.`
    : `Up to ${money(data.remaining)} for one serving.`;
  card.append(element('p', `${scope} ${budget}`, 'muted'));
  const diets = { any: 'Any diet', veg: 'Vegetarian', nonveg: 'All diets', jain: 'Jain', eggetarian: 'Eggetarian' };
  const dietsApplied = [...new Set([data.diet, data.requested_diet].filter(Boolean))].map(diet => diets[diet]);
  const exclusions = data.excluded_allergens.map(name => name.replaceAll('_', ' '));
  card.append(element('p', `${dietsApplied.join(' · ')}${exclusions.length ? ` · Excludes ${exclusions.join(', ')} by menu label` : ''}`, 'fine'));
  for (const [index, option] of data.options.entries()) {
    const row = element('article', undefined, 'meal-choice');
    row.append(element('span', option.reasons.join(' · '), 'choice-label'),
      element('h4', option.name), element('p', option.restaurant, 'muted'),
      element('p', `${money(option.price)} · ${option.eta_minutes} min ETA · ${option.rating}/5 rating · Spice ${option.spice_level}/5`));
    const action = data.replacing ? 'Swap to' : 'Add';
    const button = element('button', `${action} option ${index + 1}`, 'quiet');
    button.type = 'button';
    button.setAttribute('aria-label', `${action} option ${index + 1}: ${option.name}`);
    button.addEventListener('click', () => send(`Choose option ${index + 1}`));
    row.append(button);
    card.append(row);
  }
  card.append(element('p', data.replacing ? 'Your current dish stays in the cart unless you choose a replacement.' : 'Choose one to add it to your cart. You’ll review it before ordering.', 'fine muted'));
  append(card);
}

function showPreview(data) {
  clearPreview();
  replyTo = data.reply_to;
  const card = element('section', undefined, 'preview');
  card.append(element('strong', data.reconfirm ? 'Confirm the high-value order again' : 'Review your order'));
  const items = element('ul');
  for (const { quantity, name, subtotal } of data.items) items.append(element('li', `${quantity} × ${name} · ${money(subtotal)}`));
  card.append(items, element('p', `${money(data.total)} total · ${data.eta_minutes} min ETA`), element('p', `Deliver to: ${data.address}`));
  if (data.checks?.length) {
    const facts = element('ul', undefined, 'fit-checks');
    for (const check of data.checks) facts.append(element('li', check));
    card.append(element('strong', 'How it fits'), facts);
  }
  if (data.requires_second_confirmation && !data.reconfirm) {
    card.append(element('p', 'Orders above ₹2,000 need one extra confirmation.'));
  }
  confirmButton = element('button', data.reconfirm ? 'Yes, confirm again' : 'Yes, confirm');
  confirmButton.type = 'button';
  confirmButton.disabled = busy;
  let sent = false;
  confirmButton.addEventListener('click', () => {
    if (sent) return;
    sent = true;
    confirmButton.disabled = true;
    send('yes');
  });
  const onlineChatBtn = element('button', 'Pay Online (Demo)', 'quiet');
  onlineChatBtn.type = 'button';
  onlineChatBtn.disabled = busy;
  onlineChatBtn.addEventListener('click', async () => {
    onlineChatBtn.disabled = true;
    try {
      const fresh = await json('/orders/preview', { method: 'POST' });
      const sess = await json('/payments/sessions', {
        method: 'POST',
        body: { confirmation_id: fresh.confirmation_id, idempotency_key: crypto.randomUUID() },
      });
      if (sess.status === 'RECONFIRM_REQUIRED') {
        document.querySelector('[data-tab="cart"]')?.click();
        showCartConfirm(sess, true);
        return;
      }
      location.href = `/pay#${sess.session_id}`;
    } catch (error) {
      append(element('p', error.message, 'pf-error fine'));
      onlineChatBtn.disabled = false;
    }
  });
  const actions = element('div', undefined, 'account-actions');
  actions.append(confirmButton, onlineChatBtn);
  if (!data.reconfirm) {
    const more = element('button', 'Add more items', 'quiet');
    more.type = 'button';
    more.onclick = () => {
      document.querySelector('[data-tab="explore"]')?.click();
      byId('message').focus();
    };
    const swap = element('button', 'Any other option?', 'quiet');
    swap.type = 'button';
    swap.onclick = () => send('Any other option?');
    actions.append(swap, more);
  }
  card.append(actions);
  append(card);
  renderCart(data);
}

let pushSubscribed = false;
let swRegistration = null;

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replaceAll('-', '+').replaceAll('_', '/');
  const raw = atob(base64);
  return Uint8Array.from(raw, ch => ch.charCodeAt(0));
}

function isIosNonStandalone() {
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
  return ios && !standalone;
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

async function refreshAlertsUI() {
  const card = byId('alerts-card');
  if (!card) return;
  const badge = byId('alerts-badge');
  const statusEl = byId('alerts-status');
  const enableBtn = byId('alerts-enable');
  const testBtn = byId('alerts-test');
  const disableBtn = byId('alerts-disable');
  const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  if (!supported) {
    badge.textContent = 'Unavailable';
    badge.className = 'badge';
    statusEl.textContent = isIosNonStandalone()
      ? 'On iPhone, tap Share → Add to Home Screen first to enable lock-screen order alerts.'
      : 'Your browser does not support background push alerts. Live updates still work while this tab is open.';
    enableBtn.hidden = true;
    testBtn.hidden = true;
    disableBtn.hidden = true;
    return;
  }
  if (Notification.permission === 'denied') {
    pushSubscribed = false;
    badge.textContent = 'Blocked';
    badge.className = 'badge cancelled';
    statusEl.textContent = 'Notifications are blocked in your browser site settings. Allow them to receive mobile alerts.';
    enableBtn.hidden = true;
    testBtn.hidden = true;
    disableBtn.hidden = true;
    return;
  }
  try {
    const reg = await getSwRegistration();
    const sub = await reg?.pushManager.getSubscription();
    const server = await json('/notifications/config');
    pushSubscribed = Boolean(sub && server.subscribed);
    if (pushSubscribed) {
      badge.textContent = server.deviceCount > 1 ? `On · ${server.deviceCount} devices` : 'On';
      badge.className = 'badge delivered';
      statusEl.textContent = 'Order updates will push to this device automatically — even when you lock your phone or close the tab.';
      enableBtn.hidden = true;
      testBtn.hidden = false;
      disableBtn.hidden = false;
    } else {
      badge.textContent = 'Off';
      badge.className = 'badge';
      statusEl.textContent = isIosNonStandalone()
        ? 'On iPhone, tap Share → Add to Home Screen first to enable lock-screen order alerts.'
        : 'Get push notifications when your order moves from Placed to Delivered — even with the app closed.';
      enableBtn.hidden = false;
      testBtn.hidden = true;
      disableBtn.hidden = true;
    }
  } catch (error) {
    statusEl.textContent = error.message || 'Could not check notification status.';
  }
}

async function enableAlerts() {
  const statusEl = byId('alerts-status');
  const enableBtn = byId('alerts-enable');
  if (enableBtn) enableBtn.disabled = true;
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      await refreshAlertsUI();
      return false;
    }
    const config = await json('/notifications/config');
    if (!config.enabled || !config.publicKey) throw new Error('Push alerts are unavailable on this server.');
    const reg = await getSwRegistration();
    if (!reg) throw new Error('Could not register the notification service worker.');
    const ready = await navigator.serviceWorker.ready;
    const subscription = await ready.pushManager.getSubscription()
      ?? await ready.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(config.publicKey),
      });
    await json('/notifications/subscribe', { method: 'POST', body: subscription.toJSON() });
    pushSubscribed = true;
    await refreshAlertsUI();
    return true;
  } catch (error) {
    if (statusEl) statusEl.textContent = error.message || 'Could not enable alerts.';
    return false;
  } finally {
    if (enableBtn) enableBtn.disabled = false;
  }
}

async function disableAlerts() {
  try {
    const reg = await getSwRegistration();
    const sub = await reg?.pushManager.getSubscription();
    const endpoint = sub?.endpoint;
    if (sub) await sub.unsubscribe().catch(() => {});
    await json('/notifications/subscribe', { method: 'DELETE', body: endpoint ? { endpoint } : {} });
    pushSubscribed = false;
  } catch (error) {
    const statusEl = byId('alerts-status');
    if (statusEl) statusEl.textContent = error.message || 'Could not turn off alerts.';
  }
  await refreshAlertsUI();
}

async function sendTestAlert() {
  const statusEl = byId('alerts-status');
  const testBtn = byId('alerts-test');
  if (testBtn) testBtn.disabled = true;
  try {
    const { sent } = await json('/notifications/test', { method: 'POST' });
    if (statusEl) statusEl.textContent = sent
      ? `Test notification sent to ${sent} device(s).`
      : 'No active subscription found. Tap Enable alerts to reconnect this device.';
  } catch (error) {
    if (statusEl) statusEl.textContent = error.message || 'Could not send test alert.';
  } finally {
    if (testBtn) testBtn.disabled = false;
  }
}

function notifyIfHidden(orderId, stageText) {
  if (!document.hidden || pushSubscribed || !('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification('Twiggy Genie order update', {
      body: `Order #${orderId.slice(0, 8)}: ${stageText}`,
      tag: `twiggy-order-${orderId}`,
      icon: '/images/logo.svg',
    });
  } catch { /* Mobile browsers without SW Notification constructor fall back to Web Push. */ }
}

function showOrder(order) {
  const card = element('section', undefined, 'preview');
  card.append(element('strong', 'Order placed'), element('p', `${money(order.total)} · ${order.eta_minutes} min ETA · Pay on Delivery`),
    element('p', `Order ID: ${order.id}`));
  let timeline = buildOrderTimeline(order.status ?? 'PLACED');
  card.append(timeline);
  const track = element('button', 'Track order', 'quiet');
  track.type = 'button';
  track.addEventListener('click', () => send(`Track order ${order.id}`));
  const cancel = element('button', 'Cancel order', 'quiet');
  cancel.type = 'button';
  cancel.addEventListener('click', () => send(`Cancel order ${order.id}`));
  const notifyBtn = element('button', 'Alert my phone', 'quiet');
  notifyBtn.type = 'button';
  notifyBtn.hidden = pushSubscribed || !('PushManager' in window && 'serviceWorker' in navigator);
  notifyBtn.addEventListener('click', async () => {
    notifyBtn.disabled = true;
    const ok = await enableAlerts();
    notifyBtn.hidden = ok;
    notifyBtn.disabled = false;
  });
  const actions = element('div', undefined, 'account-actions');
  actions.append(track, cancel, notifyBtn);
  card.append(actions);
  append(card);
  const riderLine = element('p', '', 'fine muted');
  riderLine.hidden = !order.delivery_agent;
  if (order.delivery_agent) {
    riderLine.textContent = `🛵 ${order.delivery_agent.name} · ${order.delivery_agent.distance_km} km away${order.delivery_agent.phone ? ` · ${order.delivery_agent.phone}` : ''}`;
  }
  const status = element('p', 'Connecting to live tracking…', 'fine');
  status.setAttribute('role', 'status');
  card.append(riderLine, status);
  watchOrder(order.id, status, (nextStatus, agent) => {
    if (agent) {
      riderLine.textContent = `🛵 ${agent.name} · ${agent.distance_km} km away${agent.phone ? ` · ${agent.phone}` : ''}`;
      riderLine.hidden = false;
    }
    if (nextStatus === 'CANCELLED') {
      timeline.remove();
      return;
    }
    const updated = buildOrderTimeline(nextStatus);
    timeline.replaceWith(updated);
    timeline = updated;
    notifyIfHidden(order.id, nextStatus.toLowerCase().replaceAll('_', ' '));
  });
}

async function watchOrder(id, label, onStatus) {
  const controller = new AbortController();
  tracking.add(controller);
  let terminal = false;
  try {
    const response = await request(`/orders/${id}/events`, { signal: controller.signal });
    if (!response.ok) throw new Error('Tracking unavailable.');
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const frames = (buffer + chunk).split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        if (!frame.startsWith('data: ')) continue;
        const { status, delivery_agent } = JSON.parse(frame.slice(6));
        label.textContent = `Live status: ${status.toLowerCase().replaceAll('_', ' ')}`;
        onStatus?.(status, delivery_agent);
        terminal = ['CANCELLED', 'DELIVERED'].includes(status);
      }
    }
  } catch { /* Manual tracking remains available when the stream disconnects. */ }
  finally {
    tracking.delete(controller);
    if (!terminal && !controller.signal.aborted) label.textContent = 'Live updates disconnected. Use Track order to refresh.';
  }
}

function upgradeBulletChoices(bubble) {
  if (!bubble) return;
  const raw = bubble.textContent.trim();
  const lines = raw.split(/\n+/).map(l => l.trim()).filter(Boolean);
  const items = lines.filter(l => /^[•\-*]\s+/.test(l));
  if (!items.length) return;
  bubble.replaceChildren();
  bubble.classList.add('pick-bubble');
  for (const line of lines) {
    if (/^[•\-*]\s+/.test(line)) {
      const content = line.replace(/^[•\-*]\s+/, '');
      const [title, ...rest] = content.split(/\s+[—–]\s+/);
      const cleanName = title.replace(/\s*\([^)]*\)\s*$/, '').trim();
      const btn = element('button', undefined, 'chat-pick-card');
      btn.type = 'button';
      const info = element('div', undefined, 'pick-info');
      info.append(element('strong', title.trim()));
      if (rest.length) info.append(element('small', rest.join(' · ')));
      btn.append(info, element('span', 'Add', 'pick-cta'));
      btn.onclick = () => send(`Order ${cleanName}`);
      bubble.append(btn);
    } else {
      bubble.append(element('p', line, 'pick-text'));
    }
  }
}

async function send(message) {
  if (busy || loadingChat || !message.trim()) return;
  busy = true;
  byId('send').disabled = true;
  byId('message').value = '';
  const parent = replyTo;
  clearPreview();
  append(element('div', message, 'bubble user'));
  const trace = element('details', undefined, 'trace');
  const tools = element('ol');
  trace.open = true;
  trace.append(element('summary', 'Genie is working…'), tools);
  append(trace);
  let bubble;
  let reply = '';
  let currentTool;
  const controller = new AbortController();
  activeRequest = controller;

  function event(type, data) {
    switch (type) {
      case 'delta':
        if (!bubble) {
          bubble = element('div', '', 'bubble');
          append(bubble);
        }
        reply += data.text;
        bubble.textContent = reply.replace(/[ \t]+/g, ' ').replace(/ +([,.!?;:])/g, '$1');
        messages.scrollTop = messages.scrollHeight;
        break;
      case 'tool':
        if (data.status === 'running') {
          currentTool = element('li');
          tools.append(currentTool);
        }
        if (currentTool) {
          const label = data.name.replaceAll('_', ' ');
          currentTool.textContent = data.message ? `${label} — ${data.message}` : `${label} — ${data.status}`;
          scrollChatToBottom();
        }
        break;
      case 'cart': renderCart(data); break;
      case 'comparison': showComparison(data); break;
      case 'dine_in_options': showDineInCard(data); break;
      case 'cancel_preview': {
        clearPreview();
        replyTo = data.reply_to;
        const card = element('section', undefined, 'preview');
        card.append(element('strong', 'Cancel this order?'),
          element('p', `Order ${data.order_id} · ${money(data.total)} · ${data.status.toLowerCase()}`));
        confirmButton = element('button', 'Yes, cancel order');
        confirmButton.type = 'button';
        confirmButton.disabled = busy;
        confirmButton.addEventListener('click', () => send('yes'));
        card.append(confirmButton);
        append(card);
        break;
      }
      case 'preview': showPreview(data); break;
      case 'order': showOrder(data); break;
      case 'error': append(element('div', data.message, 'bubble')); break;
    }
  }

  try {
    if (!conversationId) {
      conversationId = (await json('/genie/conversations', { method: 'POST' })).id;
      sessionStorage.setItem('twiggy-chat', conversationId);
      byId('chat-title').textContent = message.slice(0, 70);
    }
    const response = await request('/genie/chat', {
      body: { conversation_id: conversationId, message, ...(parent && { reply_to: parent }) }, signal: controller.signal,
    });
    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.message ?? error.issues?.[0]?.message ?? 'Couldn’t start the chat.');
    }
    let buffer = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      const frames = (buffer + chunk).split('\n\n');
      buffer = frames.pop();
      for (const frame of frames) {
        const [type, payload] = frame.split('\n');
        event(type.slice(7), JSON.parse(payload.slice(6)));
      }
    }
    if (byId('speak').checked && 'speechSynthesis' in window) {
      const text = messages.lastElementChild?.innerText || reply;
      if (text) window.speechSynthesis.speak(new SpeechSynthesisUtterance(text));
    }
  } catch (error) {
    if (!controller.signal.aborted) append(element('div', error.message, 'bubble'));
  } finally {
    activeRequest = null;
    busy = false;
    byId('send').disabled = false;
    if (confirmButton) confirmButton.disabled = false;
    if (tools.children.length) {
      trace.firstChild.textContent = `Tool activity (${tools.children.length})`;
      trace.open = false;
    } else trace.remove();
    upgradeBulletChoices(bubble);
    scrollChatToBottom();
    if (profile) byId('message').focus();
    if (profile && !controller.signal.aborted) await refreshThreads().catch(error => append(element('div', error.message, 'bubble')));
  }
}

function readResetToken() {
  const fromQuery = new URLSearchParams(location.search).get('reset');
  if (fromQuery && /^[A-Za-z0-9_-]{43}$/.test(fromQuery)) return fromQuery;
  const fromHash = /[#&]reset=([A-Za-z0-9_-]{43})(?:&|$)/.exec(location.hash)?.[1];
  return fromHash ?? null;
}
let resetToken = readResetToken();
if (resetToken) history.replaceState(null, '', location.pathname);
function setAuthView(view) {
  if (view === 'reset') {
    const loader = byId('boot-loading');
    if (loader) loader.hidden = true;
    byId('welcome').hidden = false;
    byId('workspace').hidden = true;
  }
  byId('auth-form').hidden = view !== 'auth';
  byId('forgot-form').hidden = view !== 'forgot';
  byId('reset-form').hidden = view !== 'reset';
  byId('auth-toggle').hidden = view !== 'auth';
  byId('forgot-open').hidden = view !== 'auth' || signup;
  byId('auth-error').textContent = '';
  byId('auth-notice').hidden = true;
  if (view === 'forgot') byId('auth-title').textContent = 'Reset your password';
  else if (view === 'reset') byId('auth-title').textContent = 'Set a new password';
  else byId('auth-title').textContent = signup ? 'Create an account' : 'Sign in';
}
if (resetToken) setAuthView('reset');
window.addEventListener('hashchange', () => {
  const nextToken = readResetToken();
  if (nextToken) {
    resetToken = nextToken;
    history.replaceState(null, '', location.pathname);
    setAuthView('reset');
  }
});
byId('forgot-open')?.addEventListener('click', () => {
  byId('forgot-form').elements.email.value = authForm.elements.email.value;
  setAuthView('forgot');
});
byId('forgot-back')?.addEventListener('click', () => setAuthView('auth'));
byId('reset-back')?.addEventListener('click', () => {
  resetToken = null;
  history.replaceState(null, '', location.pathname);
  setAuthView('auth');
});
byId('forgot-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const btn = byId('forgot-submit');
  btn.disabled = true;
  byId('auth-error').textContent = '';
  byId('auth-notice').hidden = true;
  try {
    const email = event.currentTarget.elements.email.value.trim();
    const res = await json('/auth/forgot-password', { body: { email } });
    byId('auth-notice').textContent = res.message;
    byId('auth-notice').hidden = false;
  } catch (error) {
    byId('auth-error').textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});
byId('reset-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const password = form.elements.password.value;
  const confirm = form.elements.confirm.value;
  byId('auth-error').textContent = '';
  byId('auth-notice').hidden = true;
  if (password !== confirm) {
    byId('auth-error').textContent = 'Passwords do not match.';
    return;
  }
  const btn = byId('reset-submit');
  btn.disabled = true;
  try {
    const res = await json('/auth/reset-password', { body: { token: resetToken, password } });
    resetToken = null;
    form.reset();
    history.replaceState(null, '', location.pathname);
    signup = false;
    setAuthView('auth');
    byId('auth-notice').textContent = res.message;
    byId('auth-notice').hidden = false;
  } catch (error) {
    byId('auth-error').textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});

byId('auth-toggle').addEventListener('click', () => {
  signup = !signup;
  byId('signup-profile').hidden = true;
  for (const field of byId('signup-profile').querySelectorAll('input, select')) field.disabled = true;
  byId('auth-submit').textContent = signup ? 'Create account' : 'Sign in';
  byId('auth-toggle').textContent = signup ? 'Already have an account? Sign in' : 'Create an account';
  authForm.elements.password.autocomplete = signup ? 'new-password' : 'current-password';
  setAuthView('auth');
});
authForm.addEventListener('submit', async event => {
  event.preventDefault();
  byId('auth-error').textContent = '';
  byId('auth-submit').disabled = true;
  try {
    const { email, password } = authForm.elements;
    const body = { email: email.value, password: password.value };
    await json(signup ? '/auth/signup' : '/auth/login', { body });
    await connect();
    if (profile) {
      document.querySelector(`[data-tab="${groupKey ? 'cart' : 'explore'}"]`)?.click();
      detectNearestCity();
    }
    authForm.reset();
  } catch (error) {
    byId('auth-error').textContent = error.message;
  } finally {
    byId('auth-submit').disabled = false;
  }
});
byId('demo').addEventListener('click', async event => {
  event.currentTarget.disabled = true;
  try {
    await json('/eval/token', { body: { city: 'Bengaluru', diet: 'veg', budget: 500, allergens: ['peanut'] } });
    await connect();
    if (profile) {
      document.querySelector(`[data-tab="${groupKey ? 'cart' : 'explore'}"]`)?.click();
      detectNearestCity();
    }
  } catch (error) {
    byId('auth-error').textContent = error.message;
  } finally {
    byId('demo').disabled = false;
  }
});
byId('logout').addEventListener('click', async () => {
  activeRequest?.abort();
  stopTracking();
  window.speechSynthesis?.cancel();
  try {
    const response = await request('/auth/logout', { method: 'POST' });
    if (!response.ok && response.status !== 401) throw new Error();
  } catch {
    append(element('p', 'Could not confirm sign-out. Reload and try again.', 'muted'));
    return;
  }
  sessionStorage.removeItem('twiggy-chat');
  location.reload();
});
composer.addEventListener('submit', event => {
  event.preventDefault();
  send(byId('message').value);
});
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (Recognition) {
  const dictate = byId('dictate');
  dictate.hidden = false;
  let activeRecognition = null;
  const reset = () => {
    activeRecognition = null;
    dictate.setAttribute('aria-pressed', 'false');
    dictate.title = 'Voice command';
    dictate.classList.remove('recording');
  };
  dictate.addEventListener('click', () => {
    if (activeRecognition) {
      activeRecognition.stop();
      return;
    }
    const recognition = new Recognition();
    recognition.lang = 'en-IN';
    recognition.interimResults = true;
    activeRecognition = recognition;
    dictate.setAttribute('aria-pressed', 'true');
    dictate.title = 'Stop listening';
    dictate.classList.add('recording');
    recognition.onresult = event => {
      const transcript = [...event.results].map(r => r[0].transcript).join(' ').trim();
      byId('message').value = transcript.slice(0, 1000);
      byId('message').focus();
    };
    recognition.onerror = event => {
      const reasons = {
        'not-allowed': 'Microphone permission denied. Allow mic access in your browser.',
        'no-speech': 'No speech detected. Try speaking closer to the mic.',
        network: 'Speech recognition network error. Type your message instead.',
      };
      append(element('p', reasons[event.error] ?? 'Voice command unavailable. Type your message instead.', 'muted'));
    };
    recognition.onend = reset;
    recognition.start();
  });
}
byId('speech-control').hidden = !('speechSynthesis' in window);
for (const button of document.querySelectorAll('[data-prompt]')) {
  button.addEventListener('click', () => send(button.dataset.prompt));
}

const TIMELINE_STAGES = [
  ['PLACED', 'Placed'],
  ['ACCEPTED', 'Accepted'],
  ['PREPARING', 'Preparing'],
  ['OUT_FOR_DELIVERY', 'On way'],
  ['DELIVERED', 'Delivered'],
];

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

async function loadOrdersPanel() {
  const list = byId('orders-list');
  if (!list) return;
  try {
    const { orders } = await json('/orders');
    list.replaceChildren();
    if (!orders?.length) {
      list.append(element('p', 'No orders yet. Ask Genie to find a meal!', 'muted fine'));
      return;
    }
    for (const order of orders) {
      const card = element('div', '', 'order-card');
      const head = element('div', '', 'order-card-head');
      head.append(element('strong', `₹${order.total}`));
      const badgeClass = order.status === 'CANCELLED' ? 'badge cancelled'
        : order.status === 'DELIVERED' ? 'badge delivered' : 'badge';
      head.append(element('span', order.status.replaceAll('_', ' '), badgeClass));
      card.append(head);
      const summary = order.items.map(i => `${i.quantity}× ${i.name}`).join(', ');
      card.append(element('p', summary));
      if (order.status !== 'CANCELLED') card.append(buildOrderTimeline(order.status));
      const payLabel = order.payment
        ? `${order.payment.method} · ${order.payment.status}`
        : 'Pay on Delivery';
      card.append(element('p', `${order.eta_minutes} min ETA · ${payLabel} · ${new Date(order.placed_at).toLocaleString()}`, 'muted'));
      if (order.delivery_agent) {
        card.append(element('p', `🛵 Partner: ${order.delivery_agent.name} · ${order.delivery_agent.distance_km} km${order.delivery_agent.phone ? ` · ${order.delivery_agent.phone}` : ''}`, 'fine'));
      }
      const actions = element('div', '', 'account-actions');
      const invoice = element('a', 'View invoice', 'quiet invoice-link');
      invoice.href = `/api/orders/${order.id}/invoice`;
      invoice.target = '_blank';
      invoice.rel = 'noopener';
      actions.append(invoice);
      if (['PLACED', 'ACCEPTED', 'PREPARING'].includes(order.status)) {
        const cancel = element('button', 'Cancel order', 'quiet');
        cancel.type = 'button';
        cancel.onclick = async () => {
          cancel.disabled = true;
          try {
            await json(`/orders/${order.id}/cancel`, { method: 'POST' });
            await loadOrdersPanel();
          } catch (error) {
            card.append(element('p', error.message, 'muted'));
          }
        };
        actions.append(cancel);
      }
      card.append(actions);
      list.append(card);
    }
  } catch (error) {
    list.replaceChildren(element('p', error.message || 'Could not load orders.', 'muted fine'));
  }
}

function renderAccountPanel() {
  const box = byId('account-summary');
  if (!box) return;
  box.replaceChildren();
  const rows = [
    ['City', profile?.city ?? '—'],
    ['Diet', profile?.diet ?? '—'],
    ['Allergens', profile?.allergens?.length ? profile.allergens.join(', ') : 'None'],
    ['Default budget', profile?.budget == null ? 'Any (no limit)' : `₹${profile.budget}`],
    ['Address', profile?.address?.label ?? '—'],
  ];
  for (const [label, value] of rows) {
    const row = element('div', '', 'account-stat');
    row.append(element('span', label, 'muted'), element('strong', String(value)));
    box.append(row);
  }
}

let ordersTimer = null;
function stopOrdersPolling() {
  if (ordersTimer) {
    clearInterval(ordersTimer);
    ordersTimer = null;
  }
}

const cityLandmarks = {
  Delhi: ['🏛️', 'India Gate'],
  Bengaluru: ['🌿', 'Vidhana Soudha'],
  Mumbai: ['🌊', 'Gateway of India'],
  Hyderabad: ['🕌', 'Charminar'],
  Chennai: ['🏖️', 'Marina Beach'],
  Pune: ['🏰', 'Shaniwar Wada'],
};

let activeExploreFilter = 'all';
function exploreFilterBody(query) {
  const body = {};
  if (query.trim()) body.name = query.trim();
  switch (activeExploreFilter) {
    case 'veg': body.diet = 'veg'; break;
    case 'jain': body.diet = 'jain'; break;
    case 'spicy': body.min_spice = 4; break;
    case 'budget': body.max_price = 200; break;
    case 'fast': body.max_eta = 25; break;
    case 'top': body.min_rating = 4; break;
  }
  return body;
}

async function loadExplore(query = '') {
  const list = byId('explore-list');
  const banner = byId('explore-city-banner');
  if (!list) return;
  try {
    const { restaurants } = await json('/restaurants/search', { body: exploreFilterBody(query) });
    if (banner && profile?.city) {
      const [icon, landmark] = cityLandmarks[profile.city] ?? ['📍', profile.city];
      banner.replaceChildren();
      banner.append(element('span', icon, 'city-icon'));
      const info = element('div');
      info.append(element('strong', `${profile.city} · ${landmark}`));
      info.append(element('small', `Showing ${restaurants?.length ?? 0} open restaurant(s) in ${profile.city}`));
      banner.append(info);
      const pill = element('button', 'Checking weather…', 'weather-pill');
      pill.type = 'button';
      pill.hidden = true;
      pill.title = 'Ask Genie for a weather-matched meal';
      pill.addEventListener('click', () => send('Suggest a meal for right now'));
      banner.append(pill);
      json('/weather').then(w => {
        if (!pill.isConnected) return;
        if (w?.available) {
          pill.textContent = `${w.emoji} ${w.temperature_c}°C · ${w.condition} · Try ${w.cuisine}`;
          pill.hidden = false;
        } else if (w?.cuisine) {
          pill.textContent = `🍽️ ${w.meal_slot} · Try ${w.cuisine}`;
          pill.hidden = false;
        }
      }).catch(() => {});
    }
    list.replaceChildren();
    if (!restaurants?.length) {
      list.append(element('p', 'No open restaurants match that search.', 'muted fine'));
      return;
    }
    for (const r of restaurants.slice(0, 20)) {
      const card = element('button', '', 'rest-card');
      card.type = 'button';
      card.append(element('strong', r.name));
      const meta = element('div', '', 'rest-meta');
      meta.append(element('span', `${r.cuisine} · ${r.min_eta_minutes} min`), element('span', `★ ${r.rating} · from ₹${r.min_price}`));
      card.append(meta);
      card.onclick = () => loadRestaurantMenu(r.id);
      list.append(card);
    }
  } catch (error) {
    list.replaceChildren(element('p', error.message || 'Could not load restaurants.', 'muted fine'));
  }
}

async function loadRestaurantMenu(id) {
  const list = byId('explore-list');
  if (!list) return;
  try {
    const { restaurant, dishes } = await json(`/restaurants/${id}/menu`);
    list.replaceChildren();
    const head = element('div', '', 'menu-header');
    const back = element('button', '← All restaurants', 'quiet');
    back.type = 'button';
    back.onclick = () => loadExplore(byId('explore-search').value);
    const meta = element('div', '', 'menu-header-meta');
    meta.append(
      element('strong', `${restaurant.name} · ★ ${restaurant.rating}`),
      element('p', `${restaurant.cuisine} · ${dishes.length} eligible dishes`, 'muted fine'),
    );
    head.append(back, meta);
    list.append(head);
    for (const dish of dishes) {
      const row = element('div', '', 'dish-row');
      const info = element('div');
      const dot = dish.veg_type === 'veg' ? '🟢' : dish.veg_type === 'egg' ? '🟡' : '🔴';
      info.append(element('strong', `${dot} ${dish.name}`));
      info.append(element('small', `₹${dish.price} · ${dish.eta_minutes} min · Spice ${dish.spice_level}/5`));
      const qty = currentCart.items.find(i => i.id === dish.id)?.quantity ?? 0;
      row.append(info, makeQtyControl(dish.id, qty));
      list.append(row);
    }
  } catch (error) {
    list.replaceChildren(element('p', error.message || 'Could not load menu.', 'muted fine'));
  }
}

let exploreTimer;
byId('explore-search')?.addEventListener('input', event => {
  clearTimeout(exploreTimer);
  exploreTimer = setTimeout(() => loadExplore(event.target.value), 250);
});
for (const chip of document.querySelectorAll('.filter-chip')) {
  chip.addEventListener('click', () => {
    activeExploreFilter = chip.dataset.filter;
    for (const c of document.querySelectorAll('.filter-chip')) c.classList.toggle('active', c === chip);
    loadExplore(byId('explore-search')?.value ?? '');
  });
}
byId('mobile-cart-bar')?.addEventListener('click', () => {
  document.querySelector('[data-tab="cart"]')?.click();
  byId('tab-cart')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
});
function syncOfflineBanner() {
  const banner = byId('offline-banner');
  if (banner) banner.hidden = navigator.onLine;
}
window.addEventListener('offline', syncOfflineBanner);
window.addEventListener('online', syncOfflineBanner);
syncOfflineBanner();

for (const tab of document.querySelectorAll('.side-tab')) {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    for (const btn of document.querySelectorAll('.side-tab')) {
      btn.setAttribute('aria-selected', String(btn === tab));
    }
    byId('tab-cart').hidden = target !== 'cart';
    byId('tab-explore').hidden = target !== 'explore';
    byId('tab-orders').hidden = target !== 'orders';
    byId('tab-account').hidden = target !== 'account';
    stopOrdersPolling();
    if (target === 'explore') loadExplore(byId('explore-search')?.value ?? '');
    if (target === 'orders') {
      loadOrdersPanel();
      refreshAlertsUI();
      ordersTimer = setInterval(loadOrdersPanel, 5000);
    }
    if (target === 'account') renderAccountPanel();
    if (!groupKey) {
      const slug = target === 'explore' ? 'menu' : target;
      if (location.hash !== `#${slug}`) history.replaceState(null, '', `#${slug}`);
    }
  });
}
byId('refresh-orders')?.addEventListener('click', loadOrdersPanel);
byId('alerts-enable')?.addEventListener('click', enableAlerts);
byId('alerts-test')?.addEventListener('click', sendTestAlert);
byId('alerts-disable')?.addEventListener('click', disableAlerts);
navigator.serviceWorker?.addEventListener('message', event => {
  if (event.data?.type === 'OPEN_ORDER') {
    document.querySelector('[data-tab="orders"]')?.click();
  }
});
byId('genie-fab')?.addEventListener('click', () => {
  const input = byId('message');
  if (input && !byId('workspace').hidden) {
    input.scrollIntoView({ behavior: 'smooth', block: 'center' });
    input.focus();
  } else {
    byId('welcome')?.scrollIntoView({ behavior: 'smooth' });
  }
});
byId('account-edit-profile')?.addEventListener('click', () => {
  location.href = '/profile';
});
byId('account-connect-agent')?.addEventListener('click', () => byId('connect-agent').click());

try {
  const [config] = await Promise.all([json('/cities'), connect()]);
  cities = config.cities;
  setupWelcomeCityPicker();
  await applyPickedWelcomeCity();
  setupPreferences('signup-profile');
  for (const field of byId('signup-profile').querySelectorAll('input, select')) field.disabled = true;
  byId('demo').hidden = !config.demo_enabled;
  json('/auth/google/status').then(({ enabled }) => {
    const btn = byId('google-login');
    if (btn) btn.hidden = !enabled;
  }).catch(() => {});
  if (resetToken) {
    setAuthView('reset');
  } else if (profile) {
    const hashTab = { '#menu': 'explore', '#cart': 'cart', '#orders': 'orders', '#account': 'account' }[location.hash];
    const initialTab = groupKey ? 'cart' : (hashTab ?? 'explore');
    document.querySelector(`[data-tab="${initialTab}"]`)?.click();
    detectNearestCity();
    getSwRegistration().then(() => refreshAlertsUI());
  }
  if (!resetToken && profile && !messages.children.length) {
    function runPreferenceChatWizard() {
      const draft = {
        city: profile.city ?? 'Bengaluru',
        diet: profile.diet ?? 'veg',
        allergens: [...(profile.allergens ?? [])],
        budget: profile.budget ?? 500,
      };
      function askStep(question, options, onPick) {
        const bubble = element('div', '', 'preview');
        bubble.append(element('p', question));
        const row = element('div', '', 'account-actions');
        for (const { label, value, primary } of options) {
          const btn = element('button', label, primary ? '' : 'quiet');
          btn.type = 'button';
          btn.onclick = () => {
            bubble.remove();
            append(element('div', label, 'bubble user'));
            onPick(value);
          };
          row.append(btn);
        }
        bubble.append(row);
        append(bubble);
      }
      askStep('Step 1/3: Which city are you ordering in?',
        Object.keys(cities).map(city => ({ label: city, value: city, primary: city === draft.city })),
        city => {
          draft.city = city;
          askStep('Step 2/3: What is your diet preference?', [
            { label: 'Any', value: 'any', primary: draft.diet === 'any' },
            { label: 'Vegetarian', value: 'veg', primary: draft.diet === 'veg' },
            { label: 'Non-veg', value: 'nonveg', primary: draft.diet === 'nonveg' },
            { label: 'Jain', value: 'jain', primary: draft.diet === 'jain' },
            { label: 'Eggetarian', value: 'eggetarian', primary: draft.diet === 'eggetarian' },
          ], diet => {
            draft.diet = diet;
            askStep('Step 3/3: Any allergens to avoid?', [
              { label: 'None', value: [], primary: true },
              { label: 'Peanut', value: ['peanut'] },
              { label: 'Dairy', value: ['dairy'] },
              { label: 'Gluten', value: ['gluten'] },
              { label: 'Soy', value: ['soy'] },
              { label: 'Tree nut', value: ['tree_nut'] },
              { label: 'Egg', value: ['egg'] },
            ], async allergens => {
              draft.allergens = allergens;
              const [lat, lng] = cities[draft.city];
              try {
                profile = await json('/profile', {
                  method: 'PUT',
                  body: {
                    city: draft.city, diet: draft.diet, allergens: draft.allergens, budget: draft.budget,
                    address: { label: `${draft.city} city center`, lat, lng },
                  },
                });
                byId('delivery-city').textContent = `DELIVERING IN ${profile.city.toUpperCase()}`;
                renderAccountPanel();
                const allergenText = profile.allergens.length ? profile.allergens.join(', ') : 'no allergens';
                append(element('div', `Preferences saved! ${profile.city} · ${profile.diet} · ${allergenText}. What are you craving?`, 'bubble'));
              } catch (error) {
                append(element('div', error.message || 'Could not save preferences.', 'bubble'));
              }
            });
          });
        });
    }

    const card = element('div', '', 'preview');
    const isNew = profile.preferences_set === false;
    const budgetText = profile.budget == null ? 'Any budget' : `₹${profile.budget}`;
    card.append(element('p', isNew
      ? 'Welcome to Twiggy Genie! Before I search menus, let’s set your preferences in chat.'
      : `Welcome back! Continue with your saved preferences (${profile.city} · ${profile.diet} · ${budgetText}) or set new ones?`));
    const row = element('div', '', 'account-actions');
    if (!isNew) {
      const cont = element('button', 'Continue with saved');
      cont.type = 'button';
      cont.onclick = () => {
        card.remove();
        append(element('div', `Continuing with ${profile.city} · ${profile.diet} · ${budgetText}. What are you craving?`, 'bubble'));
      };
      row.append(cont);
    }
    const setBtn = element('button', isNew ? 'Set preferences in chat' : 'Change preferences', isNew ? '' : 'quiet');
    setBtn.type = 'button';
    setBtn.onclick = () => {
      card.remove();
      runPreferenceChatWizard();
    };
    row.append(setBtn);
    card.append(row);
    append(card);
  }
} catch (error) {
  const loader = byId('boot-loading');
  if (loader) loader.hidden = true;
  byId('welcome').hidden = false;
  byId('auth-error').textContent = error.message;
}
