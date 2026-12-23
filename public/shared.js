const history = document.getElementById('turns');
try {
  const key = location.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('Invalid share link.');
  const response = await fetch('/api/shared', { headers: { 'X-Twiggy-Share': key }, credentials: 'omit', cache: 'no-store' });
  const snapshot = await response.json();
  if (!response.ok) throw new Error(snapshot.message);
  document.getElementById('title').textContent = snapshot.title;
  for (const turn of snapshot.turns) {
    for (const [speaker, text] of [['User', turn.message], ['Genie', turn.answer]]) {
      const line = document.createElement('p');
      line.className = 'bubble';
      line.textContent = `${speaker}: ${text}`;
      history.append(line);
    }
  }
} catch (error) { history.textContent = error.message; }
