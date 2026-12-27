const history = document.getElementById('turns');
const meta = document.getElementById('shared-meta');
const notice = document.getElementById('shared-notice');
const copyBtn = document.getElementById('copy-shared-url');

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

copyBtn?.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    notice.textContent = 'Link copied!';
  } catch {
    notice.textContent = 'Copy the URL from your browser address bar.';
  }
});

try {
  const key = location.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('This share link looks invalid or incomplete.');
  const response = await fetch('/api/shared', { headers: { 'X-Twiggy-Share': key }, credentials: 'omit', cache: 'no-store' });
  const snapshot = await response.json();
  if (!response.ok) throw new Error(snapshot.message || 'This link has expired or been revoked.');
  document.getElementById('title').textContent = snapshot.title || 'Shared conversation';
  const parts = [`${snapshot.turns.length} message${snapshot.turns.length === 1 ? '' : 's'}`];
  if (snapshot.created_at) parts.push(`Saved ${new Date(snapshot.created_at).toLocaleString()}`);
  if (snapshot.expires_at) parts.push(`Expires ${new Date(snapshot.expires_at).toLocaleString()}`);
  meta.textContent = parts.join(' · ');

  if (!snapshot.turns.length) {
    history.append(el('p', 'No messages were saved in this snapshot.', 'muted fine'));
  } else {
    for (const turn of snapshot.turns) {
      const isGroup = /^\[Group\s*·\s*/.test(turn.message);
      history.append(el('div', turn.message, isGroup ? 'bubble group-msg' : 'bubble user'));
      if (turn.answer) history.append(el('div', turn.answer, 'bubble'));
    }
  }
} catch (error) {
  meta.textContent = 'Snapshot unavailable';
  copyBtn.hidden = true;
  const errCard = el('div', undefined, 'shared-error');
  errCard.append(el('strong', 'Link unavailable'), el('p', error.message, 'muted fine'));
  history.replaceChildren(errCard);
}
