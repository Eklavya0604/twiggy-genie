const byId = id => document.getElementById(id);
const historyEl = byId('turns');
const metaEl = byId('shared-meta');
const noticeEl = byId('shared-notice');
const copyBtn = byId('copy-shared-url');
const nameInput = byId('guest-name');
const msgForm = byId('guest-msg-form');
const cartPanel = byId('shared-cart-panel');
const itemForm = byId('guest-item-form');
const cartErr = byId('shared-cart-error');
const formatMoney = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const money = value => formatMoney.format(value);

const key = location.hash.slice(1);
let pollTimer = null;
let loadedOnce = false;
let lastKey = '';

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function getGuestName() {
  const name = nameInput.value.trim();
  if (!name) {
    nameInput.focus();
    throw new Error('Enter your name above first (no signup needed).');
  }
  localStorage.setItem('twiggy_guest_name', name);
  return name;
}

function showCartError(message) {
  cartErr.textContent = message;
  cartErr.hidden = !message;
}

if (localStorage.getItem('twiggy_guest_name')) {
  nameInput.value = localStorage.getItem('twiggy_guest_name');
}

copyBtn?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    noticeEl.textContent = 'Link copied — send it to your friends!';
  } catch {
    noticeEl.textContent = 'Copy the URL from your browser address bar.';
  }
});

function renderData(snapshot) {
  byId('title').textContent = snapshot.title || 'Shared conversation';
  const collaborative = Boolean(snapshot.allow_group);
  byId('shared-eyebrow').textContent = collaborative
    ? 'TWIGGY GENIE · LIVE GROUP CHAT & CART'
    : 'TWIGGY GENIE · READ-ONLY SNAPSHOT';
  byId('shared-layout').classList.toggle('has-cart', collaborative);
  byId('shared-name-bar').hidden = !collaborative;
  msgForm.hidden = !collaborative;
  cartPanel.hidden = !collaborative;
  byId('shared-footer-text').textContent = collaborative
    ? 'No signup needed. Only the host checks out and pays (Pay on Delivery).'
    : 'This is a private read-only snapshot. Future messages and checkout stay private to the owner.';

  const totalMessages = snapshot.turns.length + (snapshot.guest_messages?.length ?? 0);
  const parts = [`${totalMessages} message${totalMessages === 1 ? '' : 's'}`];
  if (snapshot.created_at) parts.push(`Shared ${new Date(snapshot.created_at).toLocaleString()}`);
  if (snapshot.expires_at) parts.push(`Expires ${new Date(snapshot.expires_at).toLocaleString()}`);
  metaEl.textContent = parts.join(' · ');

  const renderSignature = JSON.stringify([snapshot.turns, snapshot.guest_messages ?? []]);
  if (renderSignature !== lastKey) {
    lastKey = renderSignature;
    historyEl.replaceChildren();
    if (!totalMessages) {
      historyEl.append(el('p', 'No messages yet.', 'muted fine'));
    } else {
      for (const turn of snapshot.turns) {
        const isGroup = /^\[(?:Group|Friend)\s*·\s*/.test(turn.message);
        historyEl.append(el('div', turn.message, isGroup ? 'bubble group-msg' : 'bubble user'));
        if (turn.answer) historyEl.append(el('div', turn.answer, 'bubble'));
      }
      for (const entry of snapshot.guest_messages ?? []) {
        if (entry.kind === 'bot') {
          historyEl.append(el('div', entry.message, 'bubble'));
        } else {
          const prefix = entry.kind === 'cart' ? 'Group' : 'Friend';
          historyEl.append(el('div', `[${prefix} · ${entry.name}] ${entry.message}`, 'bubble group-msg'));
        }
      }
    }
    historyEl.scrollTop = historyEl.scrollHeight;
  }

  if (!collaborative) return;

  const group = snapshot.group;
  const itemsEl = byId('shared-cart-items');
  const emptyEl = byId('shared-cart-empty');
  if (!group) {
    byId('shared-rest-name').textContent = 'Shared cart';
    byId('shared-cart-meta').textContent = 'Waiting for host to add the first dish.';
    itemsEl.replaceChildren();
    itemForm.hidden = true;
    emptyEl.hidden = false;
    return;
  }

  emptyEl.hidden = true;
  itemForm.hidden = false;
  byId('shared-rest-name').textContent = group.restaurant;
  const budgetText = group.max_total == null
    ? `Total ${money(group.cart_total)} · No budget cap`
    : `${money(group.remaining)} left of ${money(group.max_total)} (total ${money(group.cart_total)})`;
  byId('shared-cart-meta').textContent = `${group.city} · ${budgetText}`;

  itemsEl.replaceChildren();
  for (const item of group.current_items) {
    const chip = el('div', undefined, 'group-cart-chip');
    const info = el('div');
    info.append(el('strong', `${item.quantity} × ${item.name}`));
    const meta = [item.added_by ? `by ${item.added_by}` : '', item.note].filter(Boolean).join(' · ');
    if (meta) info.append(el('small', ` · ${meta}`, 'muted'));
    chip.append(info, el('span', money(item.subtotal)));
    itemsEl.append(chip);
  }

  const dishSelect = byId('guest-dish');
  const previous = dishSelect.value;
  dishSelect.replaceChildren(...group.dishes.map(d => new Option(`${d.name} · ${money(d.price)}`, d.id)));
  if (previous && [...dishSelect.options].some(opt => opt.value === previous)) {
    dishSelect.value = previous;
  }
  byId('guest-add-btn').disabled = !group.dishes.length;
  if (!group.dishes.length) {
    showCartError('No eligible dishes fit the host’s remaining budget or preferences.');
  } else if (loadedOnce && cartErr.textContent.startsWith('No eligible dishes')) {
    showCartError('');
  }
}

async function loadShare() {
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('This share link looks invalid or incomplete.');
  const response = await fetch('/api/shared', { headers: { 'X-Twiggy-Share': key }, credentials: 'omit', cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.message || 'This link has expired or been revoked.');
  renderData(data);
  loadedOnce = true;
  if (data.allow_group && !pollTimer) {
    pollTimer = setInterval(() => {
      loadShare().catch(() => {});
    }, 4000);
  }
}

msgForm.addEventListener('submit', async event => {
  event.preventDefault();
  const btn = byId('guest-msg-send');
  const input = byId('guest-msg');
  const text = input.value.trim();
  if (!text) return;
  try {
    const name = getGuestName();
    btn.disabled = true;
    const response = await fetch('/api/shared/messages', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Twiggy-Share': key },
      credentials: 'omit',
      body: JSON.stringify({ name, message: text }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || data.issues?.[0]?.message || 'Could not send message.');
    input.value = '';
    noticeEl.textContent = 'Sent to the shared chat!';
    renderData(data);
  } catch (error) {
    noticeEl.textContent = error.message;
  } finally {
    btn.disabled = false;
  }
});

itemForm.addEventListener('submit', async event => {
  event.preventDefault();
  const btn = byId('guest-add-btn');
  showCartError('');
  try {
    const name = getGuestName();
    const dish_id = byId('guest-dish').value;
    const quantity = Number(byId('guest-qty').value);
    const note = byId('guest-note').value.trim();
    btn.disabled = true;
    const response = await fetch('/api/shared/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Twiggy-Share': key },
      credentials: 'omit',
      body: JSON.stringify({ name, dish_id, quantity, ...(note && { note }) }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || data.issues?.[0]?.message || 'Could not add dish.');
    byId('guest-note').value = '';
    noticeEl.textContent = `Added to the shared cart as ${name}!`;
    renderData(data);
  } catch (error) {
    showCartError(error.message);
  } finally {
    btn.disabled = !byId('guest-dish').options.length;
  }
});

byId('shared-refresh')?.addEventListener('click', () => {
  loadShare().catch(err => showCartError(err.message));
});

try {
  await loadShare();
} catch (error) {
  metaEl.textContent = 'Link unavailable';
  copyBtn.hidden = true;
  msgForm.hidden = true;
  cartPanel.hidden = true;
  byId('shared-name-bar').hidden = true;
  const errCard = el('div', undefined, 'shared-error');
  errCard.append(el('strong', 'Link unavailable'), el('p', error.message, 'muted fine'));
  historyEl.replaceChildren(errCard);
}
